import { Inject } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { Args, Context, Field, ID, InputType, Int, Mutation, ObjectType, Query, Resolver } from '@nestjs/graphql';
import type { Pool } from 'pg';
import { withUserTx } from '@obiba/db';
import {
  hexEquals, savingsKeyAuthorization, savingsWebAuthnSignature, STARKNET_SEPOLIA_CHAIN_ID, validateAssetAmount,
  type TrackedDeposit,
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
import { RateLimit } from '../security/decorators';
import { identityOf, type ObibaRequest } from '../security/request';
import { StarknetBackendService } from './starknet.service';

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
}

function depositView(row: TrackedDeposit, inserted = false): StarknetDepositResult {
  return {
    depositId: row.id, status: row.status, amountUnits: row.amount_units, txHash: row.tx_hash,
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

@Resolver()
export class StarknetResolver {
  constructor(
    private readonly starknet: StarknetBackendService,
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly audit: AuditService,
  ) {}

  private env(): PayoutEnvironment {
    return this.config.NEAR_NETWORK === 'mainnet' ? 'mainnet' : 'testnet';
  }

  @Query(() => StarknetConfigView)
  async starknetConfig(): Promise<StarknetConfigView> {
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
    const funder = await this.pool
      .query<{ account: string }>('select account from ops.starknet_funder_status where id = 1')
      .then((r) => r.rows[0]?.account ?? null)
      .catch(() => null);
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
      depositAddress: funder ?? cfg.gatewayAddress,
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
      depositSetupPending: r.starkPublicKey === '0x0' &&
        (!r.gatewayAdmitted || !r.canReceive || !r.tongoPubX || !r.tongoPubY),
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
    let r;
    try {
      r = await s.accounts.registerAccount({
        ownerUid: uid,
        accountClass: cls,
        businessId: input.businessId ?? null,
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
  @RateLimit('money')
  async starknetSavingsSetup(
    @Context('req') req: ObibaRequest,
    @Args('accountId', { type: () => ID }) accountId: string,
  ): Promise<StarknetSavingsSetupView> {
    const { s, account, passkey, gatewayStatus } = await this.savingsSetup(identityOf(req).uid, accountId, true);
    return {
      credentialId: passkey.credential_id, prfSalt: passkey.prf_salt, wrappedKey: passkey.wrapped_key,
      wrapIv: passkey.wrap_iv, accountAddress: account.smartAccountAddress, gatewayAddress: s.config.gatewayAddress,
      chainId: s.config.chainId, keyNonce: String(gatewayStatus.keyNonce),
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
      return s.deposits.record(account.id, txHash, sender, mode, amount, true, client);
    });
    return depositView(row, row.inserted);
  }
}
