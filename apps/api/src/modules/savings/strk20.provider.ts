import type { Pool } from 'pg';
import type {
  ConfidentialSavingsProvider,
  SavingsAccountDescriptor,
  SavingsAuthorizationChallenge,
  SavingsAuthorizationInput,
  SavingsBackgroundSync,
  SavingsBalance,
  SavingsContext,
  SavingsHistoryEntry,
  SavingsOperationHandle,
  SavingsOperationRequest,
  SavingsOperationState,
  SavingsPayoutRecipient,
  SavingsPayoutRoute,
  SavingsProviderCapabilities,
  SavingsRecipientResolution,
  SavingsStatement,
  SavingsStatementRow,
  SavingsReconciliation,
  SavingsVerb,
  SavingsViewingKeyCustody,
  SavingsViewingKeyEnvelope,
} from '@obiba/intents';
import { SavingsError } from '@obiba/intents';
import { STARKNET_SEPOLIA_CHAIN_ID, Strk20AgentClient, hexEquals } from '@obiba/starknet-service';
import { withUserTx } from '@obiba/db';
import type { AppConfig } from '../../config';
import { classifyRecipient } from '../recipients';
import type { StarknetBackendService } from '../starknet.service';
import { requireSavingsSpending } from '../../security/savings-hold';

export const STRK20_SAVINGS_PROVIDER_ID = 'starknet-strk20';
export const STRK20_SAVINGS_DEVICE_FLOW = 'strk20-v1';
export const STRK20_SAVINGS_TREASURY_FLOW = 'strk20-relay-v1';
export const STRK20_CONFIDENTIAL_PAYOUT_RAIL = 'strk20_shield';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const STRK20_FEE_CEILING = { maxGasFee: 12000000000000000000n, maxPoolFee: 2000000000000000000n } as const;

const CAPABILITIES: SavingsProviderCapabilities = {
  supportsDeposits: true,
  supportsPrivateTransfers: true,
  supportsWithdrawals: true,
  supportsViewingKeyCustody: true,
  supportsViewingKeyRecovery: false,
  requiresDeviceAuthorization: true,
  serverObservableBalance: true,
  serverObservableHistory: true,
  supportsReconciliation: true,
};

const STATES: Record<string, SavingsOperationState> = {
  PREPARED: 'PREPARED',
  AUTHORIZED: 'AUTHORIZED',
  SUBMITTED: 'SUBMITTED',
  L2_CONFIRMED: 'CONFIRMED',
  SUBMISSION_UNKNOWN: 'SUBMISSION_UNKNOWN',
  RECONCILED: 'CONFIRMED',
  REVERTED: 'FAILED',
  EXPIRED: 'EXPIRED',
  SUPERSEDED: 'SUPERSEDED',
};

const VERBS: Record<string, SavingsVerb | 'RECEIVE'> = {
  SHIELD: 'ADD',
  TRANSFER: 'SEND',
  WITHDRAW: 'WITHDRAW',
  RECEIVED: 'RECEIVE',
};

const DIRECTIONS: Record<SavingsVerb, 'SHIELD' | 'TRANSFER' | 'WITHDRAW'> = {
  ADD: 'SHIELD',
  SEND: 'TRANSFER',
  WITHDRAW: 'WITHDRAW',
};

export class Strk20SavingsProvider implements ConfidentialSavingsProvider {
  readonly id = STRK20_SAVINGS_PROVIDER_ID;
  readonly chain = 'starknet';
  readonly maturity = 'testnet_ready' as const;
  readonly capabilities = CAPABILITIES;
  private client: Strk20AgentClient | null = null;

  constructor(
    private readonly starknet: StarknetBackendService,
    private readonly pool: Pool,
    private readonly config: AppConfig,
  ) {}

  private live(): boolean {
    return (
      this.config.NEAR_NETWORK !== 'mainnet' &&
      this.starknet.enabled &&
      Boolean(this.config.STRK20_AGENT_URL && this.config.STRK20_AGENT_TOKEN && this.config.STRK20_POOL_CONTRACT) &&
      hexEquals(this.starknet.config?.chainId ?? '0x0', STARKNET_SEPOLIA_CHAIN_ID)
    );
  }

  private agent(): Strk20AgentClient {
    this.client ??= new Strk20AgentClient(this.config.STRK20_AGENT_URL!, this.config.STRK20_AGENT_TOKEN!);
    return this.client;
  }

  private explorer(txHash: string | null): string | null {
    if (!txHash) return null;
    return (this.config.NEAR_NETWORK === 'mainnet' ? 'https://voyager.online/tx/' : 'https://sepolia.voyager.online/tx/') + txHash;
  }

  private descriptor(
    ctx: SavingsContext,
    status: SavingsAccountDescriptor['status'],
    account: { id: string; smartAccountAddress: string; publicBalanceUnits?: bigint } | null,
    unavailableReason: string | null,
  ): SavingsAccountDescriptor {
    const asset = this.starknet.config?.asset;
    const business = ctx.scope === 'BUSINESS';
    return {
      providerId: this.id,
      accountRef: business ? (ctx.businessId ? `treasury:${ctx.businessId}` : null) : (account?.id ?? null),
      accountAddress: business ? null : (account?.smartAccountAddress ?? null),
      status,
      scope: ctx.scope,
      chain: this.chain,
      network: 'sepolia',
      privacyMode: 'confidential',
      asset: {
        symbol: asset?.symbol ?? 'USDC',
        decimals: asset?.decimals ?? 6,
        contract: asset?.address ?? null,
        issuer: null,
      },
      balanceSource: 'LEDGER',
      balanceRole: business ? 'LEDGER_BACKING' : 'PRODUCT_BALANCE',
      custody: 'DEVICE_KEYS_SERVER_RELAY',
      maturity: this.maturity,
      deviceFlow: business ? STRK20_SAVINGS_TREASURY_FLOW : STRK20_SAVINGS_DEVICE_FLOW,
      addableUnits: business || account?.publicBalanceUnits === undefined ? null : account.publicBalanceUnits.toString(),
      supportedVerbs: business || status !== 'ACTIVE' ? [] : ['ADD', 'SEND', 'WITHDRAW'],
      unavailableReason,
    };
  }

  private async describeBusinessAccount(ctx: SavingsContext): Promise<SavingsAccountDescriptor> {
    if (!ctx.businessId) return this.descriptor(ctx, 'ABSENT', null, 'business_unknown');
    if (!this.live()) return this.descriptor(ctx, 'ABSENT', null, 'not_configured');
    const health = await this.agent().health().catch(() => null);
    if (!health || health.status !== 'ok') return this.descriptor(ctx, 'FAILED', null, 'unreachable');
    return this.descriptor(ctx, 'ACTIVE', null, null);
  }

  async describeAccount(ctx: SavingsContext): Promise<SavingsAccountDescriptor> {
    if (ctx.scope === 'BUSINESS') return this.describeBusinessAccount(ctx);
    if (!this.live() || !this.starknet.store) return this.descriptor(ctx, 'ABSENT', null, 'not_configured');
    const store = this.starknet.store;
    const rows = await withUserTx(this.pool, ctx.uid, (client) => store.listAccountsByOwner(ctx.uid, 'PERSONAL', client)).catch(
      () => null,
    );
    if (rows === null) return this.descriptor(ctx, 'FAILED', null, 'unreachable');
    const asset = this.starknet.config!.asset.address;
    const account = rows.find((row) => !row.businessId && hexEquals(row.assetContract, asset)) ?? null;
    if (!account) return this.descriptor(ctx, 'ABSENT', null, null);
    const ref = { id: account.id, smartAccountAddress: account.smartAccountAddress, publicBalanceUnits: account.publicBalanceUnits };
    if (account.frozen) return this.descriptor(ctx, 'SUSPENDED', ref, 'frozen');
    if (account.status !== 'ACTIVE') return this.descriptor(ctx, 'PROVISIONING', ref, account.status.toLowerCase());
    if (!account.gatewayAdmitted) return this.descriptor(ctx, 'PROVISIONING', ref, 'awaiting_admission');
    return this.descriptor(ctx, 'ACTIVE', ref, null);
  }

  async readBalance(ctx: SavingsContext, account: SavingsAccountDescriptor): Promise<SavingsBalance> {
    const decimals = account.asset.decimals;
    const unavailable = (reason: string): SavingsBalance => ({
      providerId: this.id,
      accountRef: account.accountRef,
      decimals,
      availableUnits: null,
      pendingUnits: null,
      confirmedUnits: null,
      unshieldedUnits: null,
      source: 'LEDGER',
      role: account.balanceRole,
      verifiedAt: null,
      stale: true,
      unavailableReason: reason,
    });
    if (ctx.scope === 'BUSINESS') return unavailable('no_business_account');
    if (!account.accountRef || !UUID.test(account.accountRef)) return unavailable('no_account');
    const read = await withUserTx(this.pool, ctx.uid, async (client) => {
      const live = await client.query<{
        available_units: string | null;
        pending_units: string | null;
        confirmed_units: string | null;
        unshielded_units: string | null;
        verified_at: Date | null;
      }>('select * from starknet.strk20_savings_balance_split($1)', [account.accountRef]);
      const first = live.rows[0] ?? null;
      if (first && first.available_units !== null && first.pending_units !== null) return first;
      const kept = await client.query<{
        available_units: string;
        pending_units: string;
        confirmed_units: string;
        unshielded_units: string | null;
        verified_at: Date;
      }>(
        `select available_units::text, pending_units::text, confirmed_units::text,
                unshielded_units::text, verified_at
           from indexing.balance_snapshots
          where provider_id = 'starknet-strk20' and account_ref = $1 and providers_agreed`,
        [account.accountRef],
      );
      return kept.rows[0] ?? first;
    }).catch(() => null);
    const row = read;
    if (!row) return unavailable('unreachable');
    if (row.available_units === null || row.pending_units === null) return unavailable('syncing');
    const needsUnlock = await this.receiptsNeedKey(ctx, account);
    return {
      providerId: this.id,
      accountRef: account.accountRef,
      decimals,
      availableUnits: row.available_units,
      pendingUnits: row.pending_units,
      confirmedUnits: row.confirmed_units,
      unshieldedUnits: row.unshielded_units ?? '0',
      source: 'LEDGER',
      role: account.balanceRole,
      verifiedAt: row.verified_at?.toISOString() ?? null,
      stale: false,
      unavailableReason: null,
      needsUnlock,
    };
  }

  private async receiptsNeedKey(ctx: SavingsContext, account: SavingsAccountDescriptor): Promise<boolean> {
    if (!this.live() || !account.accountAddress) return false;
    const waiting = await withUserTx(this.pool, ctx.uid, (client) =>
      client.query<{ waiting: boolean }>('select starknet.savings_receipts_waiting($1) as waiting', [account.accountRef]))
      .then(({ rows }) => rows[0]?.waiting === true, () => false);
    if (!waiting) return false;
    const background = await this.readBackgroundSync(ctx);
    if (background.enabled && background.keyStored) return false;
    return this.agent().holdsKey(account.accountAddress, 0).then((held) => !held, () => false);
  }

  async readHistory(ctx: SavingsContext, account: SavingsAccountDescriptor, limit: number): Promise<SavingsHistoryEntry[]> {
    if (ctx.scope === 'BUSINESS') return [];
    if (!account.accountRef || !UUID.test(account.accountRef)) return [];
    const rows = await withUserTx(this.pool, ctx.uid, async (client) => {
      const { rows } = await client.query<{
        id: string;
        direction: string;
        amount_units: string;
        state: string;
        tx_hash: string | null;
        updated_at: Date;
      }>('select * from starknet.strk20_savings_history($1)', [account.accountRef]);
      const { rows: payouts } = await client.query<{ id: string }>(
        'select savings_operation_id as id from ops.withdrawal_orders where savings_operation_id = any($1::uuid[])', [rows.map((row) => row.id)],
      );
      const outside = new Set(payouts.map((row) => row.id));
      const { rows: people } = await client.query<{ id: string; person: string | null; requested: boolean }>(
        'select * from starknet.savings_history_people($1, $2)', [account.accountRef, rows.map((row) => row.id)],
      );
      const other = new Map(people.map((row) => [row.id, row]));
      return rows.map((row) => ({ ...row, outside: outside.has(row.id), person: other.get(row.id)?.person ?? null,
        requested: other.get(row.id)?.requested === true }));
    }).catch(() => []);
    return rows.slice(0, Math.max(1, limit)).map((row) => ({
      id: row.id,
      providerId: this.id,
      verb: row.outside ? 'PAYOUT' : VERBS[row.direction] ?? 'ADD',
      amountUnits: row.amount_units,
      decimals: account.asset.decimals,
      state: STATES[row.state] ?? 'PREPARED',
      txRef: row.tx_hash,
      explorerUrl: this.explorer(row.tx_hash),
      occurredAt: row.updated_at.toISOString(),
      person: row.person,
      requested: row.requested,
    }));
  }

  async readStatement(ctx: SavingsContext, account: SavingsAccountDescriptor, from: Date, to: Date, limit: number): Promise<SavingsStatement> {
    if (ctx.scope === 'BUSINESS' || !account.accountRef || !UUID.test(account.accountRef)) throw new SavingsError('ACCOUNT_NOT_READY', 'no account');
    const found = await withUserTx(this.pool, ctx.uid, async (client) =>
      (await client.query<{ s: { opening: string; closing: string; complete: boolean; rows: SavingsStatementRow[] } | null }>(
        'select starknet.savings_statement($1, $2, $3, $4) as s', [account.accountRef, from, to, limit])).rows[0]?.s,
    );
    if (!found) throw new SavingsError('BALANCE_UNAVAILABLE', 'statement unavailable');
    return { decimals: account.asset.decimals, complete: found.complete, openingUnits: found.opening, closingUnits: found.closing, rows: found.rows };
  }

  async resolveRecipient(ctx: SavingsContext, query: string): Promise<SavingsRecipientResolution> {
    const empty: SavingsRecipientResolution = {
      providerId: this.id,
      accountRef: null,
      handle: null,
      displayName: null,
      ready: false,
      unavailableReason: this.live() ? null : 'not_configured',
    };
    if (!this.live()) return empty;
    const asked = classifyRecipient(query);
    const found = await withUserTx(this.pool, ctx.uid, async (client) => {
      let account = asked.value;
      if (asked.by !== 'account') {
        const fn = asked.by === 'handle' ? 'ops.resolve_recipient' : 'ops.resolve_recipient_by_phone';
        const { rows } = await client.query<{ account_id: string }>(`select account_id from ${fn}($1)`, [asked.value]);
        account = rows[0]?.account_id ?? '';
      }
      if (!account) return null;
      const { rows } = await client.query<{
        savings_account_id: string;
        display_name: string | null;
        handle: string | null;
        account_address: string;
      }>('select * from starknet.resolve_savings_recipient($1)', [account]);
      return rows[0] ?? null;
    }).catch(() => null);
    if (!found) return empty;
    const registered = await this.starknet
      .requireEnabled()
      .chain.callContract(this.config.STRK20_POOL_CONTRACT!, 'get_public_key', [found.account_address])
      .catch(() => null);
    if (registered === null) return { ...empty, unavailableReason: 'unreachable' };
    return {
      providerId: this.id,
      accountRef: found.savings_account_id,
      handle: found.handle,
      displayName: found.display_name,
      ready: typeof registered[0] === 'string' && BigInt(registered[0]) !== 0n,
      unavailableReason: null,
    };
  }

  async resolvePayoutRoute(ctx: SavingsContext, recipient: SavingsPayoutRecipient): Promise<SavingsPayoutRoute> {
    const route = (ready: boolean, unavailableReason: string | null, recipientRef: string | null = null, requiresRecipientSetup = false): SavingsPayoutRoute => ({
      providerId: this.id,
      reference: recipient.reference,
      recipientRef,
      rail: STRK20_CONFIDENTIAL_PAYOUT_RAIL,
      ready,
      requiresRecipientSetup,
      unavailableReason,
    });
    if (!this.live()) return route(false, 'not_configured');
    if (process.env.STRK20_PAYROLL_ENABLED !== 'true') return route(false, 'provider_unavailable');
    if (!ctx.businessId) return route(false, 'business_unknown');
    if (!recipient.uid) return route(false, 'recipient_unknown');
    const state = await withUserTx(this.pool, ctx.uid, async (client) => {
      const { rows } = await client.query<{ savings_account_id: string; account_address: string }>(
        'select * from starknet.business_payout_recipient($1, $2)',
        [ctx.businessId, recipient.uid],
      );
      const open = await client.query<{ ok: boolean }>('select ops.private_payout_ready(0) as ok');
      return { recipient: rows[0] ?? null, open: open.rows[0]?.ok === true };
    }).catch(() => undefined);
    if (state === undefined) return route(false, 'unreachable');
    if (!state.open) return route(false, 'provider_unavailable');
    const found = state.recipient;
    if (found === null) return route(false, 'recipient_setup', null, true);
    const registered = await this.starknet
      .requireEnabled()
      .chain.callContract(this.config.STRK20_POOL_CONTRACT!, 'get_public_key', [found.account_address])
      .catch(() => null);
    if (registered === null) return route(false, 'unreachable');
    if (!(typeof registered[0] === 'string' && BigInt(registered[0]) !== 0n)) return route(false, 'recipient_setup', null, true);
    return route(true, null, found.savings_account_id);
  }

  async endSession(ctx: SavingsContext): Promise<boolean> {
    if (!this.live()) return false;
    const released = await this.starknet.releaseSavingsKeys(ctx.uid).catch(() => 0);
    return released > 0;
  }

  async addReady(ctx: SavingsContext): Promise<boolean> {
    if (ctx.scope === 'BUSINESS') return false;
    const account = await this.describeAccount(ctx);
    if (account.status !== 'ACTIVE' || !account.accountRef || !account.accountAddress) return false;
    return this.agent().addReady(account.accountRef, account.accountAddress).then(({ ready }) => ready, () => false);
  }

  async cancelAdd(ctx: SavingsContext): Promise<boolean> {
    if (ctx.scope === 'BUSINESS') return false;
    const { rows } = await withUserTx(this.pool, ctx.uid, (client) =>
      client.query<{ returned: boolean }>('select starknet.cancel_savings_add() as returned'));
    return rows[0]?.returned === true;
  }

  async readBackgroundSync(ctx: SavingsContext): Promise<SavingsBackgroundSync> {
    const unavailable = (reason: string): SavingsBackgroundSync => ({
      providerId: this.id, supported: false, enabled: false, decidedAt: null, keyStored: false, unavailableReason: reason,
    });
    if (ctx.scope === 'BUSINESS') return unavailable('no_business_account');
    const account = await this.describeAccount(ctx);
    if (!account.accountRef || !UUID.test(account.accountRef)) return unavailable('no_account');
    const read = await withUserTx(this.pool, ctx.uid, async (client) => {
      const [sync, key] = await Promise.all([
        client.query<{ enabled: boolean; decided_at: Date }>(
          'select enabled, decided_at from starknet.strk20_background_sync where account_id = $1',
          [account.accountRef],
        ),
        client.query<{ stored: boolean }>('select stored from starknet.strk20_viewing_key_state($1)', [account.accountRef]),
      ]);
      return { sync: sync.rows[0] ?? null, stored: key.rows[0]?.stored === true };
    }).catch(() => null);
    if (!read) return unavailable('unreachable');
    return {
      providerId: this.id,
      supported: true,
      enabled: read.sync?.enabled === true,
      decidedAt: read.sync?.decided_at.toISOString() ?? null,
      keyStored: read.stored,
      unavailableReason: null,
    };
  }

  async setBackgroundSync(ctx: SavingsContext, enabled: boolean): Promise<boolean> {
    if (ctx.scope === 'BUSINESS') return false;
    const account = await this.describeAccount(ctx);
    if (!account.accountRef || !UUID.test(account.accountRef)) return false;
    const changed = await withUserTx(this.pool, ctx.uid, async (client) => {
      const { rows } = await client.query<{ set_strk20_background_sync: boolean }>(
        'select starknet.set_strk20_background_sync($1, $2)',
        [account.accountRef, enabled],
      );
      return rows[0]?.set_strk20_background_sync === true;
    }).catch(() => false);
    if (changed && !enabled && account.accountAddress) {
      await this.agent().releaseViewingKey(account.accountAddress).catch(() => undefined);
    }
    return changed;
  }

  async prepareOperation(
    ctx: SavingsContext,
    account: SavingsAccountDescriptor,
    request: SavingsOperationRequest,
  ): Promise<SavingsOperationHandle> {
    if (request.verb !== 'ADD' && ctx.scope === 'PERSONAL') {
      await withUserTx(this.pool, ctx.uid, (client) => requireSavingsSpending(client, account.accountRef!));
    }
    const prepared = await this.agent().prepare({
      uid: ctx.uid,
      accountId: account.accountRef!,
      requestKey: request.requestKey,
      direction: DIRECTIONS[request.verb],
      amountUnits: BigInt(request.amountUnits),
      maxGasFee: STRK20_FEE_CEILING.maxGasFee,
      maxPoolFee: STRK20_FEE_CEILING.maxPoolFee,
      recipientId: request.recipientAccountRef ?? undefined,
      destinationAddress: request.destinationAddress ?? undefined,
    });
    return {
      providerId: this.id,
      operationId: prepared.operationId,
      state: 'PREPARED',
      verb: request.verb,
      amountUnits: request.amountUnits,
      decimals: account.asset.decimals,
      requiresDeviceAuthorization: true,
      deviceFlow: STRK20_SAVINGS_DEVICE_FLOW,
      txRef: null,
      explorerUrl: null,
    };
  }

  async pendingAuthorization(ctx: SavingsContext): Promise<SavingsAuthorizationChallenge | null> {
    if (!this.live()) return null;
    const { challenge } = await this.agent().approvalChallenge(ctx.uid);
    if (!challenge) return null;
    return {
      providerId: this.id,
      requestId: challenge.requestId,
      digest: challenge.digest,
      stage: challenge.stage,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      payload: challenge as unknown as Record<string, unknown>,
    };
  }

  async authorizeOperation(ctx: SavingsContext, input: SavingsAuthorizationInput): Promise<boolean> {
    const { accepted } = await this.agent().approve(ctx.uid, input.digest, [...input.signature]);
    return accepted === true;
  }

  async declineAuthorization(ctx: SavingsContext): Promise<boolean> {
    const { denied } = await this.agent().deny(ctx.uid);
    return denied === true;
  }

  async executeOperation(ctx: SavingsContext, operationId: string): Promise<boolean> {
    const result = await this.agent().execute(operationId, ctx.uid);
    return typeof result.transactionHash === 'string' && result.transactionHash.length > 0;
  }

  async describeViewingKeyCustody(): Promise<SavingsViewingKeyCustody> {
    if (!this.live()) {
      return { providerId: this.id, custodianPublicKey: null, compatible: false, unavailableReason: 'not_configured' };
    }
    const health = await this.agent().health().catch(() => null);
    if (!health || health.status !== 'ok' || !health.viewingKeyPublic) {
      return { providerId: this.id, custodianPublicKey: null, compatible: false, unavailableReason: 'unreachable' };
    }
    return {
      providerId: this.id,
      custodianPublicKey: health.viewingKeyPublic,
      compatible: health.compatible !== false,
      unavailableReason: null,
    };
  }

  async submitViewingKey(ctx: SavingsContext, envelope: SavingsViewingKeyEnvelope): Promise<boolean> {
    const account = await this.describeAccount(ctx);
    if (account.status !== 'ACTIVE' || account.accountRef !== envelope.accountRef || !account.accountAddress) return false;
    const { epk, iv, ct } = envelope.payload;
    if (!epk || !iv || !ct) return false;
    const { accepted } = await this.agent().sealViewingKey(account.accountAddress, { epk, iv, ct });
    return accepted === true;
  }

  async reconcile(ctx: SavingsContext, operationId: string): Promise<SavingsReconciliation> {
    const account = await this.describeAccount(ctx);
    const history = account.status === 'ACTIVE' ? await this.readHistory(ctx, account, 50) : [];
    const entry = history.find((row) => row.id === operationId);
    if (!entry) return { reconciled: false, operationId, retryable: true, reason: 'unknown_operation' };
    if (entry.state === 'CONFIRMED') return { reconciled: true, operationId, state: entry.state, txRef: entry.txRef };
    if (entry.state === 'FAILED' || entry.state === 'EXPIRED' || entry.state === 'SUPERSEDED') {
      return { reconciled: false, operationId, retryable: false, reason: entry.state.toLowerCase() };
    }
    return { reconciled: false, operationId, retryable: true, reason: 'pending' };
  }
}
