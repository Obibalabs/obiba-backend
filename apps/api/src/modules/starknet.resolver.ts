import { Inject } from '@nestjs/common';
import { Args, Context, Field, ID, InputType, Int, Mutation, ObjectType, Query, Resolver } from '@nestjs/graphql';
import type { Pool } from 'pg';
import { withUserTx } from '@obiba/db';
import {
  normalizeStarknetAddress,
  supportedPayoutNetworks,
  StarknetPrivacySettlementAdapter,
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
export class StarknetDepositResult {
  @Field(() => ID) depositId!: string;
  @Field() status!: string;
  @Field() amountUnits!: string;
  @Field() txHash!: string;
  @Field() inserted!: boolean;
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
  ): Promise<StarknetAccountView[]> {
    const { uid } = identityOf(req);
    if (!this.starknet.enabled || !this.starknet.store) return [];
    const cls = accountClass === 'BUSINESS' ? 'BUSINESS' : accountClass === 'PERSONAL' ? 'PERSONAL' : undefined;
    const rows = await this.starknet.store.listAccountsByOwner(uid, cls);
    return rows.map((r) => ({
      id: r.id,
      accountClass: r.accountClass,
      businessId: r.businessId,
      smartAccountAddress: r.smartAccountAddress,
      publicBalanceUnits: r.publicBalanceUnits.toString(),
      gatewayAdmitted: r.gatewayAdmitted,
      canReceive: r.canReceive,
      frozen: r.frozen,
      status: r.status,
      tongoPubX: r.tongoPubX,
      tongoPubY: r.tongoPubY,
      lastSyncedBlock: r.lastSyncedBlock,
      createdAt: r.createdAt.toISOString(),
    }));
  }

  @Query(() => [StarknetOperationView])
  async starknetOperations(
    @Context('req') req: ObibaRequest,
    @Args('accountId', { type: () => ID }) accountId: string,
    @Args('first', { type: () => Int, defaultValue: 25 }) first: number,
  ): Promise<StarknetOperationView[]> {
    const { uid } = identityOf(req);
    if (!this.starknet.enabled || !this.starknet.store) return [];
    const acc = await this.starknet.store.getAccountById(accountId);
    if (!acc || acc.ownerUid !== uid) throw appError('NOT_FOUND', 'accountId');
    const ops = await this.starknet.store.listOperationsByAccount(accountId);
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
      canReceive: r.canReceive,
      frozen: r.frozen,
      status: r.status,
      tongoPubX: r.tongoPubX,
      tongoPubY: r.tongoPubY,
      lastSyncedBlock: r.lastSyncedBlock,
      createdAt: r.createdAt.toISOString(),
    };
  }

  @Mutation(() => StarknetDepositResult)
  @RateLimit('money')
  async recordStarknetDeposit(
    @Context('req') req: ObibaRequest,
    @Args('input') input: RecordStarknetDepositInput,
  ): Promise<StarknetDepositResult> {
    const { uid } = identityOf(req);
    const s = this.starknet.requireEnabled();
    const acc = await s.store.getAccountById(input.accountId);
    if (!acc || acc.ownerUid !== uid) throw appError('NOT_FOUND', 'accountId');
    if (!/^[1-9]\d{0,18}$/.test(input.amountUnits)) throw appError('BAD_INPUT', 'amountUnits');
    const sender = normalizeStarknetAddress(input.senderAddress);
    const txHash = normalizeStarknetAddress(input.txHash);
    if (!sender || !txHash) throw appError('BAD_INPUT', 'txHash');
    const adapter = new StarknetPrivacySettlementAdapter({
      network: this.env() === 'mainnet' ? 'mainnet' : 'sepolia',
      rpcUrl: s.config.rpcUrl,
      usdcContract: s.config.asset.address,
      privacyPoolContract: s.config.shieldedPoolAddress ?? null,
      gatewayContract: s.config.gatewayAddress,
    });
    const desc = adapter.describeDestinations({ uid, privacyMode: 'confidential', starknetAccount: acc.smartAccountAddress })[0]!;
    const verified = await adapter.verifyDestinationSettlement({
      destination: desc,
      txHash,
      recipient: acc.smartAccountAddress,
      minAmount: BigInt(input.amountUnits),
    });
    if (!verified.verified) {
      throw appError('BAD_INPUT', verified.reason);
    }
    const mode =
      input.shieldingMode === 'SHIELDED_POOL' || input.shieldingMode === 'PUBLIC_ONLY'
        ? input.shieldingMode
        : 'DIRECT_GATEWAY';
    const ingested = await s.orchestrator.ingestDepositEvent({
      recipientAccountAddress: acc.smartAccountAddress,
      assetContract: s.config.asset.address,
      amountUnits: BigInt(verified.settledAmount),
      sourceTxHash: verified.txHash,
      sourceEventIndex: input.eventIndex,
      sourceBlockNumber: Number(verified.blockOrLedger) || 0,
      senderAddress: sender,
      shieldingMode: mode,
    });
    await this.audit.record({
      actor: uid,
      action: 'starknet.deposit_record',
      target: ingested.deposit.id,
      outcome: 'ALLOWED',
      requestId: req.requestId,
      details: { inserted: !ingested.duplicate, status: ingested.deposit.status },
    });
    return {
      depositId: ingested.deposit.id,
      status: ingested.deposit.status,
      amountUnits: ingested.deposit.amountUnits.toString(),
      txHash: ingested.deposit.sourceTxHash,
      inserted: !ingested.duplicate,
    };
  }
}
