import { Inject, Injectable, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { GraphQLError } from 'graphql';
import type { Pool, PoolClient } from 'pg';
import { BusinessError, RelayRejected, type InvocationRequest, type VerifiedCaller } from '@obiba/confidential';
import { withUserTx } from '@obiba/db';
import { emailJob, enqueueEmail } from '@obiba/domain';
import { APP_CONFIG, explorerTxUrl, type AppConfig } from '../config';
import { appError } from '../errors';
import { AuditService } from '../infra/audit';
import { PG_POOL, PRIVATE_BALANCES } from '../infra/tokens';
import type { PrivateBalances } from './private-balance.resolver';
import { amount as parseAmountUnits } from './validation';

export type PersonalAccountType = 'CONFIDENTIAL' | 'PUBLIC';
export type PersonalAccountStatus = 'CREATING' | 'ACTIVE' | 'INACTIVE' | 'SUSPENDED' | 'DELETION_PENDING' | 'ARCHIVED';
export type PersonalTransferDirection = 'PUBLIC_TO_PUBLIC' | 'PUBLIC_TO_CONFIDENTIAL' | 'CONFIDENTIAL_TO_PUBLIC';
export type PersonalTransferExecutionMethod = 'INTERNAL_LEDGER' | 'ON_CHAIN_BRIDGE_SHIELD' | 'CONFIDENTIAL_WITHDRAWAL' | 'CUSTODY_SHIELD_BATCH';
export type PersonalTransferStatus =
  | 'PENDING'
  | 'PROCESSING'
  | 'SETTLED_AWAITING_SHIELDING'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED'
  | 'RECOVERY_REQUIRED';

interface NetworkFunds {
  drawable: bigint;
  pending: bigint;
  arrived: bigint;
}

const NO_NETWORK_FUNDS: NetworkFunds = { drawable: 0n, pending: 0n, arrived: 0n };

export interface PersonalAccountRow {
  id: string;
  uid: string;
  account_type: PersonalAccountType;
  slot: number;
  label: string;
  status: PersonalAccountStatus;
  network: string;
  network_name: string;
  asset: string;
  asset_decimals: number;
  wallet_address: string | null;
  ledger_ref: string | null;
  deactivated_at: Date | null;
  suspended_at: Date | null;
  deletion_requested_at: Date | null;
  archived_at: Date | null;
  status_reason: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface PersonalAccountEventRow {
  id: string;
  account_id: string;
  event_type: string;
  from_status: string | null;
  to_status: string | null;
  from_label: string | null;
  to_label: string | null;
  reason: string | null;
  created_at: Date;
}

export interface PersonalAccountTransferRow {
  id: string;
  uid: string;
  client_request_id: string | null;
  source_account_id: string;
  destination_account_id: string;
  asset: string;
  amount: string;
  source_decimals: number;
  destination_amount: string | null;
  destination_decimals: number;
  fee_amount: string;
  source_network: string;
  destination_network: string;
  direction: PersonalTransferDirection;
  execution_method: PersonalTransferExecutionMethod;
  status: PersonalTransferStatus;
  provider_ref: string | null;
  source_tx_hash: string | null;
  destination_tx_hash: string | null;
  shielding_tx_hash: string | null;
  journal_id: string | null;
  disclosure_accepted: boolean;
  error_code: string | null;
  error_message: string | null;
  relay_operation_id?: string | null;
  withdraw_destination?: string | null;
  created_at: Date;
  updated_at: Date;
  completed_at: Date | null;
}

export interface PersonalAccountBalanceData {
  posted: string;
  held: string;
  available: string;
  networkUnits: string;
  currency: string;
  decimals: number;
  source: 'PUBLIC_LEDGER' | 'CLIENT_ZK';
}

export interface PersonalAccountData {
  id: string;
  accountType: PersonalAccountType;
  slot: number;
  label: string;
  status: PersonalAccountStatus;
  network: string;
  networkName: string;
  asset: string;
  assetDecimals: number;
  walletAddress: string | null;
  capabilities: string[];
  balance: PersonalAccountBalanceData | null;
  deactivatedAt: string | null;
  suspendedAt: string | null;
  deletionRequestedAt: string | null;
  archivedAt: string | null;
  statusReason: string | null;
  createdAt: string;
}

export interface PersonalAccountEventData {
  id: string;
  accountId: string;
  eventType: string;
  fromStatus: string | null;
  toStatus: string | null;
  fromLabel: string | null;
  toLabel: string | null;
  reason: string | null;
  createdAt: string;
}

export interface PersonalAccountDeletionBlocker {
  code: string;
  message: string;
}

export interface PersonalAccountDeletionCheckData {
  accountId: string;
  eligible: boolean;
  accountStatus: PersonalAccountStatus;
  blockers: PersonalAccountDeletionBlocker[];
  balanceAvailable: string;
  balanceHeld: string;
  pendingTransferCount: number;
  pendingDepositCount: number;
  pendingWithdrawalCount: number;
  pendingOpCount: number;
  otherActiveCount: number;
}

export interface PersonalAccountLimitsData {
  maxConfidential: number;
  maxPublic: number;
  confidentialCount: number;
  publicCount: number;
  canCreateConfidential: boolean;
  canCreatePublic: boolean;
}

export interface PersonalAccountTransactionData {
  id: string;
  accountId: string;
  kind: string;
  direction: 'IN' | 'OUT';
  status: string;
  amount: string;
  currency: string;
  decimals: number;
  counterparty: string | null;
  txHash: string | null;
  explorerUrl: string | null;
  transferId: string | null;
  createdAt: string;
}

export interface PersonalUnifiedTransactionData {
  id: string;
  accountId: string;
  accountLabel: string;
  accountType: PersonalAccountType;
  counterpartyAccountId: string | null;
  counterpartyAccountLabel: string | null;
  counterpartyLabel: string | null;
  kind: string;
  direction: 'IN' | 'OUT' | 'SELF';
  status: string;
  amount: string;
  feeAmount: string;
  asset: string;
  decimals: number;
  network: string;
  txHash: string | null;
  explorerUrl: string | null;
  transferId: string | null;
  errorMessage: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface PersonalUnifiedOverviewData {
  accounts: PersonalAccountData[];
  limits: PersonalAccountLimitsData;
  transactions: PersonalUnifiedTransactionData[];
  hasMore: boolean;
  nextCursor: string | null;
}

export interface PersonalAccountTransferData {
  transferId: string;
  sourceAccountId: string;
  sourceLabel: string | null;
  destinationAccountId: string;
  destinationLabel: string | null;
  asset: string;
  amount: string;
  sourceDecimals: number;
  destinationAmount: string | null;
  destinationDecimals: number;
  feeAmount: string;
  sourceNetwork: string;
  destinationNetwork: string;
  direction: PersonalTransferDirection;
  executionMethod: PersonalTransferExecutionMethod;
  status: PersonalTransferStatus;
  providerRef: string | null;
  sourceTxHash: string | null;
  destinationTxHash: string | null;
  shieldingTxHash: string | null;
  journalId: string | null;
  disclosureAccepted: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface PersonalTransferQuoteData {
  sourceAccountId: string;
  destinationAccountId: string;
  direction: PersonalTransferDirection;
  executionMethod: PersonalTransferExecutionMethod;
  supported: boolean;
  unavailableReason: string | null;
  asset: string;
  amount: string;
  sourceDecimals: number;
  estimatedDestinationAmount: string | null;
  destinationDecimals: number;
  feeAmount: string;
  sourceNetwork: string;
  destinationNetwork: string;
  availableBalance: string | null;
  sufficientBalance: boolean;
  requiresDisclosure: boolean;
  disclosureText: string | null;
  withdrawDestination: string | null;
}

export interface BoundaryTransferExecutors {
  executeConfidentialToPublic?: (input: {
    transferId: string;
    uid: string;
    source: PersonalAccountRow;
    destination: PersonalAccountRow;
    amountUnits: bigint;
  }) => Promise<
    | { ok: true; destinationAmount: string; feeAmount: string; sourceTxHash: string; destinationTxHash: string }
    | { ok: false; errorCode: string; errorMessage: string }
  >;
}

export const BOUNDARY_TRANSFER_EXECUTORS = Symbol('BOUNDARY_TRANSFER_EXECUTORS');

const MAX_CONFIDENTIAL = 1;
const MAX_PUBLIC = 2;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9 .,'&()-]{0,47}$/;
const MAX_TRANSFER_UNITS = 100_000n;
const TERMINAL_DEPOSIT_STATUSES = ['CREDITED', 'REFUNDED', 'EXPIRED', 'FAILED', 'AUTHORIZATION_REJECTED', 'SOURCE_FAILED'];
const TERMINAL_WITHDRAWAL_STATUSES = ['COMPLETED', 'REFUNDED', 'FAILED'];
const PENDING_OP_STATUSES = ['COSIGNED', 'SUBMITTED', 'RELAYED', 'UNKNOWN'];
const UNRESOLVED_TRANSFER_STATUSES = ['PENDING', 'PROCESSING', 'SETTLED_AWAITING_SHIELDING', 'RECOVERY_REQUIRED'];

export function normalizeAccountLabel(raw: string): string {
  const collapsed = raw.trim().replace(/\s+/g, ' ');
  if (collapsed.length < 1 || collapsed.length > 48 || !LABEL_RE.test(collapsed)) {
    throw appError('BAD_INPUT', 'label');
  }
  return collapsed;
}

function walletBacked(account: Pick<PersonalAccountRow, 'ledger_ref'>): boolean {
  return account.ledger_ref?.startsWith('wallet:') ?? false;
}

function capabilitiesFor(account: PersonalAccountRow, privateMoves: boolean, confidentialToPublic: boolean): string[] {
  if (account.status !== 'ACTIVE') {
    if (account.status === 'INACTIVE') return ['view_history', 'recovery_only', 'reactivate'];
    if (account.status === 'SUSPENDED') return ['view_history', 'recovery_only'];
    if (account.status === 'DELETION_PENDING') return ['view_history', 'cancel_deletion'];
    return ['view_history'];
  }
  if (account.account_type === 'CONFIDENTIAL') {
    const caps = ['send_confidential', 'receive_confidential', 'deposit_other_networks', 'request'];
    if (confidentialToPublic) caps.push('transfer_to_public');
    return caps;
  }
  if (walletBacked(account)) return ['wallet_backed', 'send_obiba', 'receive_wallet', 'deposit_other_networks', 'withdraw_other_networks', 'request', 'pay'];
  const caps = ['send_obiba', 'receive_wallet', 'deposit_other_networks', 'withdraw_other_networks', 'transfer_to_public', 'request', 'pay'];
  if (privateMoves) caps.push('transfer_to_confidential');
  return caps;
}

function directionOf(source: PersonalAccountRow, dest: PersonalAccountRow): PersonalTransferDirection {
  if (source.account_type === 'PUBLIC' && dest.account_type === 'PUBLIC') return 'PUBLIC_TO_PUBLIC';
  if (source.account_type === 'PUBLIC' && dest.account_type === 'CONFIDENTIAL') return 'PUBLIC_TO_CONFIDENTIAL';
  return 'CONFIDENTIAL_TO_PUBLIC';
}

function executionMethodOf(direction: PersonalTransferDirection): PersonalTransferExecutionMethod {
  switch (direction) {
    case 'PUBLIC_TO_PUBLIC':
      return 'INTERNAL_LEDGER';
    case 'PUBLIC_TO_CONFIDENTIAL':
      return 'CUSTODY_SHIELD_BATCH';
    case 'CONFIDENTIAL_TO_PUBLIC':
      return 'CONFIDENTIAL_WITHDRAWAL';
  }
}

function defaultLabel(type: PersonalAccountType, slot: number): string {
  return type === 'CONFIDENTIAL' ? 'Confidential Personal' : `Public Personal ${slot}`;
}

function mapChainStatus(status: string): PersonalAccountStatus {
  if (status === 'active') return 'ACTIVE';
  if (status === 'frozen' || status === 'quarantined') return 'SUSPENDED';
  return 'CREATING';
}

@Injectable()
export class PersonalAccountsService {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly audit: AuditService,
    @Optional() @Inject(BOUNDARY_TRANSFER_EXECUTORS) private readonly executors?: BoundaryTransferExecutors | null,
    @Optional() @Inject(PRIVATE_BALANCES) private readonly balances?: PrivateBalances | null,
  ) {}

  private confidentialToPublicCustody(): string | null {
    if (!this.config.PRIVATE_MOVES_ENABLED) return null;
    if (!this.config.STELLAR_SETTLEMENT_CUSTODY_ADDRESS) return null;
    if (!this.balances?.service) return null;
    return this.config.STELLAR_SETTLEMENT_CUSTODY_ADDRESS;
  }

  private confidentialToPublicEnabled(): boolean {
    return Boolean(this.confidentialToPublicCustody() || this.executors?.executeConfidentialToPublic);
  }

  private async reconcileWithdrawalRow(
    uid: string,
    row: PersonalAccountTransferRow,
    labels: Map<string, string>,
    requestId?: string,
  ): Promise<PersonalAccountTransferRow> {
    if (
      row.execution_method !== 'CONFIDENTIAL_WITHDRAWAL' ||
      !row.relay_operation_id ||
      !this.balances?.service ||
      (row.status !== 'PENDING' && row.status !== 'PROCESSING' && row.status !== 'RECOVERY_REQUIRED')
    ) {
      return row;
    }
    const outcome = await this.balances.service.personal.reconcileWithdrawal(row.id, row.relay_operation_id);
    if (outcome === 'pending') return row;
    return withUserTx(this.pool, uid, async (c) => {
      const updated = (
        await c.query<PersonalAccountTransferRow>(
          `select id, uid, client_request_id, source_account_id, destination_account_id, asset, amount::text, source_decimals,
                  destination_amount::text, destination_decimals, fee_amount::text, source_network, destination_network,
                  direction, execution_method, status, provider_ref, source_tx_hash, destination_tx_hash, shielding_tx_hash,
                  journal_id::text, disclosure_accepted, error_code, error_message, relay_operation_id, withdraw_destination,
                  created_at, updated_at, completed_at
             from ops.personal_account_transfers
            where uid = $1 and id = $2`,
          [uid, row.id],
        )
      ).rows[0];
      if (!updated) return row;
      const sourceLabel = (labels.get(updated.source_account_id) ?? 'Confidential').slice(0, 80);
      const destinationLabel = (labels.get(updated.destination_account_id) ?? 'Public').slice(0, 80);
      if (updated.status === 'COMPLETED' && row.status !== 'COMPLETED') {
        await this.audit.record(
          {
            actor: uid,
            action: 'personal_transfer.confidential_to_public',
            target: updated.id,
            outcome: 'ALLOWED',
            requestId: requestId ?? 'internal',
            details: { source: updated.source_account_id, destination: updated.destination_account_id, journal: updated.journal_id },
          },
          c,
        );
        await enqueueEmail(
          c,
          emailJob('PERSONAL_TRANSFER_COMPLETED', { uid }, `personal:transfer:${updated.id}:completed`, {
            transferId: updated.id,
            sourceLabel,
            destinationLabel,
            direction: 'CONFIDENTIAL_TO_PUBLIC',
            units: null,
            decimals: updated.source_decimals,
            asset: updated.asset,
            at: new Date(updated.completed_at ?? Date.now()).toISOString(),
          }),
        );
      } else if ((updated.status === 'FAILED' || updated.status === 'RECOVERY_REQUIRED') && row.status !== updated.status) {
        await enqueueEmail(
          c,
          emailJob('PERSONAL_TRANSFER_FAILED', { uid }, `personal:transfer:${updated.id}:failed`, {
            transferId: updated.id,
            sourceLabel,
            destinationLabel,
            recoveryRequired: updated.status === 'RECOVERY_REQUIRED',
            at: new Date(updated.updated_at).toISOString(),
          }),
        );
      }
      return updated;
    });
  }

  private translatePrivateError(error: unknown): never {
    if (error instanceof BusinessError) {
      throw new GraphQLError(error.message, { extensions: { code: error.code } });
    }
    if (error instanceof RelayRejected) {
      throw new GraphQLError('This transfer cannot be sent right now.', { extensions: { code: 'RELAY_REJECTED' } });
    }
    throw error;
  }

  private stellarNetworkKey(): string {
    const net = this.config.PRIVATE_BALANCE_NETWORK ?? (this.config.NEAR_NETWORK === 'mainnet' ? 'mainnet' : 'testnet');
    return net === 'mainnet' ? 'stellar' : `stellar-${net}`;
  }

  private stellarNetworkName(): string {
    const net = this.config.PRIVATE_BALANCE_NETWORK ?? (this.config.NEAR_NETWORK === 'mainnet' ? 'mainnet' : 'testnet');
    return net === 'mainnet' ? 'Stellar' : net === 'testnet' ? 'Stellar Testnet' : 'Stellar Local';
  }

  private settlementMismatch(row: PersonalAccountRow): boolean {
    return row.network !== this.stellarNetworkKey() || row.network_name !== this.stellarNetworkName();
  }

  private ownStellarAddress(row: PersonalAccountRow): string | null {
    const a = row.wallet_address;
    if (!a || !/^G[A-Z2-7]{55}$/.test(a) || !row.network.startsWith('stellar')) return null;
    if (a === this.config.STELLAR_SETTLEMENT_CUSTODY_ADDRESS || a === this.config.PRIVATE_BALANCE_VIEW_ACCOUNT) return null;
    return a;
  }

  private txExplorerUrl(txHash: string, network: string | null): string | null {
    if (/^[0-9a-f]{64}$/i.test(txHash) || network?.startsWith('stellar')) {
      const net = this.config.PRIVATE_BALANCE_NETWORK ?? (this.config.NEAR_NETWORK === 'mainnet' ? 'mainnet' : 'testnet');
      if (net !== 'mainnet' && net !== 'testnet') return null;
      return `https://stellar.expert/explorer/${net === 'mainnet' ? 'public' : 'testnet'}/tx/${encodeURIComponent(txHash)}`;
    }
    return explorerTxUrl(this.config, txHash);
  }

  private async lockUserAccounts(c: PoolClient, uid: string): Promise<void> {
    await c.query("select pg_advisory_xact_lock(hashtextextended('pa:' || $1, 0))", [uid]);
  }

  private async recordLifecycleEvent(
    c: PoolClient,
    input: {
      accountId: string;
      uid: string;
      eventType: string;
      fromStatus?: string | null;
      toStatus?: string | null;
      fromLabel?: string | null;
      toLabel?: string | null;
      reason?: string | null;
    },
  ): Promise<void> {
    await c.query(
      `insert into identity.personal_account_events(account_id, uid, event_type, from_status, to_status, from_label, to_label, reason)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        input.accountId,
        input.uid,
        input.eventType,
        input.fromStatus ?? null,
        input.toStatus ?? null,
        input.fromLabel ?? null,
        input.toLabel ?? null,
        input.reason ? input.reason.slice(0, 240) : null,
      ],
    );
  }

  private async ensurePrimaryAccounts(c: PoolClient, uid: string): Promise<void> {
    const userRow = (await c.query<{ privacy_mode: string }>('select privacy_mode from identity.users where uid = $1', [uid])).rows[0];
    if (!userRow) throw appError('PROFILE_REQUIRED');
    const existingAny = (await c.query<{ c: string }>('select count(*)::text as c from identity.personal_accounts where uid = $1', [uid])).rows[0];
    if (Number(existingAny?.c ?? '0') > 0) {
      await this.adoptStrandedBalance(c, uid);
      return;
    }

    const chainRow = (await c.query<{ account_id: string; status: string }>('select account_id, status from chain.accounts where uid = $1', [uid])).rows[0];
    if (chainRow) {
      const inserted = await c.query<PersonalAccountRow>(
        `insert into identity.personal_accounts(uid, account_type, slot, label, status, network, network_name, asset, asset_decimals, wallet_address, ledger_ref)
         values ($1, 'PUBLIC', 1, 'Public Personal 1', $2, $3, $4, 'USDC', 6, $5, $5)
         on conflict (uid, account_type, slot) where status <> 'ARCHIVED' do nothing
         returning *`,
        [uid, mapChainStatus(chainRow.status), this.stellarNetworkKey(), this.stellarNetworkName(), chainRow.account_id],
      );
      if (inserted.rows[0]) {
        await this.recordLifecycleEvent(c, {
          accountId: inserted.rows[0].id,
          uid,
          eventType: 'CREATED',
          toStatus: inserted.rows[0].status,
          toLabel: inserted.rows[0].label,
          reason: 'Mapped from existing public wallet',
        });
      }
    }
    if (userRow.privacy_mode === 'confidential') {
      const stellarAddr = this.config.STELLAR_SETTLEMENT_CUSTODY_ADDRESS ?? this.config.PRIVATE_BALANCE_VIEW_ACCOUNT ?? null;
      const inserted = await c.query<PersonalAccountRow>(
        `insert into identity.personal_accounts(uid, account_type, slot, label, status, network, network_name, asset, asset_decimals, wallet_address, ledger_ref)
         values ($1, 'CONFIDENTIAL', 1, 'Confidential Personal', 'ACTIVE', $2, $3, 'USDC', 7, $4, null)
         on conflict (uid, account_type, slot) where status <> 'ARCHIVED' do nothing
         returning *`,
        [uid, this.stellarNetworkKey(), this.stellarNetworkName(), stellarAddr],
      );
      if (inserted.rows[0]) {
        await this.recordLifecycleEvent(c, {
          accountId: inserted.rows[0].id,
          uid,
          eventType: 'CREATED',
          toStatus: inserted.rows[0].status,
          toLabel: inserted.rows[0].label,
          reason: 'Mapped from existing confidential wallet',
        });
      }
    }
    await this.adoptStrandedBalance(c, uid);
  }

  private async adoptStrandedBalance(c: PoolClient, uid: string): Promise<void> {
    const ref = (await c.query<{ ref: string | null }>('select ledger.stranded_public_ref() as ref')).rows[0]?.ref ?? null;
    if (!ref) return;
    const used = await c.query<{ slot: number }>("select slot from identity.personal_accounts where uid = $1 and account_type = 'PUBLIC' and status <> 'ARCHIVED'", [uid]);
    const taken = new Set(used.rows.map((r) => Number(r.slot)));
    const slot = [1, 2].find((n) => !taken.has(n));
    if (!slot) return;
    const stellar = ref.startsWith('stellar_pub:');
    const label = defaultLabel('PUBLIC', slot);
    const inserted = await c.query<PersonalAccountRow>(
      `insert into identity.personal_accounts(uid, account_type, slot, label, status, network, network_name, asset, asset_decimals, wallet_address, ledger_ref)
       values ($1, 'PUBLIC', $2, $3, 'ACTIVE', $4, $5, 'USDC', 6, $6, $7)
       on conflict do nothing
       returning *`,
      [
        uid,
        slot,
        label,
        this.stellarNetworkKey(),
        this.stellarNetworkName(),
        stellar ? (this.config.STELLAR_SETTLEMENT_CUSTODY_ADDRESS ?? ref) : ref,
        ref,
      ],
    );
    if (inserted.rows[0]) {
      await this.recordLifecycleEvent(c, {
        accountId: inserted.rows[0].id,
        uid,
        eventType: 'CREATED',
        toStatus: inserted.rows[0].status,
        toLabel: inserted.rows[0].label,
        reason: 'Holds deposits received before this account existed',
      });
    }
  }

  private async readBalancesBatched(c: PoolClient): Promise<Map<string, { posted: string; held: string; available: string }>> {
    const rows = (
      await c.query<{ personal_account_id: string; posted: string; held: string; available: string }>(
        'select personal_account_id, posted::text, held::text, available::text from ledger.personal_account_balances_for_user()',
      )
    ).rows;
    const out = new Map<string, { posted: string; held: string; available: string }>();
    for (const r of rows) {
      out.set(r.personal_account_id, { posted: r.posted, held: r.held, available: r.available });
    }
    return out;
  }

  private maxPublic(): number {
    return this.config.NEAR_NETWORK === 'mainnet' ? 1 : MAX_PUBLIC;
  }

  private holdsNetworkBalances(row: PersonalAccountRow): boolean {
    return row.account_type === 'PUBLIC' && row.slot === 1 && row.status !== 'ARCHIVED';
  }

  private scaleNetworkUnits(units: bigint, decimals: number): bigint {
    const assetDecimals = this.config.STARKNET_ASSET_DECIMALS ?? 6;
    if (units === 0n) return 0n;
    if (decimals >= assetDecimals) return units * 10n ** BigInt(decimals - assetDecimals);
    return units / 10n ** BigInt(assetDecimals - decimals);
  }

  private async networkFunds(c: PoolClient, decimals: number): Promise<NetworkFunds> {
    const res = await c.query<{ drawable_units: string; pending_units: string; blocked_units: string }>(
      'select drawable_units, pending_units, blocked_units from ops.network_funds()',
    );
    const row = res.rows[0];
    return {
      drawable: this.scaleNetworkUnits(BigInt(row?.drawable_units ?? '0'), decimals),
      pending: this.scaleNetworkUnits(BigInt(row?.pending_units ?? '0'), decimals),
      arrived: this.scaleNetworkUnits(BigInt(row?.blocked_units ?? '0'), decimals),
    };
  }

  private withNetworkBalances(
    row: PersonalAccountRow,
    bal: { posted: string; held: string; available: string } | undefined,
    funds: NetworkFunds,
  ): PersonalAccountBalanceData {
    const posted = BigInt(bal?.posted ?? '0') + funds.drawable + funds.pending;
    const available = BigInt(bal?.available ?? '0') + funds.drawable;
    const held = BigInt(bal?.held ?? '0') + funds.pending;
    return {
      posted: posted.toString(),
      held: held.toString(),
      available: available.toString(),
      networkUnits: funds.arrived.toString(),
      currency: row.asset,
      decimals: row.asset_decimals,
      source: 'PUBLIC_LEDGER',
    };
  }

  private balanceFromMap(
    row: PersonalAccountRow,
    balances: Map<string, { posted: string; held: string; available: string }>,
    funds: NetworkFunds = NO_NETWORK_FUNDS,
  ): PersonalAccountBalanceData | null {
    if (row.account_type === 'CONFIDENTIAL') return null;
    return this.withNetworkBalances(row, balances.get(row.id), this.holdsNetworkBalances(row) ? funds : NO_NETWORK_FUNDS);
  }

  private async readBalance(c: PoolClient, row: PersonalAccountRow): Promise<PersonalAccountBalanceData | null> {
    if (row.account_type === 'CONFIDENTIAL') {
      return null;
    }
    const bal = (
      await c.query<{ posted: string; held: string; available: string }>(
        'select posted::text, held::text, available::text from ledger.personal_account_balance($1)',
        [row.id],
      )
    ).rows[0];
    const funds = this.holdsNetworkBalances(row) ? await this.networkFunds(c, row.asset_decimals) : NO_NETWORK_FUNDS;
    return this.withNetworkBalances(row, bal, funds);
  }

  private toAccountData(row: PersonalAccountRow, balance: PersonalAccountBalanceData | null): PersonalAccountData {
    return {
      id: row.id,
      accountType: row.account_type,
      slot: row.slot,
      label: row.label,
      status: row.status,
      network: row.network,
      networkName: row.network_name,
      asset: row.asset,
      assetDecimals: row.asset_decimals,
      walletAddress: this.ownStellarAddress(row),
      capabilities: capabilitiesFor(row, this.config.PRIVATE_MOVES_ENABLED, this.confidentialToPublicEnabled()),
      balance,
      deactivatedAt: row.deactivated_at ? new Date(row.deactivated_at).toISOString() : null,
      suspendedAt: row.suspended_at ? new Date(row.suspended_at).toISOString() : null,
      deletionRequestedAt: row.deletion_requested_at ? new Date(row.deletion_requested_at).toISOString() : null,
      archivedAt: row.archived_at ? new Date(row.archived_at).toISOString() : null,
      statusReason: row.status_reason ?? null,
      createdAt: new Date(row.created_at).toISOString(),
    };
  }

  private toTransferData(row: PersonalAccountTransferRow, labels: Map<string, string>): PersonalAccountTransferData {
    return {
      transferId: row.id,
      sourceAccountId: row.source_account_id,
      sourceLabel: labels.get(row.source_account_id) ?? null,
      destinationAccountId: row.destination_account_id,
      destinationLabel: labels.get(row.destination_account_id) ?? null,
      asset: row.asset,
      amount: row.amount,
      sourceDecimals: row.source_decimals,
      destinationAmount: row.destination_amount,
      destinationDecimals: row.destination_decimals,
      feeAmount: row.fee_amount,
      sourceNetwork: row.source_network,
      destinationNetwork: row.destination_network,
      direction: row.direction,
      executionMethod: row.execution_method,
      status: row.status,
      providerRef: row.provider_ref,
      sourceTxHash: row.source_tx_hash,
      destinationTxHash: row.destination_tx_hash,
      shieldingTxHash: row.shielding_tx_hash,
      journalId: row.journal_id,
      disclosureAccepted: row.disclosure_accepted,
      errorCode: row.error_code,
      errorMessage: row.error_message,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
      completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : null,
    };
  }

  async listAccounts(uid: string, includeArchived = false): Promise<{ accounts: PersonalAccountData[]; limits: PersonalAccountLimitsData }> {
    return withUserTx(this.pool, uid, async (c) => {
      await this.ensurePrimaryAccounts(c, uid);
      const allRows = (
        await c.query<PersonalAccountRow>(
          `select * from identity.personal_accounts
            where uid = $1
            order by case when status = 'ARCHIVED' then 2 when account_type = 'CONFIDENTIAL' then 0 else 1 end, slot asc, created_at desc`,
          [uid],
        )
      ).rows;
      const occupying = allRows.filter((r) => r.status !== 'ARCHIVED');
      const visible = includeArchived ? allRows : occupying;
      const balances = await this.readBalancesBatched(c);
      const funds = await this.networkFunds(c, visible.find((row) => this.holdsNetworkBalances(row))?.asset_decimals ?? 6);
      const accounts: PersonalAccountData[] = visible.map((row) => this.toAccountData(row, this.balanceFromMap(row, balances, funds)));
      const confidentialCount = occupying.filter((r) => r.account_type === 'CONFIDENTIAL').length;
      const publicCount = occupying.filter((r) => r.account_type === 'PUBLIC').length;
      return {
        accounts,
        limits: {
          maxConfidential: MAX_CONFIDENTIAL,
          maxPublic: this.maxPublic(),
          confidentialCount,
          publicCount,
          canCreateConfidential: confidentialCount < MAX_CONFIDENTIAL,
          canCreatePublic: publicCount < this.maxPublic(),
        },
      };
    });
  }

  async unifiedOverview(uid: string, first = 25, cursor: string | null = null): Promise<PersonalUnifiedOverviewData> {
    const limit = Math.max(1, Math.min(Math.trunc(first || 25), 100));
    let beforeAt: string | null = null;
    let beforeId: string | null = null;
    if (cursor !== null && cursor.trim() !== '') {
      try {
        const parsed = JSON.parse(Buffer.from(cursor.trim(), 'base64url').toString('utf8')) as { createdAt?: unknown; id?: unknown };
        if (typeof parsed.createdAt !== 'string' || Number.isNaN(Date.parse(parsed.createdAt)) || typeof parsed.id !== 'string' || parsed.id.length < 3 || parsed.id.length > 80) {
          throw new Error('bad cursor');
        }
        beforeAt = new Date(parsed.createdAt).toISOString();
        beforeId = parsed.id;
      } catch {
        throw appError('BAD_INPUT', 'cursor');
      }
    }
    return withUserTx(this.pool, uid, async (c) => {
      await this.ensurePrimaryAccounts(c, uid);
      const [allRowsRes, balances, unifiedRes] = await Promise.all([
        c.query<PersonalAccountRow>(
          `select * from identity.personal_accounts
            where uid = $1
            order by case when status = 'ARCHIVED' then 2 when account_type = 'CONFIDENTIAL' then 0 else 1 end, slot asc, created_at desc`,
          [uid],
        ),
        this.readBalancesBatched(c),
        c.query<{
          item_id: string;
          account_id: string;
          account_label: string;
          account_type: PersonalAccountType;
          counterparty_account_id: string | null;
          counterparty_account_label: string | null;
          counterparty_label: string | null;
          kind: string;
          direction: 'IN' | 'OUT' | 'SELF';
          status: string;
          amount: string;
          fee_amount: string;
          asset: string;
          decimals: number;
          network: string;
          tx_hash: string | null;
          transfer_id: string | null;
          error_message: string | null;
          created_at: Date;
          completed_at: Date | null;
        }>(
          'select * from ledger.personal_unified_activity($1, $2::timestamptz, $3)',
          [limit + 1, beforeAt, beforeId],
        ),
      ]);
      const occupying = allRowsRes.rows.filter((r) => r.status !== 'ARCHIVED');
      const funds = await this.networkFunds(c, occupying.find((row) => this.holdsNetworkBalances(row))?.asset_decimals ?? 6);
      const accounts = occupying.map((row) => this.toAccountData(row, this.balanceFromMap(row, balances, funds)));
      const confidentialCount = occupying.filter((r) => r.account_type === 'CONFIDENTIAL').length;
      const publicCount = occupying.filter((r) => r.account_type === 'PUBLIC').length;
      const hasMore = unifiedRes.rows.length > limit;
      const slice = hasMore ? unifiedRes.rows.slice(0, limit) : unifiedRes.rows;
      const transactions: PersonalUnifiedTransactionData[] = slice.map((r) => ({
        id: r.item_id,
        accountId: r.account_id,
        accountLabel: r.account_label,
        accountType: r.account_type,
        counterpartyAccountId: r.counterparty_account_id,
        counterpartyAccountLabel: r.counterparty_account_label,
        counterpartyLabel: r.counterparty_label,
        kind: r.kind,
        direction: r.direction,
        status: r.status,
        amount: r.amount,
        feeAmount: r.fee_amount,
        asset: r.asset,
        decimals: Number(r.decimals),
        network: r.network,
        txHash: r.tx_hash,
        explorerUrl: r.tx_hash ? this.txExplorerUrl(r.tx_hash, r.network) : null,
        transferId: r.transfer_id,
        errorMessage: r.error_message,
        createdAt: new Date(r.created_at).toISOString(),
        completedAt: r.completed_at ? new Date(r.completed_at).toISOString() : null,
      }));
      const last = transactions[transactions.length - 1];
      const nextCursor = hasMore && last ? Buffer.from(JSON.stringify({ createdAt: last.createdAt, id: last.id }), 'utf8').toString('base64url') : null;
      return {
        accounts,
        limits: {
          maxConfidential: MAX_CONFIDENTIAL,
          maxPublic: this.maxPublic(),
          confidentialCount,
          publicCount,
          canCreateConfidential: confidentialCount < MAX_CONFIDENTIAL,
          canCreatePublic: publicCount < this.maxPublic(),
        },
        transactions,
        hasMore,
        nextCursor,
      };
    });
  }

  async createAccount(uid: string, input: { accountType: PersonalAccountType; label?: string | null }, requestId?: string): Promise<PersonalAccountData> {
    if (input.accountType !== 'CONFIDENTIAL' && input.accountType !== 'PUBLIC') {
      throw appError('BAD_INPUT', 'accountType');
    }
    const cleanLabel = input.label && input.label.trim().length > 0 ? normalizeAccountLabel(input.label) : null;
    return withUserTx(this.pool, uid, async (c) => {
      await this.lockUserAccounts(c, uid);
      await this.ensurePrimaryAccounts(c, uid);
      const existing = (
        await c.query<PersonalAccountRow>(
          "select * from identity.personal_accounts where uid = $1 and account_type = $2 and status <> 'ARCHIVED' order by slot asc",
          [uid, input.accountType],
        )
      ).rows;

      const maxAllowed = input.accountType === 'CONFIDENTIAL' ? MAX_CONFIDENTIAL : this.maxPublic();
      if (existing.length >= maxAllowed) {
        throw appError('CONFLICT', 'accountType');
      }

      const takenSlots = new Set(existing.map((r) => r.slot));
      const slot = takenSlots.has(1) ? 2 : 1;
      const id = randomUUID();
      const label = cleanLabel ?? defaultLabel(input.accountType, slot);

      let row: PersonalAccountRow;
      if (input.accountType === 'CONFIDENTIAL') {
        const stellarAddr = this.config.STELLAR_SETTLEMENT_CUSTODY_ADDRESS ?? this.config.PRIVATE_BALANCE_VIEW_ACCOUNT ?? null;
        row = (
          await c.query<PersonalAccountRow>(
            `insert into identity.personal_accounts(id, uid, account_type, slot, label, status, network, network_name, asset, asset_decimals, wallet_address, ledger_ref)
             values ($1, $2, 'CONFIDENTIAL', 1, $3, 'CREATING', $4, $5, 'USDC', 7, $6, null)
             returning *`,
            [id, uid, label, this.stellarNetworkKey(), this.stellarNetworkName(), stellarAddr],
          )
        ).rows[0]!;
        await this.recordLifecycleEvent(c, { accountId: row.id, uid, eventType: 'CREATED', toStatus: 'CREATING', toLabel: label });
        row = (
          await c.query<PersonalAccountRow>(
            "update identity.personal_accounts set status = 'ACTIVE', updated_at = now() where id = $1 returning *",
            [row.id],
          )
        ).rows[0]!;
        await this.recordLifecycleEvent(c, { accountId: row.id, uid, eventType: 'ACTIVATED', fromStatus: 'CREATING', toStatus: 'ACTIVE', toLabel: label });
      } else {
        const chainRow =
          slot === 1
            ? (await c.query<{ account_id: string; status: string }>('select account_id, status from chain.accounts where uid = $1', [uid])).rows[0]
            : undefined;
        const usedChainRef =
          chainRow &&
          (await c.query<{ c: string }>('select count(*)::text as c from identity.personal_accounts where ledger_ref = $1', [chainRow.account_id])).rows[0]?.c !== '0';
        const suffix = this.config.ACCOUNT_SUFFIX.startsWith('.') ? this.config.ACCOUNT_SUFFIX : `.${this.config.ACCOUNT_SUFFIX}`;
        const reuseChain = Boolean(chainRow && !usedChainRef);
        const walletAddress = reuseChain ? chainRow!.account_id : `p${slot}-${id.replace(/-/g, '').slice(0, 10)}${suffix}`;
        const ledgerRef = reuseChain ? chainRow!.account_id : `pa:${id}`;
        const finalStatus: PersonalAccountStatus = reuseChain ? mapChainStatus(chainRow!.status) : 'ACTIVE';

        row = (
          await c.query<PersonalAccountRow>(
            `insert into identity.personal_accounts(id, uid, account_type, slot, label, status, network, network_name, asset, asset_decimals, wallet_address, ledger_ref)
             values ($1, $2, 'PUBLIC', $3, $4, 'CREATING', $5, $6, 'USDC', 6, $7, $8)
             returning *`,
            [id, uid, slot, label, this.stellarNetworkKey(), this.stellarNetworkName(), walletAddress, ledgerRef],
          )
        ).rows[0]!;
        await this.recordLifecycleEvent(c, { accountId: row.id, uid, eventType: 'CREATED', toStatus: 'CREATING', toLabel: label });
        await c.query("select ledger.ensure_account('REAL', 'WALLET', $1, 'USDC')", [ledgerRef]);
        if (finalStatus !== 'CREATING') {
          row = (
            await c.query<PersonalAccountRow>(
              'update identity.personal_accounts set status = $2, updated_at = now() where id = $1 returning *',
              [row.id, finalStatus],
            )
          ).rows[0]!;
          await this.recordLifecycleEvent(c, { accountId: row.id, uid, eventType: 'ACTIVATED', fromStatus: 'CREATING', toStatus: finalStatus, toLabel: label });
        }
      }

      await this.audit.record(
        { actor: uid, action: 'personal_account.create', target: row.id, outcome: 'ALLOWED', requestId: requestId ?? 'internal', details: { type: row.account_type, slot: String(row.slot) } },
        c,
      );
      await enqueueEmail(
        c,
        emailJob('PERSONAL_ACCOUNT_CREATED', { uid }, `personal:account:${row.id}:created`, {
          label: row.label.slice(0, 80),
          accountType: row.account_type,
          networkName: row.network_name.slice(0, 80),
          at: new Date(row.created_at).toISOString(),
        }),
      );
      const balance = await this.readBalance(c, row);
      return this.toAccountData(row, balance);
    });
  }

  async renameAccount(uid: string, accountId: string, rawLabel: string, requestId?: string): Promise<PersonalAccountData> {
    if (!UUID_RE.test(accountId)) throw appError('BAD_INPUT', 'accountId');
    const nextLabel = normalizeAccountLabel(rawLabel);
    return withUserTx(this.pool, uid, async (c) => {
      await this.lockUserAccounts(c, uid);
      const row = (await c.query<PersonalAccountRow>('select * from identity.personal_accounts where id = $1 and uid = $2 for update', [accountId, uid])).rows[0];
      if (!row) throw appError('NOT_FOUND', 'accountId');
      if (row.status === 'ARCHIVED' || row.status === 'DELETION_PENDING' || row.status === 'SUSPENDED') {
        throw appError('CONFLICT', 'accountId');
      }
      if (row.label === nextLabel) {
        const balance = await this.readBalance(c, row);
        return this.toAccountData(row, balance);
      }
      const updated = (
        await c.query<PersonalAccountRow>(
          'update identity.personal_accounts set label = $2, updated_at = now() where id = $1 returning *',
          [accountId, nextLabel],
        )
      ).rows[0]!;
      await this.recordLifecycleEvent(c, {
        accountId: row.id,
        uid,
        eventType: 'RENAMED',
        fromStatus: row.status,
        toStatus: updated.status,
        fromLabel: row.label,
        toLabel: nextLabel,
      });
      await this.audit.record(
        { actor: uid, action: 'personal_account.rename', target: row.id, outcome: 'ALLOWED', requestId: requestId ?? 'internal', details: { from: row.label, to: nextLabel } },
        c,
      );
      const balance = await this.readBalance(c, updated);
      return this.toAccountData(updated, balance);
    });
  }

  async deactivateAccount(uid: string, accountId: string, activeAccountId?: string | null, requestId?: string): Promise<PersonalAccountData> {
    if (!UUID_RE.test(accountId)) throw appError('BAD_INPUT', 'accountId');
    if (activeAccountId && activeAccountId === accountId) {
      throw appError('CONFLICT', 'activeAccountId');
    }
    return withUserTx(this.pool, uid, async (c) => {
      await this.lockUserAccounts(c, uid);
      const all = (await c.query<PersonalAccountRow>('select * from identity.personal_accounts where uid = $1 for update', [uid])).rows;
      const row = all.find((a) => a.id === accountId);
      if (!row) throw appError('NOT_FOUND', 'accountId');
      if (row.status === 'SUSPENDED') throw appError('FORBIDDEN', 'accountId');
      if (row.status !== 'ACTIVE') throw appError('CONFLICT', 'accountId');
      const otherActive = all.filter((a) => a.id !== accountId && a.status === 'ACTIVE');
      if (otherActive.length < 1) {
        throw appError('FORBIDDEN', 'accountId');
      }
      const updated = (
        await c.query<PersonalAccountRow>(
          `update identity.personal_accounts
              set status = 'INACTIVE', deactivated_at = now(), status_reason = 'Deactivated by user', updated_at = now()
            where id = $1
            returning *`,
          [accountId],
        )
      ).rows[0]!;
      await this.recordLifecycleEvent(c, {
        accountId: row.id,
        uid,
        eventType: 'DEACTIVATED',
        fromStatus: row.status,
        toStatus: 'INACTIVE',
        reason: 'Deactivated by user',
      });
      await this.audit.record(
        { actor: uid, action: 'personal_account.deactivate', target: row.id, outcome: 'ALLOWED', requestId: requestId ?? 'internal' },
        c,
      );
      await enqueueEmail(
        c,
        emailJob('PERSONAL_ACCOUNT_STATUS_CHANGED', { uid }, `personal:account:${row.id}:deactivated:${Date.now()}`, {
          label: updated.label.slice(0, 80),
          action: 'DEACTIVATED',
          at: new Date(updated.updated_at).toISOString(),
        }),
      );
      const balance = await this.readBalance(c, updated);
      return this.toAccountData(updated, balance);
    });
  }

  async reactivateAccount(uid: string, accountId: string, requestId?: string): Promise<PersonalAccountData> {
    if (!UUID_RE.test(accountId)) throw appError('BAD_INPUT', 'accountId');
    return withUserTx(this.pool, uid, async (c) => {
      await this.lockUserAccounts(c, uid);
      const row = (await c.query<PersonalAccountRow>('select * from identity.personal_accounts where id = $1 and uid = $2 for update', [accountId, uid])).rows[0];
      if (!row) throw appError('NOT_FOUND', 'accountId');
      if (row.status === 'SUSPENDED') {
        throw appError('FORBIDDEN', 'accountId');
      }
      if (row.status !== 'INACTIVE') {
        throw appError('CONFLICT', 'accountId');
      }
      if (row.account_type === 'PUBLIC' && (!row.ledger_ref || !row.wallet_address)) {
        throw appError('SERVICE_PAUSED', 'accountId');
      }
      const updated = (
        await c.query<PersonalAccountRow>(
          `update identity.personal_accounts
              set status = 'ACTIVE', deactivated_at = null, status_reason = null, updated_at = now()
            where id = $1
            returning *`,
          [accountId],
        )
      ).rows[0]!;
      await this.recordLifecycleEvent(c, {
        accountId: row.id,
        uid,
        eventType: 'REACTIVATED',
        fromStatus: 'INACTIVE',
        toStatus: 'ACTIVE',
        reason: 'Reactivated by user',
      });
      await this.audit.record(
        { actor: uid, action: 'personal_account.reactivate', target: row.id, outcome: 'ALLOWED', requestId: requestId ?? 'internal' },
        c,
      );
      await enqueueEmail(
        c,
        emailJob('PERSONAL_ACCOUNT_STATUS_CHANGED', { uid }, `personal:account:${row.id}:reactivated:${Date.now()}`, {
          label: updated.label.slice(0, 80),
          action: 'REACTIVATED',
          at: new Date(updated.updated_at).toISOString(),
        }),
      );
      const balance = await this.readBalance(c, updated);
      return this.toAccountData(updated, balance);
    });
  }

  private async evaluateDeletionEligibility(
    c: PoolClient,
    uid: string,
    all: PersonalAccountRow[],
    row: PersonalAccountRow,
    activeAccountId?: string | null,
  ): Promise<PersonalAccountDeletionCheckData> {
    const blockers: PersonalAccountDeletionBlocker[] = [];
    const otherActiveCount = all.filter((a) => a.id !== row.id && a.status === 'ACTIVE').length;

    if (row.status === 'ARCHIVED') {
      blockers.push({ code: 'ALREADY_ARCHIVED', message: 'This account is already archived.' });
    }
    if (row.status === 'SUSPENDED') {
      blockers.push({ code: 'ACCOUNT_SUSPENDED', message: 'Suspended accounts cannot be deleted while restricted by policy.' });
    }
    if (activeAccountId && activeAccountId === row.id) {
      blockers.push({ code: 'ACTIVE_ACCOUNT_CONTEXT', message: 'Switch to another active account before deleting this account.' });
    }
    if (otherActiveCount < 1) {
      blockers.push({ code: 'LAST_ACCESSIBLE_ACCOUNT', message: 'You must keep at least one other active personal account.' });
    }

    const bal = await this.readBalance(c, row);
    const available = bal?.available ?? '0';
    const held = bal?.held ?? '0';
    const posted = bal?.posted ?? '0';
    if (row.account_type === 'PUBLIC') {
      if (BigInt(posted) > 0n || BigInt(available) > 0n) {
        blockers.push({ code: 'NON_ZERO_BALANCE', message: 'Transfer out the remaining spendable balance before deleting this account.' });
      }
      if (BigInt(held) > 0n) {
        blockers.push({ code: 'ACTIVE_HOLDS', message: 'Wait for active balance holds to clear before deleting this account.' });
      }
    }

    const pendingTransferCount = Number(
      (
        await c.query<{ c: string }>(
          `select count(*)::text as c from ops.personal_account_transfers
            where uid = $1 and (source_account_id = $2 or destination_account_id = $2) and status = any($3)`,
          [uid, row.id, UNRESOLVED_TRANSFER_STATUSES],
        )
      ).rows[0]?.c ?? '0',
    );
    if (pendingTransferCount > 0) {
      blockers.push({ code: 'PENDING_TRANSFERS', message: `${pendingTransferCount} pending or recovery transfer(s) must resolve before deletion.` });
    }

    let pendingDepositCount = 0;
    let pendingWithdrawalCount = 0;
    let pendingOpCount = 0;
    if (row.wallet_address) {
      pendingDepositCount = Number(
        (
          await c.query<{ c: string }>(
            `select count(*)::text as c from ops.deposits
              where uid = $1 and business_id is null and (account_id = $2 or destination_address = $2) and not (status = any($3))`,
            [uid, row.wallet_address, TERMINAL_DEPOSIT_STATUSES],
          )
        ).rows[0]?.c ?? '0',
      );
      if (pendingDepositCount > 0) {
        blockers.push({ code: 'PENDING_DEPOSITS', message: `${pendingDepositCount} pending deposit(s) must settle or refund before deletion.` });
      }
      pendingWithdrawalCount = Number(
        (
          await c.query<{ c: string }>(
            `select ((select count(*) from ops.withdrawals where uid = $1 and account_id = $2 and not (status = any($3)))
                   + (select count(*) from ops.personal_withdrawals where uid = $1 and source_account_id = $4 and state in ('QUEUED', 'SIGNED', 'SUBMITTED', 'REVIEW')))::text as c`,
            [uid, row.wallet_address, TERMINAL_WITHDRAWAL_STATUSES, row.id],
          )
        ).rows[0]?.c ?? '0',
      );
      if (pendingWithdrawalCount > 0) {
        blockers.push({ code: 'PENDING_WITHDRAWALS', message: `${pendingWithdrawalCount} pending withdrawal(s) must finish before deletion.` });
      }
      pendingOpCount = Number(
        (
          await c.query<{ c: string }>(
            `select count(*)::text as c from ops.prepared_ops
              where uid = $1 and account_id = $2 and status = any($3)`,
            [uid, row.wallet_address, PENDING_OP_STATUSES],
          )
        ).rows[0]?.c ?? '0',
      );
      if (pendingOpCount > 0) {
        blockers.push({ code: 'PENDING_OPERATIONS', message: `${pendingOpCount} pending on-chain operation(s) must finalize before deletion.` });
      }
    }

    return {
      accountId: row.id,
      eligible: blockers.length === 0,
      accountStatus: row.status,
      blockers,
      balanceAvailable: available,
      balanceHeld: held,
      pendingTransferCount,
      pendingDepositCount,
      pendingWithdrawalCount,
      pendingOpCount,
      otherActiveCount,
    };
  }

  async checkDeletionEligibility(uid: string, accountId: string, activeAccountId?: string | null): Promise<PersonalAccountDeletionCheckData> {
    if (!UUID_RE.test(accountId)) throw appError('BAD_INPUT', 'accountId');
    return withUserTx(this.pool, uid, async (c) => {
      const all = (await c.query<PersonalAccountRow>('select * from identity.personal_accounts where uid = $1', [uid])).rows;
      const row = all.find((a) => a.id === accountId);
      if (!row) throw appError('NOT_FOUND', 'accountId');
      return this.evaluateDeletionEligibility(c, uid, all, row, activeAccountId);
    });
  }

  async requestAccountDeletion(
    uid: string,
    input: { accountId: string; confirmationText: string; activeAccountId?: string | null; finalizeImmediately?: boolean },
    requestId?: string,
  ): Promise<PersonalAccountData> {
    if (!UUID_RE.test(input.accountId)) throw appError('BAD_INPUT', 'accountId');
    const confirm = input.confirmationText?.trim() ?? '';
    return withUserTx(this.pool, uid, async (c) => {
      await this.lockUserAccounts(c, uid);
      const all = (await c.query<PersonalAccountRow>('select * from identity.personal_accounts where uid = $1 for update', [uid])).rows;
      const row = all.find((a) => a.id === input.accountId);
      if (!row) throw appError('NOT_FOUND', 'accountId');
      if (confirm !== 'DELETE' && confirm !== row.label) {
        throw appError('BAD_INPUT', 'confirmationText');
      }
      const check = await this.evaluateDeletionEligibility(c, uid, all, row, input.activeAccountId);
      if (!check.eligible) {
        throw appError('CONFLICT', check.blockers[0]?.code ?? 'accountId');
      }

      let current = (
        await c.query<PersonalAccountRow>(
          `update identity.personal_accounts
              set status = 'DELETION_PENDING', deletion_requested_at = now(), status_reason = 'Deletion requested by user', updated_at = now()
            where id = $1
            returning *`,
          [row.id],
        )
      ).rows[0]!;
      await this.recordLifecycleEvent(c, {
        accountId: row.id,
        uid,
        eventType: 'DELETION_REQUESTED',
        fromStatus: row.status,
        toStatus: 'DELETION_PENDING',
        reason: 'Deletion requested by user',
      });

      if (input.finalizeImmediately !== false) {
        current = (
          await c.query<PersonalAccountRow>(
            `update identity.personal_accounts
                set status = 'ARCHIVED', archived_at = now(), status_reason = 'Archived after eligibility verification', updated_at = now()
              where id = $1
              returning *`,
            [row.id],
          )
        ).rows[0]!;
        await this.recordLifecycleEvent(c, {
          accountId: row.id,
          uid,
          eventType: 'ARCHIVED',
          fromStatus: 'DELETION_PENDING',
          toStatus: 'ARCHIVED',
          reason: 'Archived after eligibility verification; slot released, ledger preserved',
        });
      }

      await this.audit.record(
        {
          actor: uid,
          action: current.status === 'ARCHIVED' ? 'personal_account.archive' : 'personal_account.deletion_pending',
          target: row.id,
          outcome: 'ALLOWED',
          requestId: requestId ?? 'internal',
          details: { from: row.status, to: current.status },
        },
        c,
      );
      await enqueueEmail(
        c,
        emailJob(
          'PERSONAL_ACCOUNT_STATUS_CHANGED',
          { uid },
          `personal:account:${row.id}:${current.status === 'ARCHIVED' ? 'archived' : 'deletion_requested'}:${Date.now()}`,
          {
            label: current.label.slice(0, 80),
            action: current.status === 'ARCHIVED' ? 'ARCHIVED' : 'DELETION_REQUESTED',
            at: new Date(current.updated_at).toISOString(),
          },
        ),
      );
      const balance = await this.readBalance(c, current);
      return this.toAccountData(current, balance);
    });
  }

  async completeAccountDeletion(uid: string, accountId: string, requestId?: string): Promise<PersonalAccountData> {
    if (!UUID_RE.test(accountId)) throw appError('BAD_INPUT', 'accountId');
    return withUserTx(this.pool, uid, async (c) => {
      await this.lockUserAccounts(c, uid);
      const all = (await c.query<PersonalAccountRow>('select * from identity.personal_accounts where uid = $1 for update', [uid])).rows;
      const row = all.find((a) => a.id === accountId);
      if (!row) throw appError('NOT_FOUND', 'accountId');
      if (row.status === 'ARCHIVED') {
        const balance = await this.readBalance(c, row);
        return this.toAccountData(row, balance);
      }
      if (row.status !== 'DELETION_PENDING') throw appError('CONFLICT', 'accountId');
      const check = await this.evaluateDeletionEligibility(c, uid, all, row, null);
      if (!check.eligible) {
        throw appError('CONFLICT', check.blockers[0]?.code ?? 'accountId');
      }
      const archived = (
        await c.query<PersonalAccountRow>(
          `update identity.personal_accounts
              set status = 'ARCHIVED', archived_at = now(), status_reason = 'Archived after eligibility verification', updated_at = now()
            where id = $1
            returning *`,
          [row.id],
        )
      ).rows[0]!;
      await this.recordLifecycleEvent(c, {
        accountId: row.id,
        uid,
        eventType: 'ARCHIVED',
        fromStatus: 'DELETION_PENDING',
        toStatus: 'ARCHIVED',
        reason: 'Finalized account archival',
      });
      await this.audit.record(
        { actor: uid, action: 'personal_account.archive', target: row.id, outcome: 'ALLOWED', requestId: requestId ?? 'internal' },
        c,
      );
      await enqueueEmail(
        c,
        emailJob('PERSONAL_ACCOUNT_STATUS_CHANGED', { uid }, `personal:account:${row.id}:archived`, {
          label: archived.label.slice(0, 80),
          action: 'ARCHIVED',
          at: new Date(archived.updated_at).toISOString(),
        }),
      );
      const balance = await this.readBalance(c, archived);
      return this.toAccountData(archived, balance);
    });
  }

  async cancelAccountDeletion(uid: string, accountId: string, requestId?: string): Promise<PersonalAccountData> {
    if (!UUID_RE.test(accountId)) throw appError('BAD_INPUT', 'accountId');
    return withUserTx(this.pool, uid, async (c) => {
      await this.lockUserAccounts(c, uid);
      const row = (await c.query<PersonalAccountRow>('select * from identity.personal_accounts where id = $1 and uid = $2 for update', [accountId, uid])).rows[0];
      if (!row) throw appError('NOT_FOUND', 'accountId');
      if (row.status !== 'DELETION_PENDING') throw appError('CONFLICT', 'accountId');
      const updated = (
        await c.query<PersonalAccountRow>(
          `update identity.personal_accounts
              set status = 'INACTIVE', deletion_requested_at = null, deactivated_at = coalesce(deactivated_at, now()),
                  status_reason = 'Deletion cancelled by user', updated_at = now()
            where id = $1
            returning *`,
          [row.id],
        )
      ).rows[0]!;
      await this.recordLifecycleEvent(c, {
        accountId: row.id,
        uid,
        eventType: 'DELETION_CANCELLED',
        fromStatus: 'DELETION_PENDING',
        toStatus: 'INACTIVE',
        reason: 'Deletion cancelled by user',
      });
      await this.audit.record(
        { actor: uid, action: 'personal_account.deletion_cancel', target: row.id, outcome: 'ALLOWED', requestId: requestId ?? 'internal' },
        c,
      );
      await enqueueEmail(
        c,
        emailJob('PERSONAL_ACCOUNT_STATUS_CHANGED', { uid }, `personal:account:${row.id}:deletion_cancelled:${Date.now()}`, {
          label: updated.label.slice(0, 80),
          action: 'DELETION_CANCELLED',
          at: new Date(updated.updated_at).toISOString(),
        }),
      );
      const balance = await this.readBalance(c, updated);
      return this.toAccountData(updated, balance);
    });
  }

  async accountEvents(uid: string, accountId: string): Promise<PersonalAccountEventData[]> {
    if (!UUID_RE.test(accountId)) throw appError('BAD_INPUT', 'accountId');
    return withUserTx(this.pool, uid, async (c) => {
      const own = (await c.query<{ id: string }>('select id from identity.personal_accounts where id = $1 and uid = $2', [accountId, uid])).rows[0];
      if (!own) throw appError('NOT_FOUND', 'accountId');
      const rows = (
        await c.query<PersonalAccountEventRow>(
          `select id::text, account_id, event_type, from_status, to_status, from_label, to_label, reason, created_at
             from identity.personal_account_events
            where account_id = $1 and uid = $2
            order by id desc limit 50`,
          [accountId, uid],
        )
      ).rows;
      return rows.map((e) => ({
        id: e.id,
        accountId: e.account_id,
        eventType: e.event_type,
        fromStatus: e.from_status,
        toStatus: e.to_status,
        fromLabel: e.from_label,
        toLabel: e.to_label,
        reason: e.reason,
        createdAt: new Date(e.created_at).toISOString(),
      }));
    });
  }

  async accountDetails(
    uid: string,
    accountId: string,
    limit = 20,
    before: string | null = null,
  ): Promise<{
    account: PersonalAccountData;
    transactions: PersonalAccountTransactionData[];
    transfers: PersonalAccountTransferData[];
  }> {
    if (!UUID_RE.test(accountId)) throw appError('BAD_INPUT', 'accountId');
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw appError('BAD_INPUT', 'first');
    if (before !== null && !/^[1-9]\d{0,17}$/.test(before)) throw appError('BAD_INPUT', 'before');

    return withUserTx(this.pool, uid, async (c) => {
      await this.ensurePrimaryAccounts(c, uid);
      const allAccounts = (
        await c.query<PersonalAccountRow>('select * from identity.personal_accounts where uid = $1', [uid])
      ).rows;
      const labels = new Map(allAccounts.map((a) => [a.id, a.label]));
      const row = allAccounts.find((a) => a.id === accountId);
      if (!row) throw appError('NOT_FOUND', 'accountId');

      const balance = await this.readBalance(c, row);
      const txRows =
        row.account_type === 'PUBLIC'
          ? (
              await c.query<{
                journal_id: string;
                kind: string;
                amount: string;
                currency: string;
                created_at: Date;
                tx_hash: string | null;
                counterparty: string | null;
                transfer_id: string | null;
              }>('select journal_id::text, kind, amount, currency, created_at, tx_hash, counterparty, transfer_id from ledger.personal_account_activity($1, $2, $3)', [
                row.id,
                limit,
                before,
              ])
            ).rows
          : [];

      const transactions: PersonalAccountTransactionData[] = txRows.map((t) => ({
        id: t.journal_id,
        accountId: row.id,
        kind: t.kind,
        direction: t.amount.startsWith('-') ? 'OUT' : 'IN',
        status: 'POSTED',
        amount: t.amount.replace(/^-/, ''),
        currency: t.currency,
        decimals: row.asset_decimals,
        counterparty: t.counterparty,
        txHash: t.tx_hash,
        explorerUrl: t.tx_hash ? this.txExplorerUrl(t.tx_hash, row.network) : null,
        transferId: t.transfer_id,
        createdAt: new Date(t.created_at).toISOString(),
      }));

      const transferRows = (
        await c.query<PersonalAccountTransferRow>(
          `select id, uid, client_request_id, source_account_id, destination_account_id, asset, amount::text, source_decimals,
                  destination_amount::text, destination_decimals, fee_amount::text, source_network, destination_network,
                  direction, execution_method, status, provider_ref, source_tx_hash, destination_tx_hash, shielding_tx_hash,
                  journal_id::text, disclosure_accepted, error_code, error_message, created_at, updated_at, completed_at
             from ops.personal_account_transfers
            where uid = $1 and (source_account_id = $2 or destination_account_id = $2)
            order by created_at desc
            limit $3`,
          [uid, row.id, limit],
        )
      ).rows;

      return {
        account: this.toAccountData(row, balance),
        transactions,
        transfers: transferRows.map((tr) => this.toTransferData(tr, labels)),
      };
    });
  }

  async listTransfers(uid: string, accountId?: string | null, limit = 25): Promise<PersonalAccountTransferData[]> {
    if (accountId && !UUID_RE.test(accountId)) throw appError('BAD_INPUT', 'accountId');
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw appError('BAD_INPUT', 'first');
    const loaded = await withUserTx(this.pool, uid, async (c) => {
      const accounts = (await c.query<{ id: string; label: string }>('select id, label from identity.personal_accounts where uid = $1', [uid])).rows;
      const labels = new Map(accounts.map((a) => [a.id, a.label]));
      const rows = (
        await c.query<PersonalAccountTransferRow>(
          accountId
            ? `select id, uid, client_request_id, source_account_id, destination_account_id, asset, amount::text, source_decimals,
                      destination_amount::text, destination_decimals, fee_amount::text, source_network, destination_network,
                      direction, execution_method, status, provider_ref, source_tx_hash, destination_tx_hash, shielding_tx_hash,
                      journal_id::text, disclosure_accepted, error_code, error_message, relay_operation_id, withdraw_destination,
                      created_at, updated_at, completed_at
                 from ops.personal_account_transfers
                where uid = $1 and (source_account_id = $2 or destination_account_id = $2)
                order by created_at desc limit $3`
            : `select id, uid, client_request_id, source_account_id, destination_account_id, asset, amount::text, source_decimals,
                      destination_amount::text, destination_decimals, fee_amount::text, source_network, destination_network,
                      direction, execution_method, status, provider_ref, source_tx_hash, destination_tx_hash, shielding_tx_hash,
                      journal_id::text, disclosure_accepted, error_code, error_message, relay_operation_id, withdraw_destination,
                      created_at, updated_at, completed_at
                 from ops.personal_account_transfers
                where uid = $1
                order by created_at desc limit $2`,
          accountId ? [uid, accountId, limit] : [uid, limit],
        )
      ).rows;
      return { rows, labels };
    });
    const out: PersonalAccountTransferData[] = [];
    for (const r of loaded.rows) {
      const next = await this.reconcileWithdrawalRow(uid, r, loaded.labels);
      out.push(this.toTransferData(next, loaded.labels));
    }
    return out;
  }

  async getTransfer(uid: string, transferId: string): Promise<PersonalAccountTransferData | null> {
    if (!UUID_RE.test(transferId)) throw appError('BAD_INPUT', 'transferId');
    const loaded = await withUserTx(this.pool, uid, async (c) => {
      const accounts = (await c.query<{ id: string; label: string }>('select id, label from identity.personal_accounts where uid = $1', [uid])).rows;
      const labels = new Map(accounts.map((a) => [a.id, a.label]));
      const row = (
        await c.query<PersonalAccountTransferRow>(
          `select id, uid, client_request_id, source_account_id, destination_account_id, asset, amount::text, source_decimals,
                  destination_amount::text, destination_decimals, fee_amount::text, source_network, destination_network,
                  direction, execution_method, status, provider_ref, source_tx_hash, destination_tx_hash, shielding_tx_hash,
                  journal_id::text, disclosure_accepted, error_code, error_message, relay_operation_id, withdraw_destination,
                  created_at, updated_at, completed_at
             from ops.personal_account_transfers
            where uid = $1 and id = $2`,
          [uid, transferId],
        )
      ).rows[0];
      return { row: row ?? null, labels };
    });
    if (!loaded.row) return null;
    const next = await this.reconcileWithdrawalRow(uid, loaded.row, loaded.labels);
    return this.toTransferData(next, loaded.labels);
  }

  private async loadTransferPair(
    c: PoolClient,
    uid: string,
    sourceAccountId: string,
    destinationAccountId: string,
  ): Promise<{ source: PersonalAccountRow; destination: PersonalAccountRow; labels: Map<string, string> }> {
    if (!UUID_RE.test(sourceAccountId)) throw appError('BAD_INPUT', 'sourceAccountId');
    if (!UUID_RE.test(destinationAccountId)) throw appError('BAD_INPUT', 'destinationAccountId');
    if (sourceAccountId === destinationAccountId) throw appError('BAD_INPUT', 'destinationAccountId');
    await this.ensurePrimaryAccounts(c, uid);
    const rows = (
      await c.query<PersonalAccountRow>(
        'select * from identity.personal_accounts where uid = $1 and id in ($2, $3)',
        [uid, sourceAccountId, destinationAccountId],
      )
    ).rows;
    const source = rows.find((r) => r.id === sourceAccountId);
    const destination = rows.find((r) => r.id === destinationAccountId);
    if (!source) throw appError('NOT_FOUND', 'sourceAccountId');
    if (!destination) throw appError('NOT_FOUND', 'destinationAccountId');
    if (source.status !== 'ACTIVE') throw appError('FORBIDDEN', 'sourceAccountId');
    if (destination.status !== 'ACTIVE') throw appError('FORBIDDEN', 'destinationAccountId');
    return { source, destination, labels: new Map(rows.map((r) => [r.id, r.label])) };
  }

  async quoteTransfer(
    uid: string,
    input: { sourceAccountId: string; destinationAccountId: string; amount: string },
  ): Promise<PersonalTransferQuoteData> {
    const base = await withUserTx(this.pool, uid, async (c) => {
      const { source, destination } = await this.loadTransferPair(c, uid, input.sourceAccountId, input.destinationAccountId);
      const units = parseAmountUnits(input.amount, source.asset_decimals, MAX_TRANSFER_UNITS * 10n ** BigInt(source.asset_decimals));
      const balance = await this.readBalance(c, source);
      return { source, destination, units, balance };
    });

    const { source, destination, units, balance } = base;
    const direction = directionOf(source, destination);
    const executionMethod = executionMethodOf(direction);
    const mismatch = this.transferRouteProblem(source, destination);
    const scale = 10n ** BigInt(Math.max(0, destination.asset_decimals - source.asset_decimals));
    const common = {
      sourceAccountId: source.id,
      destinationAccountId: destination.id,
      direction,
      executionMethod,
      asset: source.asset,
      amount: units.toString(),
      sourceDecimals: source.asset_decimals,
      destinationDecimals: destination.asset_decimals,
      feeAmount: '0',
      sourceNetwork: source.network,
      destinationNetwork: destination.network,
    };

    if (direction === 'PUBLIC_TO_PUBLIC') {
      const available = balance?.available ?? '0';
      return {
        ...common,
        supported: !mismatch,
        unavailableReason: mismatch,
        estimatedDestinationAmount: mismatch ? null : units.toString(),
        availableBalance: available,
        sufficientBalance: BigInt(available) >= units,
        requiresDisclosure: false,
        disclosureText: null,
        withdrawDestination: null,
      };
    }

    if (direction === 'PUBLIC_TO_CONFIDENTIAL') {
      const available = balance?.available ?? '0';
      const enabled = this.config.PRIVATE_MOVES_ENABLED;
      const supported = enabled && !mismatch;
      return {
        ...common,
        supported,
        unavailableReason: mismatch ?? (enabled ? null : 'Moving to private is paused right now.'),
        estimatedDestinationAmount: supported ? (units * scale).toString() : null,
        availableBalance: available,
        sufficientBalance: BigInt(available) >= units,
        requiresDisclosure: false,
        disclosureText: null,
        withdrawDestination: null,
      };
    }

    const downScale = 10n ** BigInt(Math.max(0, source.asset_decimals - destination.asset_decimals));
    const precisionOk = source.asset_decimals >= destination.asset_decimals && units >= downScale && units % downScale === 0n;
    const custody = this.confidentialToPublicCustody();
    const enabled = Boolean(custody) || Boolean(this.executors?.executeConfidentialToPublic);
    const supported = enabled && !mismatch && precisionOk;
    const unavailableReason =
      mismatch ??
      (!this.config.PRIVATE_MOVES_ENABLED && !this.executors?.executeConfidentialToPublic
        ? 'Moving out of a private account is paused right now.'
        : !enabled
          ? 'Moving out of a private account is not available yet.'
          : !precisionOk
            ? 'Use up to 6 decimal places to move to a public account.'
            : null);
    return {
      ...common,
      supported,
      unavailableReason,
      estimatedDestinationAmount: supported ? (units / downScale).toString() : null,
      availableBalance: null,
      sufficientBalance: true,
      requiresDisclosure: true,
      disclosureText: 'The amount becomes visible when it reaches your public account.',
      withdrawDestination: supported ? custody : null,
    };
  }

  private transferRouteProblem(source: PersonalAccountRow, destination: PersonalAccountRow): string | null {
    if (this.settlementMismatch(source) || this.settlementMismatch(destination)) return 'Account network details are out of date.';
    if (source.network !== destination.network || source.asset !== destination.asset) return 'These accounts use different networks or assets.';
    return null;
  }

  async initiateTransfer(
    uid: string,
    input: {
      sourceAccountId: string;
      destinationAccountId: string;
      amount: string;
      disclosureAccepted?: boolean;
      clientRequestId?: string | null;
      withdrawInvocation?: InvocationRequest | null;
    },
    requestId?: string,
    caller?: VerifiedCaller,
  ): Promise<PersonalAccountTransferData> {
    const clientRequestId = input.clientRequestId?.trim() || null;
    if (clientRequestId !== null && !UUID_RE.test(clientRequestId)) {
      throw appError('BAD_INPUT', 'clientRequestId');
    }

    if (clientRequestId !== null) {
      const prior = await withUserTx(this.pool, uid, async (c) => {
        const existing = (
          await c.query<PersonalAccountTransferRow>(
            `select id, uid, client_request_id, source_account_id, destination_account_id, asset, amount::text, source_decimals,
                    destination_amount::text, destination_decimals, fee_amount::text, source_network, destination_network,
                    direction, execution_method, status, provider_ref, source_tx_hash, destination_tx_hash, shielding_tx_hash,
                    journal_id::text, disclosure_accepted, error_code, error_message, relay_operation_id, withdraw_destination,
                    created_at, updated_at, completed_at
               from ops.personal_account_transfers
              where uid = $1 and client_request_id = $2`,
            [uid, clientRequestId],
          )
        ).rows[0];
        if (!existing) return null;
        const accounts = (await c.query<{ id: string; label: string }>('select id, label from identity.personal_accounts where uid = $1', [uid])).rows;
        return { row: existing, labels: new Map(accounts.map((a) => [a.id, a.label])) };
      });
      if (prior) {
        if (
          prior.row.execution_method === 'CONFIDENTIAL_WITHDRAWAL' &&
          prior.row.relay_operation_id &&
          prior.row.withdraw_destination &&
          (prior.row.status === 'PENDING' || prior.row.status === 'PROCESSING') &&
          this.balances?.service &&
          input.withdrawInvocation
        ) {
          const personal = this.balances.service.personal;
          if (!(await personal.hasRelayJob(prior.row.relay_operation_id))) {
            const verified: VerifiedCaller = caller ?? { uid, email: null, emailVerified: true, authTime: Math.floor(Date.now() / 1000) };
            try {
              await personal.submitWithdrawal(verified, prior.row.id, prior.row.withdraw_destination, BigInt(prior.row.amount), input.withdrawInvocation);
            } catch (error) {
              this.translatePrivateError(error);
            }
          }
        }
        const reconciled = await this.reconcileWithdrawalRow(uid, prior.row, prior.labels, requestId);
        return this.toTransferData(reconciled, prior.labels);
      }
    }

    const prep = await withUserTx(this.pool, uid, async (c) => {
      const { source, destination, labels } = await this.loadTransferPair(c, uid, input.sourceAccountId, input.destinationAccountId);
      const units = parseAmountUnits(input.amount, source.asset_decimals, MAX_TRANSFER_UNITS * 10n ** BigInt(source.asset_decimals));
      return { source, destination, labels, units };
    });

    const { source, destination, labels, units } = prep;
    const direction = directionOf(source, destination);
    if (this.transferRouteProblem(source, destination)) {
      throw appError('BAD_INPUT', this.settlementMismatch(source) ? 'sourceAccountId' : 'destinationAccountId');
    }

    if (direction === 'PUBLIC_TO_PUBLIC') {
      const transferId = randomUUID();
      try {
        return await withUserTx(this.pool, uid, async (c) => {
          if (clientRequestId !== null) {
            const dup = (
              await c.query<PersonalAccountTransferRow>(
                `select id, uid, client_request_id, source_account_id, destination_account_id, asset, amount::text, source_decimals,
                        destination_amount::text, destination_decimals, fee_amount::text, source_network, destination_network,
                        direction, execution_method, status, provider_ref, source_tx_hash, destination_tx_hash, shielding_tx_hash,
                        journal_id::text, disclosure_accepted, error_code, error_message, created_at, updated_at, completed_at
                   from ops.personal_account_transfers
                  where uid = $1 and client_request_id = $2`,
                [uid, clientRequestId],
              )
            ).rows[0];
            if (dup) return this.toTransferData(dup, labels);
          }

          await c.query(
            `insert into ops.personal_account_transfers(
               id, uid, client_request_id, source_account_id, destination_account_id, asset, amount, source_decimals,
               destination_amount, destination_decimals, fee_amount, source_network, destination_network, direction,
               execution_method, status, disclosure_accepted
             ) values ($1, $2, $3, $4, $5, $6, $7, $8, $7, $9, 0, $10, $11, 'PUBLIC_TO_PUBLIC', 'INTERNAL_LEDGER', 'PROCESSING', false)`,
            [
              transferId,
              uid,
              clientRequestId,
              source.id,
              destination.id,
              source.asset,
              units.toString(),
              source.asset_decimals,
              destination.asset_decimals,
              source.network,
              destination.network,
            ],
          );

          const journalRes = await c.query<{ journal_id: string }>(
            'select ledger.transfer_personal_public($1, $2, $3, $4, $5)::text as journal_id',
            [transferId, source.id, destination.id, units.toString(), JSON.stringify({ request_id: requestId ?? null })],
          );
          const journalId = journalRes.rows[0]!.journal_id;

          const done = (
            await c.query<PersonalAccountTransferRow>(
              `update ops.personal_account_transfers
                  set status = 'COMPLETED',
                      journal_id = $2::bigint,
                      provider_ref = 'journal:' || $2::text,
                      completed_at = now(),
                      updated_at = now()
                where id = $1
                returning id, uid, client_request_id, source_account_id, destination_account_id, asset, amount::text, source_decimals,
                          destination_amount::text, destination_decimals, fee_amount::text, source_network, destination_network,
                          direction, execution_method, status, provider_ref, source_tx_hash, destination_tx_hash, shielding_tx_hash,
                          journal_id::text, disclosure_accepted, error_code, error_message, created_at, updated_at, completed_at`,
              [transferId, journalId],
            )
          ).rows[0]!;

          await this.audit.record(
            {
              actor: uid,
              action: 'personal_transfer.public_to_public',
              target: transferId,
              outcome: 'ALLOWED',
              requestId: requestId ?? 'internal',
              details: { source: source.id, destination: destination.id, journal: journalId },
            },
            c,
          );
          await enqueueEmail(
            c,
            emailJob('PERSONAL_TRANSFER_COMPLETED', { uid }, `personal:transfer:${transferId}:completed`, {
              transferId,
              sourceLabel: source.label.slice(0, 80),
              destinationLabel: destination.label.slice(0, 80),
              direction: 'PUBLIC_TO_PUBLIC',
              units: done.amount,
              decimals: done.source_decimals,
              asset: done.asset,
              at: new Date(done.completed_at ?? Date.now()).toISOString(),
            }),
          );
          return this.toTransferData(done, labels);
        });
      } catch (err) {
        const pgErr = err as { code?: string; message?: string };
        if (pgErr.code === '23505' && clientRequestId !== null) {
          const existing = await this.listTransfers(uid, source.id, 10);
          const match = existing.find((t) => t.sourceAccountId === source.id && t.destinationAccountId === destination.id);
          if (match) return match;
        }
        if (pgErr.message?.includes('insufficient_funds')) {
          throw appError('INSUFFICIENT_FUNDS', 'amount');
        }
        throw err;
      }
    }

    if (direction === 'PUBLIC_TO_CONFIDENTIAL') {
      if (!this.config.PRIVATE_MOVES_ENABLED) {
        throw appError('SERVICE_PAUSED', 'destinationAccountId');
      }
      if (destination.asset_decimals < source.asset_decimals || destination.asset !== source.asset) {
        throw appError('BAD_INPUT', 'destinationAccountId');
      }
      const transferId = randomUUID();
      try {
        return await withUserTx(this.pool, uid, async (c) => {
          const row = (
            await c.query<PersonalAccountTransferRow>(
              `insert into ops.personal_account_transfers(
                 id, uid, client_request_id, source_account_id, destination_account_id, asset, amount, source_decimals,
                 destination_decimals, fee_amount, source_network, destination_network, direction, execution_method,
                 status, disclosure_accepted
               ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 0, $10, $11, 'PUBLIC_TO_CONFIDENTIAL', 'CUSTODY_SHIELD_BATCH', 'PENDING', false)
               returning id, uid, client_request_id, source_account_id, destination_account_id, asset, amount::text, source_decimals,
                        destination_amount::text, destination_decimals, fee_amount::text, source_network, destination_network,
                        direction, execution_method, status, provider_ref, source_tx_hash, destination_tx_hash, shielding_tx_hash,
                        journal_id::text, disclosure_accepted, error_code, error_message, created_at, updated_at, completed_at`,
              [
                transferId,
                uid,
                clientRequestId,
                source.id,
                destination.id,
                source.asset,
                units.toString(),
                source.asset_decimals,
                destination.asset_decimals,
                source.network,
                destination.network,
              ],
            )
          ).rows[0]!;
          await c.query('select ledger.hold_personal_private_move($1, $2, $3)', [transferId, source.id, units.toString()]);
          return this.toTransferData(row, labels);
        });
      } catch (err) {
        const pgErr = err as { code?: string; message?: string };
        if (pgErr.code === '23505' && clientRequestId !== null) {
          const prior = await withUserTx(this.pool, uid, async (c) =>
            (
              await c.query<PersonalAccountTransferRow>(
                `select id, uid, client_request_id, source_account_id, destination_account_id, asset, amount::text, source_decimals,
                        destination_amount::text, destination_decimals, fee_amount::text, source_network, destination_network,
                        direction, execution_method, status, provider_ref, source_tx_hash, destination_tx_hash, shielding_tx_hash,
                        journal_id::text, disclosure_accepted, error_code, error_message, created_at, updated_at, completed_at
                   from ops.personal_account_transfers where uid = $1 and client_request_id = $2`,
                [uid, clientRequestId],
              )
            ).rows[0],
          );
          if (prior) return this.toTransferData(prior, labels);
        }
        if (pgErr.message?.includes('insufficient_funds')) {
          throw appError('INSUFFICIENT_FUNDS', 'amount');
        }
        throw err;
      }
    }

    if (!input.disclosureAccepted) {
      throw appError('BAD_INPUT', 'disclosureAccepted');
    }

    const withdrawExecutor = this.executors?.executeConfidentialToPublic;
    if (withdrawExecutor) {
      const transferId = randomUUID();
      await withUserTx(this.pool, uid, async (c) => {
        await c.query(
          `insert into ops.personal_account_transfers(
             id, uid, client_request_id, source_account_id, destination_account_id, asset, amount, source_decimals,
             destination_decimals, fee_amount, source_network, destination_network, direction, execution_method,
             status, disclosure_accepted
           ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 0, $10, $11, 'CONFIDENTIAL_TO_PUBLIC', 'CONFIDENTIAL_WITHDRAWAL', 'PROCESSING', true)`,
          [
            transferId,
            uid,
            clientRequestId,
            source.id,
            destination.id,
            source.asset,
            units.toString(),
            source.asset_decimals,
            destination.asset_decimals,
            source.network,
            destination.network,
          ],
        );
      });
      const outcome = await withdrawExecutor({ transferId, uid, source, destination, amountUnits: units });
      return withUserTx(this.pool, uid, async (c) => {
        const updated = (
          await c.query<PersonalAccountTransferRow>(
            outcome.ok
              ? `update ops.personal_account_transfers
                    set status = 'COMPLETED', destination_amount = $2, fee_amount = $3, source_tx_hash = $4, destination_tx_hash = $5, completed_at = now(), updated_at = now()
                  where id = $1
                  returning id, uid, client_request_id, source_account_id, destination_account_id, asset, amount::text, source_decimals,
                            destination_amount::text, destination_decimals, fee_amount::text, source_network, destination_network,
                            direction, execution_method, status, provider_ref, source_tx_hash, destination_tx_hash, shielding_tx_hash,
                            journal_id::text, disclosure_accepted, error_code, error_message, created_at, updated_at, completed_at`
              : `update ops.personal_account_transfers
                    set status = 'FAILED', error_code = $2, error_message = $3, updated_at = now()
                  where id = $1
                  returning id, uid, client_request_id, source_account_id, destination_account_id, asset, amount::text, source_decimals,
                            destination_amount::text, destination_decimals, fee_amount::text, source_network, destination_network,
                            direction, execution_method, status, provider_ref, source_tx_hash, destination_tx_hash, shielding_tx_hash,
                            journal_id::text, disclosure_accepted, error_code, error_message, created_at, updated_at, completed_at`,
            outcome.ok
              ? [transferId, outcome.destinationAmount, outcome.feeAmount, outcome.sourceTxHash, outcome.destinationTxHash]
              : [transferId, outcome.errorCode, outcome.errorMessage.slice(0, 240)],
          )
        ).rows[0]!;
        if (outcome.ok) {
          await enqueueEmail(
            c,
            emailJob('PERSONAL_TRANSFER_COMPLETED', { uid }, `personal:transfer:${transferId}:completed`, {
              transferId,
              sourceLabel: source.label.slice(0, 80),
              destinationLabel: destination.label.slice(0, 80),
              direction: 'CONFIDENTIAL_TO_PUBLIC',
              units: null,
              decimals: updated.source_decimals,
              asset: updated.asset,
              at: new Date(updated.completed_at ?? Date.now()).toISOString(),
            }),
          );
        } else {
          await enqueueEmail(
            c,
            emailJob('PERSONAL_TRANSFER_FAILED', { uid }, `personal:transfer:${transferId}:failed`, {
              transferId,
              sourceLabel: source.label.slice(0, 80),
              destinationLabel: destination.label.slice(0, 80),
              recoveryRequired: false,
              at: new Date(updated.updated_at).toISOString(),
            }),
          );
        }
        return this.toTransferData(updated, labels);
      });
    }

    const custody = this.confidentialToPublicCustody();
    const service = this.balances?.service;
    if (!custody || !service) {
      throw appError('SERVICE_PAUSED', 'sourceAccountId');
    }
    const downScale = 10n ** BigInt(Math.max(0, source.asset_decimals - destination.asset_decimals));
    if (source.asset_decimals < destination.asset_decimals || units < downScale || units % downScale !== 0n) {
      throw appError('BAD_INPUT', 'amount');
    }
    if (!input.withdrawInvocation) {
      throw appError('BAD_INPUT', 'withdrawInvocation');
    }

    const verifiedCaller: VerifiedCaller = caller ?? { uid, email: null, emailVerified: true, authTime: Math.floor(Date.now() / 1000) };
    const personal = service.personal;
    try {
      await personal.validateWithdrawal(verifiedCaller, custody, units, input.withdrawInvocation);
    } catch (error) {
      this.translatePrivateError(error);
    }

    const transferId = randomUUID();
    const opId = personal.withdrawalOperationId(uid, transferId);
    let inserted: PersonalAccountTransferRow;
    try {
      inserted = await withUserTx(this.pool, uid, async (c) => {
        const row = (
          await c.query<PersonalAccountTransferRow>(
            `insert into ops.personal_account_transfers(
               id, uid, client_request_id, source_account_id, destination_account_id, asset, amount, source_decimals,
               destination_decimals, fee_amount, source_network, destination_network, direction, execution_method,
               status, disclosure_accepted, relay_operation_id, withdraw_destination
             ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 0, $10, $11, 'CONFIDENTIAL_TO_PUBLIC', 'CONFIDENTIAL_WITHDRAWAL', 'PROCESSING', true, $12, $13)
             returning id, uid, client_request_id, source_account_id, destination_account_id, asset, amount::text, source_decimals,
                       destination_amount::text, destination_decimals, fee_amount::text, source_network, destination_network,
                       direction, execution_method, status, provider_ref, source_tx_hash, destination_tx_hash, shielding_tx_hash,
                       journal_id::text, disclosure_accepted, error_code, error_message, relay_operation_id, withdraw_destination,
                       created_at, updated_at, completed_at`,
            [
              transferId,
              uid,
              clientRequestId,
              source.id,
              destination.id,
              source.asset,
              units.toString(),
              source.asset_decimals,
              destination.asset_decimals,
              source.network,
              destination.network,
              opId,
              custody,
            ],
          )
        ).rows[0]!;
        return row;
      });
    } catch (err) {
      const pgErr = err as { code?: string };
      if (pgErr.code === '23505' && clientRequestId !== null) {
        const prior = await withUserTx(this.pool, uid, async (c) =>
          (
            await c.query<PersonalAccountTransferRow>(
              `select id, uid, client_request_id, source_account_id, destination_account_id, asset, amount::text, source_decimals,
                      destination_amount::text, destination_decimals, fee_amount::text, source_network, destination_network,
                      direction, execution_method, status, provider_ref, source_tx_hash, destination_tx_hash, shielding_tx_hash,
                      journal_id::text, disclosure_accepted, error_code, error_message, relay_operation_id, withdraw_destination,
                      created_at, updated_at, completed_at
                 from ops.personal_account_transfers where uid = $1 and client_request_id = $2`,
              [uid, clientRequestId],
            )
          ).rows[0],
        );
        if (prior) {
          const reconciled = await this.reconcileWithdrawalRow(uid, prior, labels, requestId);
          return this.toTransferData(reconciled, labels);
        }
      }
      throw err;
    }

    try {
      const job = await personal.submitWithdrawal(verifiedCaller, transferId, custody, units, input.withdrawInvocation);
      if (job.state === 'confirmed' || job.state === 'failed') {
        const reconciled = await this.reconcileWithdrawalRow(uid, inserted, labels, requestId);
        return this.toTransferData(reconciled, labels);
      }
      return this.toTransferData(inserted, labels);
    } catch (error) {
      if (!(await personal.hasRelayJob(opId))) {
        await personal.failWithdrawal(transferId, 'relay_rejected', 'The transfer could not be submitted. Your confidential balance was not changed.').catch(() => undefined);
      }
      this.translatePrivateError(error);
    }
  }

  async retryTransfer(uid: string, transferId: string): Promise<PersonalAccountTransferData> {
    if (!UUID_RE.test(transferId)) throw appError('BAD_INPUT', 'transferId');
    const state = await withUserTx(this.pool, uid, async (c) => {
      const row = (
        await c.query<PersonalAccountTransferRow>(
          `select id, uid, client_request_id, source_account_id, destination_account_id, asset, amount::text, source_decimals,
                  destination_amount::text, destination_decimals, fee_amount::text, source_network, destination_network,
                  direction, execution_method, status, provider_ref, source_tx_hash, destination_tx_hash, shielding_tx_hash,
                  journal_id::text, disclosure_accepted, error_code, error_message, relay_operation_id, withdraw_destination,
                  created_at, updated_at, completed_at
             from ops.personal_account_transfers
            where uid = $1 and id = $2 for update`,
          [uid, transferId],
        )
      ).rows[0];
      if (!row) throw appError('NOT_FOUND', 'transferId');
      const accounts = (await c.query<PersonalAccountRow>('select * from identity.personal_accounts where uid = $1', [uid])).rows;
      const labels = new Map(accounts.map((a) => [a.id, a.label]));
      if (row.status === 'COMPLETED') {
        return { done: this.toTransferData(row, labels), row, accounts, labels };
      }
      if (row.execution_method === 'CONFIDENTIAL_WITHDRAWAL' && row.relay_operation_id && (row.status === 'PENDING' || row.status === 'PROCESSING' || row.status === 'RECOVERY_REQUIRED')) {
        return { done: null, row, accounts, labels };
      }
      if (row.status !== 'RECOVERY_REQUIRED') {
        throw appError('CONFLICT', 'transferId');
      }
      return { done: null, row, accounts, labels };
    });
    if (state.done) return state.done;
    if (state.row.execution_method === 'CONFIDENTIAL_WITHDRAWAL' && state.row.relay_operation_id && this.balances?.service) {
      const reconciled = await this.reconcileWithdrawalRow(uid, state.row, state.labels);
      return this.toTransferData(reconciled, state.labels);
    }

    throw appError('SERVICE_PAUSED', 'transferId');
  }
}
