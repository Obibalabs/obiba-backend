import { Inject } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { Args, Context, Field, ID, InputType, Int, Mutation, ObjectType, Query, Resolver } from '@nestjs/graphql';
import type { Pool } from 'pg';
import { withUserTx } from '@obiba/db';
import { isHexId } from '@obiba/domain';
import {
  hexEquals, RpcStarknetClient, savingsKeyAuthorization, savingsOperationSignature, savingsWebAuthnSignature,
  newSavingsReturnNonce, noteSavingsAdd, saveSavingsReturn, savingsReturnAuthorization, savingsReturnPayload, SAVINGS_RETURN_WINDOW_SECONDS,
  STARKNET_SEPOLIA_CHAIN_ID, Strk20AgentClient,
  validateAssetAmount, type TrackedDeposit,
} from '@obiba/starknet-service';
import {
  normalizeStarknetAddress,
  supportedPayoutNetworks,
  type PayoutEnvironment,
} from '@obiba/intents';
import { APP_CONFIG, type AppConfig } from '../config';
import { appError } from '../errors';
import { AuditService } from '../infra/audit';
import { PG_POOL } from '../infra/tokens';
import { AddsMoney, RateLimit } from '../security/decorators';
import { classifyRecipient } from './recipients';
import { identityOf, type ObibaRequest } from '../security/request';
import { personalDepositAccount } from './incoming/starknet-accounts';
import { StarknetBackendService } from './starknet.service';
import { STRK20_FEE_CEILING } from './savings/strk20.provider';
import { requireSavingsSpending } from '../security/savings-hold';

const PENDING_SECONDS = 7 * 86_400;
const PENDING_GRACE_SECONDS = 3 * 86_400;
const PENDING_MAX_OPEN = 20;
const EXECUTE_GRACE_MS = 4_000;
const ALLOWANCE_WAIT_MS = 90_000;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function agentReason(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  while (current instanceof Error && parts.length < 4) {
    parts.push(current.message);
    current = current.cause;
  }
  if (typeof current === 'string') parts.push(current);
  return (parts.join(' <- ') || 'failed').slice(0, 200);
}

const REPEATED_STEP = /STRK20 (operation already running|operation unavailable|approval unavailable)/;

export function agentStepError(reason: string) {
  return REPEATED_STEP.test(reason) ? appError('CONFLICT', 'savings') : appError('SERVICE_PAUSED', 'savings');
}

@ObjectType()
export class StarknetConfigView {
  @Field() enabled!: boolean;
  @Field() network!: string;
  @Field() networkName!: string;
  @Field(() => String, { nullable: true }) chainId!: string | null;
  @Field(() => String, { nullable: true }) rpcUrl!: string | null;
  @Field(() => String, { nullable: true }) usdcContract!: string | null;
  @Field(() => Int) usdcDecimals!: number;
  @Field() tongoRate!: string;
  @Field(() => String, { nullable: true }) gatewayContract!: string | null;
  @Field(() => String, { nullable: true }) ledgerContract!: string | null;
  @Field(() => String, { nullable: true }) vaultContract!: string | null;
  @Field(() => String, { nullable: true }) shieldedPoolContract!: string | null;
  @Field(() => String, { nullable: true }) complianceRegistryContract!: string | null;
  @Field(() => String, { nullable: true }) depositAddress!: string | null;
  @Field() explorerTxBaseUrl!: string;
}

@ObjectType()
export class StarknetAccountView {
  @Field(() => ID) id!: string;
  @Field() accountClass!: string;
  @Field(() => String, { nullable: true }) businessId!: string | null;
  @Field() smartAccountAddress!: string;
  @Field() publicBalanceUnits!: string;
  @Field() gatewayAdmitted!: boolean;
  @Field() depositSetupPending!: boolean;
  @Field() canReceive!: boolean;
  @Field() frozen!: boolean;
  @Field() status!: string;
  @Field(() => String, { nullable: true }) tongoPubX!: string | null;
  @Field(() => String, { nullable: true }) tongoPubY!: string | null;
  @Field(() => Int) lastSyncedBlock!: number;
  @Field() createdAt!: string;
}

@ObjectType()
export class StarknetOperationView {
  @Field(() => ID) id!: string;
  @Field(() => ID) accountId!: string;
  @Field() operationType!: string;
  @Field() status!: string;
  @Field(() => String, { nullable: true }) publicAmountUnits!: string | null;
  @Field(() => String, { nullable: true }) destinationAddress!: string | null;
  @Field(() => String, { nullable: true }) txHash!: string | null;
  @Field(() => Int, { nullable: true }) blockNumber!: number | null;
  @Field() createdAt!: string;
}

@ObjectType()
export class PayoutNetworkView {
  @Field() network!: string;
  @Field() networkName!: string;
  @Field() chain!: string;
  @Field() executionRail!: string;
  @Field(() => Int) usdcDecimals!: number;
  @Field() minUnits!: string;
  @Field(() => Int) maxFeeBps!: number;
  @Field() minFeeBufferUnits!: string;
  @Field() available!: boolean;
}

@InputType()
export class RegisterStarknetAccountInput {
  @Field() smartAccountAddress!: string;
  @Field() starkPublicKey!: string;
  @Field(() => String, { defaultValue: 'PERSONAL' }) accountClass!: string;
  @Field(() => String, { nullable: true }) businessId?: string | null;
  @Field(() => String, { nullable: true }) passkeyX?: string | null;
  @Field(() => String, { nullable: true }) passkeyY?: string | null;
}

@InputType()
export class RecordStarknetDepositInput {
  @Field(() => ID) accountId!: string;
  @Field() txHash!: string;
  @Field() senderAddress!: string;
  @Field() amountUnits!: string;
  @Field(() => Int, { defaultValue: 0 }) eventIndex!: number;
  @Field(() => String, { defaultValue: 'DIRECT_GATEWAY' }) shieldingMode!: string;
  @Field(() => String, { nullable: true }) destination?: string | null;
  @Field(() => ID, { nullable: true }) businessId!: string | null;
}

@ObjectType()
export class Strk20SavingsActivityView {
  @Field(() => ID) id!: string;
  @Field() direction!: string;
  @Field() amountUnits!: string;
  @Field() status!: string;
  @Field(() => String, { nullable: true }) txHash!: string | null;
  @Field() updatedAt!: string;
}

@ObjectType()
export class Strk20SavingsStateView {
  @Field(() => String, { nullable: true }) availableUnits!: string | null;
  @Field(() => String, { nullable: true }) pendingUnits!: string | null;
  @Field(() => String, { nullable: true }) verifiedAt!: string | null;
  @Field(() => [Strk20SavingsActivityView]) activity!: Strk20SavingsActivityView[];
}

@ObjectType()
export class StarknetSavingsSetupView {
  @Field() credentialId!: string;
  @Field() prfSalt!: string;
  @Field() accountAddress!: string;
  @Field() gatewayAddress!: string;
  @Field() chainId!: string;
  @Field() keyNonce!: string;
  @Field(() => String, { nullable: true }) wrappedKey!: string | null;
  @Field(() => String, { nullable: true }) wrapIv!: string | null;
  @Field() oneTap!: boolean;
  @Field() keyReady!: boolean;
}

@InputType()
export class StarknetSavingsProofInput {
  @Field(() => ID) accountId!: string;
  @Field(() => [String]) proof!: string[];
}

@ObjectType()
export class StarknetSavingsChallengeView {
  @Field() nonce!: string;
  @Field(() => Int) expires!: number;
  @Field() digest!: string;
}

@InputType()
export class ActivateStarknetSavingsInput {
  @Field(() => ID) accountId!: string;
  @Field(() => [String]) proof!: string[];
  @Field() nonce!: string;
  @Field(() => Int) expires!: number;
  @Field(() => [String]) signature!: string[];
  @Field() wrappedKey!: string;
  @Field() wrapIv!: string;
}

@ObjectType()
export class StarknetDepositResult {
  @Field(() => ID) depositId!: string;
  @Field() status!: string;
  @Field() amountUnits!: string;
  @Field() txHash!: string;
  @Field() inserted!: boolean;
  @Field() shieldingMode!: string;
  @Field() detectedAt!: string;
  @Field(() => String, { nullable: true }) submittedAt!: string | null;
  @Field(() => String, { nullable: true }) acceptedAt!: string | null;
  @Field(() => String, { nullable: true }) processingAt!: string | null;
  @Field(() => String, { nullable: true }) completedAt!: string | null;
  @Field(() => String, { nullable: true }) balanceSyncedAt!: string | null;
  @Field(() => String, { nullable: true }) finalityStatus!: string | null;
  @Field(() => String, { nullable: true }) executionStatus!: string | null;
  @Field(() => [Int], { nullable: true }) verifiedEventIndices!: number[] | null;
  @Field(() => String, { nullable: true }) failureCode!: string | null;
  @Field(() => String, { nullable: true }) destination!: string | null;
  @Field(() => String, { nullable: true }) returnTxHash!: string | null;
  @Field(() => String, { nullable: true }) returnWallet!: string | null;
}

@InputType()
export class PrepareSavingsReturnInput {
  @Field(() => ID) accountId!: string;
  @Field() amountUnits!: string;
  @Field() walletAddress!: string;
}

@ObjectType()
export class SavingsReturnChallengeView {
  @Field() digest!: string;
  @Field() operationId!: string;
  @Field() nonce!: string;
  @Field(() => Int) expires!: number;
  @Field() amountUnits!: string;
  @Field() walletAddress!: string;
}

@InputType()
export class SavingsKeyBackupInput {
  @Field(() => [String]) proof!: string[];
  @Field() wrappedKey!: string;
  @Field() wrapIv!: string;
}

@InputType()
export class AuthorizeSavingsReturnInput {
  @Field(() => ID) accountId!: string;
  @Field() amountUnits!: string;
  @Field() walletAddress!: string;
  @Field() nonce!: string;
  @Field(() => Int) expires!: number;
  @Field(() => [String]) signature!: string[];
  @Field(() => ID, { nullable: true }) depositId?: string | null;
  @Field(() => SavingsKeyBackupInput, { nullable: true }) backup?: SavingsKeyBackupInput | null;
}

function depositView(row: TrackedDeposit, inserted = false): StarknetDepositResult {
  return {
    depositId: row.id,
    status: row.return_state === 'RETURNED' ? 'RETURNED' : row.return_state === 'QUEUED' ? 'RETURNING' : row.status,
    destination: row.destination, returnTxHash: row.return_tx_hash ?? null, returnWallet: row.return_wallet ?? null, amountUnits: row.amount_units, txHash: row.tx_hash,
    inserted, shieldingMode: row.mode, detectedAt: row.detected_at.toISOString(),
    submittedAt: row.submitted_at?.toISOString() ?? null,
    acceptedAt: row.accepted_at?.toISOString() ?? null,
    processingAt: row.processing_at?.toISOString() ?? null,
    completedAt: row.completed_at?.toISOString() ?? null,
    balanceSyncedAt: row.balance_synced_at?.toISOString() ?? null,
    finalityStatus: row.finality_status, executionStatus: row.execution_status,
    verifiedEventIndices: row.event_indices, failureCode: row.failure_code,
  };
}

@ObjectType()
export class SavingsRecipientView {
  @Field(() => ID, { nullable: true }) accountId!: string | null;
  @Field(() => String, { nullable: true }) displayName!: string | null;
  @Field(() => String, { nullable: true }) handle!: string | null;
  @Field() ready!: boolean;
}

@ObjectType()
export class Strk20CustodyView {
  @Field() viewingKeyPublic!: string;
  @Field(() => Boolean, { nullable: true }) compatible!: boolean | null;
}

@InputType()
export class Strk20ViewingKeyInput {
  @Field(() => ID) accountId!: string;
  @Field() epk!: string;
  @Field() iv!: string;
  @Field() ct!: string;
}

@InputType()
export class Strk20OperationInput {
  @Field(() => ID) accountId!: string;
  @Field() direction!: string;
  @Field() amountUnits!: string;
  @Field() requestKey!: string;
  @Field() maxGasFee!: string;
  @Field() maxPoolFee!: string;
  @Field(() => ID, { nullable: true }) recipientAccountId?: string;
  @Field(() => ID, { nullable: true }) moneyRequestId?: string | null;
  @Field(() => ID, { nullable: true }) pendingPaymentId?: string | null;
}

@InputType()
export class SavingsKeyInput {
  @Field(() => ID) accountId!: string;
  @Field() publicKeyX!: string;
  @Field() publicKeyY!: string;
  @Field() wrappedKey!: string;
  @Field() wrapIv!: string;
}

@ObjectType()
export class SavingsPendingView {
  @Field(() => ID) paymentId!: string;
  @Field(() => Int) expiresAt!: number;
}

@ObjectType()
export class Strk20OperationView {
  @Field(() => ID) operationId!: string;
  @Field() expiresAt!: string;
  @Field(() => Int) noteCount!: number;
}

@ObjectType()
export class Strk20ResourceBoundView {
  @Field() name!: string;
  @Field() maxAmount!: string;
  @Field() maxPricePerUnit!: string;
}

@ObjectType()
export class Strk20TransactionView {
  @Field() senderAddress!: string;
  @Field(() => [String]) calldata!: string[];
  @Field() nonce!: string;
  @Field(() => [String]) proofFacts!: string[];
  @Field(() => [Strk20ResourceBoundView]) bounds!: Strk20ResourceBoundView[];
}

@ObjectType()
export class Strk20ApprovalView {
  @Field() requestId!: string;
  @Field(() => ID) operationId!: string;
  @Field() stage!: string;
  @Field() digest!: string;
  @Field() account!: string;
  @Field(() => String, { nullable: true }) recipient!: string | null;
  @Field() asset!: string;
  @Field() direction!: string;
  @Field() amountUnits!: string;
  @Field() maxGasFee!: string;
  @Field(() => String, { nullable: true }) maxPoolFee!: string | null;
  @Field(() => Int, { nullable: true }) sessionExpiresAt!: number | null;
  @Field(() => Strk20TransactionView) transaction!: Strk20TransactionView;
}

@InputType()
export class Strk20ApprovalInput {
  @Field() digest!: string;
  @Field(() => [String]) signature!: string[];
}

@InputType()
export class Strk20AutoShieldInput {
  @Field(() => ID) accountId!: string;
  @Field() enabled!: boolean;
  @Field() minUnits!: string;
  @Field() maxUnits!: string;
  @Field() maxGasFee!: string;
  @Field() maxPoolFee!: string;
  @Field(() => String, { nullable: true }) dailyUnitsCap?: string | null;
  @Field(() => Int, { nullable: true }) authorizedDays?: number | null;
}

@ObjectType()
export class Strk20AutoShieldView {
  @Field() autoShield!: boolean;
  @Field() minUnits!: string;
  @Field() maxUnits!: string;
  @Field(() => Int) pendingCount!: number;
  @Field(() => String, { nullable: true }) authorizedUntil!: string | null;
  @Field() dailyUnitsCap!: string;
  @Field() spentToday!: string;
}

@Resolver()
export class StarknetResolver {
  constructor(
    private readonly starknet: StarknetBackendService,
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly audit: AuditService,
  ) {}

  private strk20Client: Strk20AgentClient | null = null;

  private env(): PayoutEnvironment {
    return this.config.NEAR_NETWORK === 'mainnet' ? 'mainnet' : 'testnet';
  }

  @Query(() => StarknetConfigView)
  async starknetConfig(@Context('req') req: ObibaRequest): Promise<StarknetConfigView> {
    const isMain = this.env() === 'mainnet';
    const network = isMain ? 'starknet' : 'starknet-sepolia';
    const networkName = isMain ? 'Starknet' : 'Starknet Sepolia';
    const explorerTxBaseUrl = isMain ? 'https://voyager.online/tx/' : 'https://sepolia.voyager.online/tx/';
    if (!this.starknet.enabled || !this.starknet.config) {
      return {
        enabled: false,
        network,
        networkName,
        chainId: null,
        rpcUrl: null,
        usdcContract: null,
        usdcDecimals: 6,
        tongoRate: '1000',
        gatewayContract: null,
        ledgerContract: null,
        vaultContract: null,
        shieldedPoolContract: null,
        complianceRegistryContract: null,
        depositAddress: null,
        explorerTxBaseUrl,
      };
    }
    const cfg = this.starknet.config;
    const { uid } = identityOf(req);
    const own = await withUserTx(this.pool, uid, (client) => personalDepositAccount(this.starknet, uid, client));
    return {
      enabled: true,
      network,
      networkName,
      chainId: cfg.chainId,
      rpcUrl: cfg.rpcUrl,
      usdcContract: cfg.asset.address,
      usdcDecimals: cfg.asset.decimals,
      tongoRate: cfg.asset.tongoRate.toString(),
      gatewayContract: cfg.gatewayAddress,
      ledgerContract: cfg.ledgerAddress,
      vaultContract: cfg.vaultAddress,
      shieldedPoolContract: cfg.shieldedPoolAddress ?? null,
      complianceRegistryContract: cfg.complianceRegistryAddress,
      depositAddress: own?.smartAccountAddress ?? null,
      explorerTxBaseUrl,
    };
  }

  @Query(() => [PayoutNetworkView])
  async payoutNetworks(@Context('req') req: ObibaRequest): Promise<PayoutNetworkView[]> {
    const { uid } = identityOf(req);
    const environment = this.env();
    const specs = supportedPayoutNetworks(environment);
    const rooms = await withUserTx(this.pool, uid, async (c) => {
      type Room = { enabled: boolean; liquidity_left: string; min_units: string };
      const stellarDirect = (await c.query<Room>("select * from ops.stellar_withdrawal_room('direct')")).rows[0];
      const stellarIntents = (await c.query<Room>("select * from ops.stellar_withdrawal_room('intents')")).rows[0];
      const starknetDirect = (await c.query<Room>('select * from ops.starknet_withdrawal_room()').catch(() => ({ rows: [] as Room[] }))).rows[0];
      return { stellarDirect, stellarIntents, starknetDirect };
    });
    return specs.map((spec) => {
      const available =
        spec.executionRail === 'direct'
          ? Boolean(rooms.stellarDirect?.enabled)
          : spec.executionRail === 'starknet_direct'
            ? Boolean(this.starknet.enabled && rooms.starknetDirect?.enabled)
            : Boolean(rooms.stellarIntents?.enabled && this.config.STELLAR_ROUTING_USDC_ASSET);
      return {
        network: spec.network,
        networkName: spec.networkName,
        chain: spec.chain,
        executionRail: spec.executionRail,
        usdcDecimals: spec.usdcDecimals,
        minUnits: spec.minUnits6.toString(),
        maxFeeBps: spec.maxFeeBps,
        minFeeBufferUnits: spec.minFeeBufferUnits6.toString(),
        available,
      };
    });
  }

  @Query(() => [StarknetAccountView])
  async starknetAccounts(
    @Context('req') req: ObibaRequest,
    @Args('accountClass', { type: () => String, nullable: true }) accountClass?: string | null,
    @Args('includePendingSetup', { type: () => Boolean, nullable: true }) includePendingSetup?: boolean | null,
  ): Promise<StarknetAccountView[]> {
    const { uid } = identityOf(req);
    if (!this.starknet.enabled || !this.starknet.store) return [];
    const cls = accountClass === 'BUSINESS' ? 'BUSINESS' : accountClass === 'PERSONAL' ? 'PERSONAL' : undefined;
    const store = this.starknet.store;
    const rows = await withUserTx(this.pool, uid, (client) => store.listAccountsByOwner(uid, cls, client));
    const views = rows.map((r) => ({
      id: r.id,
      accountClass: r.accountClass,
      businessId: r.businessId,
      smartAccountAddress: r.smartAccountAddress,
      publicBalanceUnits: r.publicBalanceUnits.toString(),
      gatewayAdmitted: r.gatewayAdmitted,
      depositSetupPending: r.starkPublicKey === '0x0' && (!r.gatewayAdmitted || !r.canReceive),
      canReceive: r.canReceive,
      frozen: r.frozen,
      status: r.status,
      tongoPubX: r.tongoPubX,
      tongoPubY: r.tongoPubY,
      lastSyncedBlock: r.lastSyncedBlock,
      createdAt: r.createdAt.toISOString(),
    }));
    return includePendingSetup ? views : views.filter((account) => !account.depositSetupPending);
  }

  @Query(() => [StarknetOperationView])
  async starknetOperations(
    @Context('req') req: ObibaRequest,
    @Args('accountId', { type: () => ID }) accountId: string,
    @Args('first', { type: () => Int, defaultValue: 25 }) first: number,
  ): Promise<StarknetOperationView[]> {
    const { uid } = identityOf(req);
    if (!this.starknet.enabled || !this.starknet.store) return [];
    const store = this.starknet.store;
    const ops = await withUserTx(this.pool, uid, async (client) => {
      const acc = await store.getAccountById(accountId, client);
      if (!acc || acc.ownerUid !== uid) throw appError('NOT_FOUND', 'accountId');
      return store.listOperationsByAccount(accountId, client);
    });
    return ops.slice(0, Math.max(1, Math.min(first, 100))).map((o) => ({
      id: o.id,
      accountId: o.accountId,
      operationType: o.operationType,
      status: o.status,
      publicAmountUnits: o.publicAmountUnits !== null ? o.publicAmountUnits.toString() : null,
      destinationAddress: o.destinationAddress,
      txHash: o.txHash,
      blockNumber: o.blockNumber,
      createdAt: o.createdAt.toISOString(),
    }));
  }

  @Mutation(() => StarknetAccountView)
  @RateLimit('money')
  async registerStarknetAccount(
    @Context('req') req: ObibaRequest,
    @Args('input') input: RegisterStarknetAccountInput,
  ): Promise<StarknetAccountView> {
    const { uid } = identityOf(req);
    const s = this.starknet.requireEnabled();
    const addr = normalizeStarknetAddress(input.smartAccountAddress);
    if (!addr) throw appError('BAD_INPUT', 'smartAccountAddress');
    const cls = input.accountClass === 'BUSINESS' ? 'BUSINESS' : 'PERSONAL';
    const bizId = cls === 'BUSINESS' ? (input.businessId?.trim() ?? null) : null;
    if (cls === 'BUSINESS') {
      if (!bizId || !/^[0-9a-f]{24}$/.test(bizId)) throw appError('BAD_INPUT', 'businessId');
      const allowed = await withUserTx(this.pool, uid, async (c) => {
        const res = await c.query<{ ok: boolean }>("select ops.business_can($1, $2, 'treasury.manage') as ok", [bizId, uid]);
        return res.rows[0]?.ok === true;
      });
      if (!allowed) throw appError('FORBIDDEN', 'businessId');
    }
    let r;
    try {
      r = await s.accounts.registerAccount({
        ownerUid: uid,
        accountClass: cls,
        businessId: bizId,
        smartAccountAddress: addr,
        starkPublicKey: input.starkPublicKey,
        passkey: input.passkeyX && input.passkeyY ? { x: input.passkeyX, y: input.passkeyY } : undefined,
      });
    } catch {
      throw appError('BAD_INPUT', 'smartAccountAddress');
    }
    await this.audit.record({
      actor: uid,
      action: 'starknet.account_register',
      target: r.id,
      outcome: 'ALLOWED',
      requestId: req.requestId,
      details: { accountClass: cls },
    });
    return {
      id: r.id,
      accountClass: r.accountClass,
      businessId: r.businessId,
      smartAccountAddress: r.smartAccountAddress,
      publicBalanceUnits: r.publicBalanceUnits.toString(),
      gatewayAdmitted: r.gatewayAdmitted,
      depositSetupPending: false,
      canReceive: r.canReceive,
      frozen: r.frozen,
      status: r.status,
      tongoPubX: r.tongoPubX,
      tongoPubY: r.tongoPubY,
      lastSyncedBlock: r.lastSyncedBlock,
      createdAt: r.createdAt.toISOString(),
    };
  }

  private async savingsSetup(uid: string, accountId: string, mayBeRegistered = false) {
    const s = this.starknet.requireEnabled();
    if (!hexEquals(s.config.chainId, STARKNET_SEPOLIA_CHAIN_ID)) throw appError('NOT_FOUND', 'accountId');
    const setup = await withUserTx(this.pool, uid, async (client) => {
      const account = await s.store.getAccountById(accountId, client);
      if (!account || account.ownerUid !== uid) throw appError('NOT_FOUND', 'accountId');
      const [passkey] = (await client.query<{
        credential_id: string; prf_salt: string; wrapped_key: string | null; wrap_iv: string | null;
      }>('select * from starknet.savings_passkey($1)', [accountId])).rows;
      if (!passkey) throw appError('NOT_FOUND', 'passkey');
      return { account, passkey };
    });
    const gatewayStatus = await s.accounts.readGatewayStatus(setup.account.smartAccountAddress);
    if (gatewayStatus.accountClass !== 1 || !gatewayStatus.canReceive || gatewayStatus.frozen ||
      (!mayBeRegistered && gatewayStatus.registered)) {
      throw appError('BAD_INPUT', 'accountId');
    }
    return { s, ...setup, gatewayStatus };
  }

  @Query(() => StarknetSavingsSetupView)
  @RateLimit('savings_step')
  async starknetSavingsSetup(
    @Context('req') req: ObibaRequest,
    @Args('accountId', { type: () => ID }) accountId: string,
  ): Promise<StarknetSavingsSetupView> {
    const { s, account, passkey, gatewayStatus } = await this.savingsSetup(identityOf(req).uid, accountId, true);
    return {
      credentialId: passkey.credential_id, prfSalt: passkey.prf_salt, wrappedKey: passkey.wrapped_key,
      wrapIv: passkey.wrap_iv, accountAddress: account.smartAccountAddress, gatewayAddress: s.config.gatewayAddress,
      chainId: s.config.chainId, keyNonce: String(gatewayStatus.keyNonce),
      oneTap: await this.enforcesSessionScope(s, account.smartAccountAddress),
      keyReady: await this.savingsKeyReady(account.smartAccountAddress),
    };
  }

  @Mutation(() => StarknetSavingsChallengeView)
  @RateLimit('money')
  async prepareStarknetSavings(
    @Context('req') req: ObibaRequest,
    @Args('input') input: StarknetSavingsProofInput,
  ): Promise<StarknetSavingsChallengeView> {
    const { s, account } = await this.savingsSetup(identityOf(req).uid, input.accountId);
    const expires = Math.floor(Date.now() / 1000) + 300;
    const nonce = '0x' + randomBytes(16).toString('hex');
    try {
      const { digest, nonce: canonicalNonce } = savingsKeyAuthorization({
        account: account.smartAccountAddress, gateway: s.config.gatewayAddress, proof: input.proof, nonce, expires,
      });
      return { nonce: canonicalNonce, expires, digest };
    } catch {
      throw appError('BAD_INPUT', 'proof');
    }
  }

  @Mutation(() => String)
  @RateLimit('money')
  async activateStarknetSavings(
    @Context('req') req: ObibaRequest,
    @Args('input') input: ActivateStarknetSavingsInput,
  ): Promise<string> {
    const { uid } = identityOf(req);
    const { s, account } = await this.savingsSetup(uid, input.accountId);
    const now = Math.floor(Date.now() / 1000);
    if (input.expires <= now || input.expires > now + 300 ||
      !/^[A-Za-z0-9+/]{64}$/.test(input.wrappedKey) || !/^[A-Za-z0-9+/]{16}$/.test(input.wrapIv)) {
      throw appError('BAD_INPUT', 'input');
    }
    let signed: ReturnType<typeof savingsKeyAuthorization>;
    let signature: string[];
    try {
      signed = savingsKeyAuthorization({
        account: account.smartAccountAddress, gateway: s.config.gatewayAddress, proof: input.proof,
        nonce: input.nonce, expires: input.expires,
      });
      signature = savingsWebAuthnSignature(input.signature);
    } catch {
      throw appError('BAD_INPUT', 'input');
    }
    const length = '0x' + signature.length.toString(16);
    const valid = await s.chain.callContract(
      account.smartAccountAddress, 'is_valid_signature', [signed.digest, length, ...signature],
    ).catch(() => { throw appError('SERVICE_PAUSED'); });
    if (!valid[0] || BigInt(valid[0]) !== BigInt('0x56414c4944')) throw appError('BAD_INPUT', 'signature');
    const [x, y] = signed.calldata.slice(-5);
    return withUserTx(this.pool, uid, async (client) => {
      const saved = await client.query<{ saved: boolean }>(
        'select starknet.save_savings_key_backup($1, $2, $3, $4, $5) as saved',
        [account.id, x, y, input.wrappedKey, input.wrapIv],
      );
      if (saved.rows[0]?.saved !== true) throw appError('BAD_INPUT', 'wrappedKey');
      const result = await s.orchestrator.enqueueOperation({
        accountId: account.id, operationType: 'KEY_REGISTER', idempotencyKey: 'savings-key:' + signed.nonce,
        publicAmountUnits: null, destinationAddress: null, outsideNonce: signed.nonce,
        callPayload: [{
          contractAddress: account.smartAccountAddress, entrypoint: 'execute_from_outside',
          calldata: [...signed.calldata, length, ...signature],
        }],
      }, client);
      return result.operation.status;
    });
  }

  private savingsReturnTerms(s: ReturnType<StarknetBackendService['requireEnabled']>, accountAddress: string,
    input: { amountUnits: string; walletAddress: string; nonce: string; expires: number }) {
    if (!/^[1-9]\d{0,38}$/.test(input.amountUnits)) throw appError('BAD_INPUT', 'amountUnits');
    return { chainId: s.config.chainId, asset: s.config.asset, gatewayAddress: s.config.gatewayAddress, accountAddress,
      walletAddress: input.walletAddress, units: BigInt(input.amountUnits), nonce: input.nonce, expires: input.expires };
  }

  @Mutation(() => Boolean)
  @RateLimit('savings_step')
  async startSavingsAdd(@Context('req') req: ObibaRequest, @Args('input') input: PrepareSavingsReturnInput): Promise<boolean> {
    const { uid } = identityOf(req);
    const { account } = await this.savingsSetup(uid, input.accountId, true);
    const walletAddress = normalizeStarknetAddress(input.walletAddress);
    if (!walletAddress || BigInt(walletAddress) === 0n) throw appError('BAD_INPUT', 'walletAddress');
    if (!/^[1-9]\d{0,38}$/.test(input.amountUnits)) throw appError('BAD_INPUT', 'amountUnits');
    await withUserTx(this.pool, uid, (client) =>
      noteSavingsAdd(client, { accountId: account.id, uid, walletAddress, units: BigInt(input.amountUnits) }));
    return true;
  }

  @Mutation(() => SavingsReturnChallengeView)
  @RateLimit('savings_step')
  async prepareSavingsReturn(
    @Context('req') req: ObibaRequest,
    @Args('input') input: PrepareSavingsReturnInput,
  ): Promise<SavingsReturnChallengeView> {
    const { uid } = identityOf(req);
    const { s, account } = await this.savingsSetup(uid, input.accountId, true);
    const nonce = newSavingsReturnNonce();
    const expires = Math.floor(Date.now() / 1000) + SAVINGS_RETURN_WINDOW_SECONDS;
    const terms = this.savingsReturnTerms(s, account.smartAccountAddress, { amountUnits: input.amountUnits, walletAddress: input.walletAddress, nonce, expires });
    try {
      const { digest, opId } = savingsReturnAuthorization(terms);
      return { digest, operationId: opId, nonce, expires, amountUnits: input.amountUnits, walletAddress: input.walletAddress };
    } catch {
      throw appError('BAD_INPUT', 'walletAddress');
    }
  }

  @Mutation(() => Boolean)
  @RateLimit('savings_step')
  async authorizeSavingsReturn(
    @Context('req') req: ObibaRequest,
    @Args('input') input: AuthorizeSavingsReturnInput,
  ): Promise<boolean> {
    const { uid } = identityOf(req);
    const { s, account } = await this.savingsSetup(uid, input.accountId, true);
    const now = Math.floor(Date.now() / 1000);
    if (input.expires <= now || input.expires > now + SAVINGS_RETURN_WINDOW_SECONDS) throw appError('BAD_INPUT', 'expires');
    const terms = this.savingsReturnTerms(s, account.smartAccountAddress, input);
    const { backup } = input;
    if (backup && (!/^[A-Za-z0-9+/]{64}$/.test(backup.wrappedKey) || !/^[A-Za-z0-9+/]{16}$/.test(backup.wrapIv))) throw appError('BAD_INPUT', 'backup');
    if (input.depositId != null && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(input.depositId)) throw appError('BAD_INPUT', 'depositId');
    let signed: ReturnType<typeof savingsReturnAuthorization>;
    let signature: string[];
    let owner: string[] = [];
    try {
      if (backup) {
        owner = savingsKeyAuthorization({ account: account.smartAccountAddress, gateway: s.config.gatewayAddress, proof: backup.proof,
          nonce: input.nonce, expires: input.expires }).calldata.slice(-5);
      }
      signed = savingsReturnAuthorization(terms);
      signature = savingsWebAuthnSignature(input.signature);
    } catch {
      throw appError('BAD_INPUT', 'signature');
    }
    const valid = await s.chain.callContract(account.smartAccountAddress, 'is_valid_signature',
      [signed.digest, '0x' + signature.length.toString(16), ...signature]).catch(() => { throw appError('SERVICE_PAUSED'); });
    if (!valid[0] || BigInt(valid[0]) !== BigInt('0x56414c4944')) throw appError('BAD_INPUT', 'signature');
    await withUserTx(this.pool, uid, async (client) => {
      if (backup) {
        const { rows: [row] } = await client.query<{ saved: boolean }>('select starknet.save_savings_key_backup($1, $2, $3, $4, $5) as saved',
          [account.id, owner[0], owner[1], backup.wrappedKey, backup.wrapIv]);
        if (row?.saved !== true) throw appError('BAD_INPUT', 'backup');
      }
      await saveSavingsReturn(client, {
        accountId: account.id, uid, walletAddress: input.walletAddress, units: terms.units, nonce: signed.nonce, expires: input.expires,
        payload: savingsReturnPayload(account.smartAccountAddress, signed.calldata, signature), depositId: input.depositId ?? null,
      });
    });
    return true;
  }

  @Query(() => Strk20SavingsStateView)
  @RateLimit('savings_read')
  async strk20SavingsState(
    @Context('req') req: ObibaRequest,
    @Args('accountId', { type: () => ID }) accountId: string,
  ): Promise<Strk20SavingsStateView> {
    const { uid } = identityOf(req);
    const s = this.starknet.requireEnabled();
    if (this.env() !== 'testnet' || !hexEquals(s.config.chainId, STARKNET_SEPOLIA_CHAIN_ID)) throw appError('NOT_FOUND', 'accountId');
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(accountId)) {
      throw appError('NOT_FOUND', 'accountId');
    }
    return withUserTx(this.pool, uid, async (client) => {
      const { rows: [balance] } = await client.query<{
        available_units: string | null; pending_units: string | null; verified_at: Date | null;
      }>('select * from starknet.strk20_savings_balance($1)', [accountId]);
      if (!balance) throw appError('NOT_FOUND', 'accountId');
      const { rows } = await client.query<{
        id: string; direction: string; amount_units: string; state: string; tx_hash: string | null; updated_at: Date;
      }>('select * from starknet.strk20_savings_history($1)', [accountId]);
      return { availableUnits: balance.available_units, pendingUnits: balance.pending_units,
        verifiedAt: balance.verified_at?.toISOString() ?? null,
        activity: rows.map((row) => ({ id: row.id, direction: row.direction, amountUnits: row.amount_units,
          status: row.state, txHash: row.tx_hash, updatedAt: row.updated_at.toISOString() })) };
    });
  }

  @Query(() => [StarknetDepositResult])
  async starknetDeposits(
    @Context('req') req: ObibaRequest,
    @Args('accountId', { type: () => ID }) accountId: string,
  ): Promise<StarknetDepositResult[]> {
    const { uid } = identityOf(req);
    const s = this.starknet.requireEnabled();
    return withUserTx(this.pool, uid, async (client) => {
      const account = await s.store.getAccountById(accountId, client);
      if (!account || account.ownerUid !== uid) throw appError('NOT_FOUND', 'accountId');
      return (await s.deposits.list(account.id, 50, client)).map((row) => depositView(row));
    });
  }

  @Mutation(() => StarknetDepositResult)
  @RateLimit('money')
  async recordStarknetDeposit(
    @Context('req') req: ObibaRequest,
    @Args('input') input: RecordStarknetDepositInput,
  ): Promise<StarknetDepositResult> {
    const { uid } = identityOf(req);
    const s = this.starknet.requireEnabled();
    if (!/^[1-9]\d{0,38}$/.test(input.amountUnits)) throw appError('BAD_INPUT', 'amountUnits');
    const sender = normalizeStarknetAddress(input.senderAddress);
    const txHash = normalizeStarknetAddress(input.txHash);
    if (!sender || !txHash || BigInt(sender) === 0n || BigInt(txHash) === 0n) throw appError('BAD_INPUT', 'txHash');
    const mode = input.shieldingMode;
    if (mode !== 'PUBLIC_ONLY' && mode !== 'DIRECT_GATEWAY') throw appError('BAD_INPUT', 'shieldingMode');
    if (input.businessId != null && !/^[0-9a-f]{24}$/.test(input.businessId)) throw appError('BAD_INPUT', 'businessId');
    if (input.businessId != null && mode !== 'PUBLIC_ONLY') throw appError('BAD_INPUT', 'shieldingMode');
    const destination = input.destination ?? null;
    if (destination !== null && destination !== 'PUBLIC' && destination !== 'SAVINGS') throw appError('BAD_INPUT', 'destination');
    if (destination === 'SAVINGS' && (mode !== 'PUBLIC_ONLY' || input.businessId != null)) throw appError('BAD_INPUT', 'destination');
    const amount = BigInt(input.amountUnits);
    if (mode === 'DIRECT_GATEWAY') {
      try {
        validateAssetAmount(s.config.asset, amount, true);
      } catch {
        throw appError('BAD_INPUT', 'amountUnits');
      }
    }
    const row = await withUserTx(this.pool, uid, async (client) => {
      const account = await s.store.getAccountById(input.accountId, client);
      if (!account || account.ownerUid !== uid) throw appError('NOT_FOUND', 'accountId');
      if (!hexEquals(account.assetContract, s.config.asset.address)) throw appError('BAD_INPUT', 'accountId');
      return s.deposits.record(account.id, txHash, sender, mode, amount, true, client, input.businessId ?? null, destination);
    });
    return depositView(row, row.inserted);
  }

  private async enforcesSessionScope(
    s: { chain: RpcStarknetClient }, accountAddress: string,
  ): Promise<boolean> {
    const session = this.config.STARKNET_PERSONAL_SESSION_CLASS_HASH;
    if (!session) return false;
    const deployed = await s.chain.getClassHashAt(accountAddress).catch(() => null);
    return deployed !== null && hexEquals(deployed, session);
  }

  private async savingsKeyReady(accountAddress: string): Promise<boolean> {
    try {
      return await this.strk20Agent().holdsKey(accountAddress);
    } catch {
      return false;
    }
  }

  private strk20Agent(): Strk20AgentClient {
    if (this.env() !== 'testnet' || !this.config.STRK20_AGENT_URL || !this.config.STRK20_AGENT_TOKEN) {
      throw appError('NOT_FOUND', 'accountId');
    }
    this.strk20Client ??= new Strk20AgentClient(this.config.STRK20_AGENT_URL, this.config.STRK20_AGENT_TOKEN);
    return this.strk20Client;
  }

  private async recordStrk20Notes(uid: string, accountId: string): Promise<void> {
    await this.strk20Agent().refresh(accountId, uid, STRK20_FEE_CEILING.maxPoolFee);
  }

  private async strk20Account(uid: string, accountId: string) {
    const s = this.starknet.requireEnabled();
    if (!hexEquals(s.config.chainId, STARKNET_SEPOLIA_CHAIN_ID)) throw appError('NOT_FOUND', 'accountId');
    return withUserTx(this.pool, uid, async (client) => {
      const account = await s.store.getAccountById(accountId, client);
      if (!account || account.ownerUid !== uid || account.accountClass !== 'PERSONAL') throw appError('NOT_FOUND', 'accountId');
      if (!hexEquals(account.assetContract, s.config.asset.address)) throw appError('NOT_FOUND', 'accountId');
      return account;
    });
  }

  @Query(() => Strk20CustodyView)
  async strk20Custody(@Context('req') req: ObibaRequest): Promise<Strk20CustodyView> {
    identityOf(req);
    const health = await this.strk20Agent().health();
    if (health.status !== 'ok' || !health.viewingKeyPublic) throw appError('SERVICE_PAUSED', 'savings');
    return { viewingKeyPublic: health.viewingKeyPublic, compatible: health.compatible };
  }

  @Mutation(() => Boolean)
  @RateLimit('savings_step')
  async submitStrk20ViewingKey(
    @Context('req') req: ObibaRequest,
    @Args('input') input: Strk20ViewingKeyInput,
  ): Promise<boolean> {
    const { uid } = identityOf(req);
    const account = await this.strk20Account(uid, input.accountId);
    const { accepted } = await this.strk20Agent()
      .sealViewingKey(account.smartAccountAddress, { epk: input.epk, iv: input.iv, ct: input.ct });
    if (accepted === true) void this.recordStrk20Notes(uid, account.id).catch(() => undefined);
    return accepted === true;
  }

  @Mutation(() => Strk20OperationView)
  @RateLimit('money')
  async prepareStrk20Operation(
    @Context('req') req: ObibaRequest,
    @Args('input') input: Strk20OperationInput,
  ): Promise<Strk20OperationView> {
    const { uid } = identityOf(req);
    const direction = input.direction;
    if (direction !== 'SHIELD' && direction !== 'TRANSFER' && direction !== 'WITHDRAW') throw appError('BAD_INPUT', 'direction');
    for (const value of [input.amountUnits, input.maxGasFee, input.maxPoolFee]) {
      if (!/^\d{1,38}$/.test(value)) throw appError('BAD_INPUT', 'amountUnits');
    }
    if (BigInt(input.amountUnits) <= 0n) throw appError('BAD_INPUT', 'amountUnits');
    if (!uuidPattern.test(input.requestKey)) throw appError('BAD_INPUT', 'requestKey');
    if ((direction === 'TRANSFER') !== Boolean(input.recipientAccountId)) throw appError('BAD_INPUT', 'recipientAccountId');
    const account = await this.strk20Account(uid, input.accountId);
    if (input.recipientAccountId) {
      if (!uuidPattern.test(input.recipientAccountId) || input.recipientAccountId === account.id) {
        throw appError('BAD_INPUT', 'recipientAccountId');
      }
    }
    if (direction !== 'SHIELD') await withUserTx(this.pool, uid, (client) => requireSavingsSpending(client, account.id));
    const moneyRequestId = input.moneyRequestId ?? null;
    if (moneyRequestId !== null) {
      if (direction !== 'TRANSFER' || !isHexId(moneyRequestId)) throw appError('BAD_INPUT', 'moneyRequestId');
      const { rows } = await withUserTx(this.pool, uid, (client) => client.query<{ ok: boolean }>(
        'select ops.savings_request_payable($1, $2, $3) as ok', [moneyRequestId, input.recipientAccountId, input.amountUnits],
      ));
      if (rows[0]?.ok !== true) throw appError('CONFLICT', 'moneyRequestId');
    }
    const pendingPaymentId = input.pendingPaymentId ?? null;
    if (pendingPaymentId !== null && (direction !== 'TRANSFER' || moneyRequestId !== null || !isHexId(pendingPaymentId))) {
      throw appError('BAD_INPUT', 'pendingPaymentId');
    }
    const prepared = await this.strk20Agent().prepare({
      uid,
      accountId: account.id,
      requestKey: input.requestKey,
      direction,
      amountUnits: BigInt(input.amountUnits),
      maxGasFee: BigInt(input.maxGasFee),
      maxPoolFee: BigInt(input.maxPoolFee),
      recipientId: input.recipientAccountId,
    });
    if (moneyRequestId !== null) {
      const { rows } = await withUserTx(this.pool, uid, (client) => client.query<{ ok: boolean }>(
        'select ops.begin_savings_request_payment($1, $2) as ok', [moneyRequestId, prepared.operationId],
      ));
      if (rows[0]?.ok !== true) throw appError('CONFLICT', 'moneyRequestId');
    }
    if (pendingPaymentId !== null) {
      const { rows } = await withUserTx(this.pool, uid, (client) => client.query<{ ok: boolean }>(
        'select ops.begin_savings_pending($1, $2) as ok', [pendingPaymentId, prepared.operationId],
      ));
      if (rows[0]?.ok !== true) throw appError('CONFLICT', 'pendingPaymentId');
    }
    await this.audit.record({
      actor: uid, action: 'starknet.strk20.prepare', target: account.id, outcome: 'ALLOWED',
      details: { direction, operationId: prepared.operationId },
    });
    return {
      operationId: prepared.operationId,
      expiresAt: prepared.expiresAt,
      noteCount: prepared.notes?.length ?? 0,
    };
  }

  @Mutation(() => Boolean)
  @RateLimit('money')
  @AddsMoney('SAVINGS')
  async startSavingsReceiving(
    @Context('req') req: ObibaRequest,
    @Args('accountId', { type: () => ID }) accountId: string,
  ): Promise<boolean> {
    const { uid } = identityOf(req);
    const account = await this.strk20Account(uid, accountId);
    return this.startAgentStep(uid, account.id, 'starknet.strk20.register',
      this.strk20Agent().register(account.id, uid, STRK20_FEE_CEILING));
  }

  @Mutation(() => Boolean)
  @RateLimit('savings_step')
  async saveSavingsKey(@Context('req') req: ObibaRequest, @Args('input') input: SavingsKeyInput): Promise<boolean> {
    const { uid } = identityOf(req);
    if (![input.publicKeyX, input.publicKeyY].every((value) => /^0x[0-9a-f]{1,64}$/.test(value)) ||
        !/^[A-Za-z0-9+/]{64}$/.test(input.wrappedKey) || !/^[A-Za-z0-9+/]{16}$/.test(input.wrapIv)) {
      throw appError('BAD_INPUT', 'input');
    }
    const account = await this.strk20Account(uid, input.accountId);
    const { rows } = await withUserTx(this.pool, uid, (client) => client.query<{ saved: boolean }>(
      'select starknet.save_savings_key_backup($1, $2, $3, $4, $5) as saved',
      [account.id, input.publicKeyX, input.publicKeyY, input.wrappedKey, input.wrapIv]));
    if (rows[0]?.saved !== true) throw appError('CONFLICT', 'wrappedKey');
    return true;
  }

  @Mutation(() => Boolean)
  @RateLimit('savings_step')
  async acceptSavingsPayments(
    @Context('req') req: ObibaRequest,
    @Args('accountId', { type: () => ID }) accountId: string,
  ): Promise<boolean> {
    const { uid } = identityOf(req);
    const account = await this.strk20Account(uid, accountId);
    const key = await this.starknet.requireEnabled()
      .chain.callContract(this.config.STRK20_POOL_CONTRACT!, 'get_public_key', [account.smartAccountAddress])
      .catch(() => { throw appError('SERVICE_PAUSED', 'savings'); });
    if (typeof key[0] !== 'string' || BigInt(key[0]) === 0n) return false;
    await withUserTx(this.pool, uid, (client) => client.query('select ops.ready_savings_pending($1)', [PENDING_GRACE_SECONDS]));
    return true;
  }

  @Mutation(() => SavingsPendingView)
  @RateLimit('money')
  async createSavingsPending(
    @Context('req') req: ObibaRequest,
    @Args('clientId') clientId: string,
    @Args('to') to: string,
    @Args('units') units: string,
  ): Promise<SavingsPendingView> {
    const { uid } = identityOf(req);
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(clientId)) throw appError('BAD_INPUT', 'clientId');
    if (!/^[1-9]\d{0,29}$/.test(units)) throw appError('BAD_INPUT', 'units');
    const asked = classifyRecipient(to);
    if (asked.by !== 'handle') throw appError('BAD_INPUT', 'to');
    try {
      return await withUserTx(this.pool, uid, async (client) => {
        const found = (await client.query<{ account_id: string }>('select account_id from ops.resolve_recipient($1)', [asked.value])).rows[0];
        if (!found) throw appError('NOT_FOUND', 'to');
        const { rows: [row] } = await client.query<{ payment_id: string; expires_at: string }>(
          'select * from ops.create_savings_pending($1, $2, $3, $4, $5, $6, $7)',
          [randomBytes(16).toString('hex'), clientId, found.account_id, units, randomBytes(32).toString('base64url'), PENDING_SECONDS, PENDING_MAX_OPEN]);
        return { paymentId: row!.payment_id, expiresAt: Number(row!.expires_at) };
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : '';
      if (reason === 'PENDING_LIMIT' || reason === 'PENDING_CONFLICT') throw appError('CONFLICT', 'units');
      if (reason === 'PENDING_RECIPIENT_UNKNOWN') throw appError('NOT_FOUND', 'to');
      throw error;
    }
  }

  @Query(() => Strk20ApprovalView, { nullable: true })
  async strk20Approval(@Context('req') req: ObibaRequest): Promise<Strk20ApprovalView | null> {
    const { uid } = identityOf(req);
    const { challenge } = await this.strk20Agent().approvalChallenge(uid);
    if (!challenge) return null;
    return {
      requestId: challenge.requestId,
      operationId: challenge.operationId,
      stage: challenge.stage,
      digest: challenge.digest,
      account: challenge.account,
      recipient: challenge.recipient,
      asset: challenge.asset,
      direction: challenge.direction,
      amountUnits: challenge.amountUnits,
      maxGasFee: challenge.maxGasFee,
      maxPoolFee: challenge.maxPoolFee ?? null,
      sessionExpiresAt: challenge.sessionExpiresAt ?? null,
      transaction: {
        senderAddress: challenge.transaction.senderAddress,
        calldata: challenge.transaction.calldata,
        nonce: challenge.transaction.nonce,
        proofFacts: challenge.transaction.proofFacts,
        bounds: (['l1_gas', 'l1_data_gas', 'l2_gas'] as const).map((name) => ({
          name,
          maxAmount: challenge.transaction.resourceBounds[name].max_amount,
          maxPricePerUnit: challenge.transaction.resourceBounds[name].max_price_per_unit,
        })),
      },
    };
  }

  @Mutation(() => Boolean)
  @RateLimit('savings_step')
  async approveStrk20Operation(
    @Context('req') req: ObibaRequest,
    @Args('input') input: Strk20ApprovalInput,
  ): Promise<boolean> {
    const { uid } = identityOf(req);
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(input.digest)) throw appError('BAD_INPUT', 'digest');
    const signature = savingsOperationSignature(input.signature);
    const { accepted } = await this.strk20Agent().approve(uid, input.digest, signature).catch((error: unknown) => {
      throw agentStepError(agentReason(error));
    });
    return accepted === true;
  }

  @Mutation(() => Boolean)
  @RateLimit('savings_read')
  async declineStrk20Operation(@Context('req') req: ObibaRequest): Promise<boolean> {
    const { uid } = identityOf(req);
    const { denied } = await this.strk20Agent().deny(uid);
    return denied === true;
  }

  @Mutation(() => Boolean)
  @RateLimit('money')
  async executeStrk20Operation(
    @Context('req') req: ObibaRequest,
    @Args('operationId', { type: () => ID }) operationId: string,
  ): Promise<boolean> {
    const { uid } = identityOf(req);
    if (!uuidPattern.test(operationId)) throw appError('BAD_INPUT', 'operationId');
    const agent = this.strk20Agent();
    return this.startAgentStep(uid, operationId, 'starknet.strk20.execute',
      agent.execute(operationId, uid));
  }

  @Mutation(() => Boolean)
  @RateLimit('money')
  async approveStrk20Allowance(
    @Context('req') req: ObibaRequest,
    @Args('operationId', { type: () => ID }) operationId: string,
  ): Promise<boolean> {
    const { uid } = identityOf(req);
    if (!uuidPattern.test(operationId)) throw appError('BAD_INPUT', 'operationId');
    const agent = this.strk20Agent();
    return this.startAgentStep(uid, operationId, 'starknet.strk20.allowance',
      agent.approveAllowance(operationId, uid, 'USDC'), ALLOWANCE_WAIT_MS);
  }

  private async startAgentStep(uid: string, operationId: string, action: string, step: Promise<unknown>,
    waitMs = EXECUTE_GRACE_MS): Promise<boolean> {
    let failed = false;
    let reason = '';
    const running = step.then(() => undefined, (error: unknown) => { failed = true; reason = agentReason(error); });
    await Promise.race([running, new Promise((resolve) => setTimeout(resolve, waitMs))]);
    const record = (outcome: 'ALLOWED' | 'DENIED', details?: Record<string, string | number | boolean | null>) =>
      this.audit.record({ actor: uid, action, target: operationId, outcome, ...(details ? { details } : {}) });
    if (failed) {
      await record('DENIED', { reason });
      throw agentStepError(reason);
    }
    void running.then(() => { if (failed) void record('DENIED', { reason, late: true }).catch(() => undefined); });
    await record('ALLOWED');
    return true;
  }

  @Mutation(() => Boolean)
  @RateLimit('money')
  async setStrk20AutoShield(
    @Context('req') req: ObibaRequest,
    @Args('input') input: Strk20AutoShieldInput,
  ): Promise<boolean> {
    const { uid } = identityOf(req);
    for (const value of [input.minUnits, input.maxUnits, input.maxGasFee, input.maxPoolFee]) {
      if (!/^\d{1,38}$/.test(value)) throw appError('BAD_INPUT', 'minUnits');
    }
    if (BigInt(input.minUnits) <= 0n || BigInt(input.maxUnits) < BigInt(input.minUnits)) throw appError('BAD_INPUT', 'minUnits');
    if (input.enabled && (typeof input.dailyUnitsCap !== 'string' || !/^\d{1,38}$/.test(input.dailyUnitsCap) ||
        BigInt(input.dailyUnitsCap) < BigInt(input.maxUnits) || !Number.isInteger(input.authorizedDays) ||
        input.authorizedDays! < 1 || input.authorizedDays! > 365)) {
      throw appError('BAD_INPUT', 'dailyUnitsCap');
    }
    const account = await this.strk20Account(uid, input.accountId);
    const saved = await withUserTx(this.pool, uid, async (client) => {
      const { rows: [row] } = await client.query<{ saved: boolean }>(
        'select starknet.set_strk20_auto_shield($1, $2, $3, $4, $5, $6, $7, $8) as saved',
        [account.id, input.enabled, input.minUnits, input.maxUnits, input.maxGasFee, input.maxPoolFee,
          input.enabled ? input.dailyUnitsCap : null, input.enabled ? input.authorizedDays : null],
      );
      return row?.saved === true;
    });
    if (!saved) throw appError('BAD_INPUT', 'accountId');
    await this.audit.record({
      actor: uid, action: 'starknet.strk20.autoshield', target: account.id, outcome: 'ALLOWED',
      details: { enabled: input.enabled },
    });
    return true;
  }

  @Query(() => Strk20AutoShieldView)
  async strk20AutoShieldState(
    @Context('req') req: ObibaRequest,
    @Args('accountId', { type: () => ID }) accountId: string,
  ): Promise<Strk20AutoShieldView> {
    const { uid } = identityOf(req);
    if (!uuidPattern.test(accountId)) throw appError('NOT_FOUND', 'accountId');
    return withUserTx(this.pool, uid, async (client) => {
      const { rows: [row] } = await client.query<{
        auto_shield: boolean; min_units: string; max_units: string; pending_count: number;
        authorized_until: Date | null; daily_units_cap: string; spent_today: string;
      }>('select * from starknet.strk20_auto_shield_state($1)', [accountId]);
      if (!row) throw appError('NOT_FOUND', 'accountId');
      return {
        autoShield: row.auto_shield,
        minUnits: row.min_units,
        maxUnits: row.max_units,
        pendingCount: row.pending_count,
        authorizedUntil: row.authorized_until === null ? null : row.authorized_until.toISOString(),
        dailyUnitsCap: row.daily_units_cap,
        spentToday: row.spent_today,
      };
    });
  }

  @Query(() => SavingsRecipientView)
  @RateLimit('lookup')
  async savingsRecipient(
    @Context('req') req: ObibaRequest,
    @Args('query') query: string,
  ): Promise<SavingsRecipientView> {
    const { uid } = identityOf(req);
    const asked = classifyRecipient(query);
    const empty = { accountId: null, displayName: null, handle: null, ready: false };
    const found = await withUserTx(this.pool, uid, async (client) => {
      let account = asked.value;
      if (asked.by !== 'account') {
        const fn = asked.by === 'handle' ? 'ops.resolve_recipient' : 'ops.resolve_recipient_by_phone';
        const { rows } = await client.query<{ account_id: string }>(`select account_id from ${fn}($1)`, [asked.value]);
        account = rows[0]?.account_id ?? '';
      }
      if (!account) return null;
      const { rows } = await client.query<{
        savings_account_id: string; display_name: string | null; handle: string | null; account_address: string;
      }>('select * from starknet.resolve_savings_recipient($1)', [account]);
      return rows[0] ?? null;
    });
    if (!found) return empty;
    const pool = this.config.STRK20_POOL_CONTRACT;
    if (!pool) return empty;
    const s = this.starknet.requireEnabled();
    const registered = await s.chain
      .callContract(pool, 'get_public_key', [found.account_address])
      .catch(() => { throw appError('SERVICE_PAUSED'); });
    return {
      accountId: found.savings_account_id,
      displayName: found.display_name,
      handle: found.handle,
      ready: typeof registered[0] === 'string' && BigInt(registered[0]) !== 0n,
    };
  }
}
