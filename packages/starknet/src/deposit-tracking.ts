import type { Pool, PoolClient } from 'pg';
import { hexEquals, normalizeHex, unpackU256 } from './assets';
import type { RpcStarknetClient } from './rpc';
import { EVENT_KEYS } from './selectors';
import type { StarknetAccountRecord, StarknetDeploymentConfig, StarknetTxReceipt } from './types';
import type { StarknetStore } from './store';

export type DepositMode = 'PUBLIC_ONLY' | 'DIRECT_GATEWAY';
export type DepositDestination = 'PUBLIC' | 'SAVINGS';

export interface SettledDeposit {
  depositId: string;
  accountId: string;
  ownerUid: string;
  businessId: string | null;
  mode: DepositMode;
  amountUnits: string;
  txHash: string;
  destination: DepositDestination | null;
  status: 'COMPLETED' | 'FAILED';
  failureCode: string | null;
}

export interface DetectedDeposit {
  depositId: string;
  ownerUid: string;
  businessId: string | null;
}

export const DEPOSIT_DROPPED = 'TRANSACTION_DROPPED';

export function depositScanner(chainId: string): string {
  return `starknet_account:${normalizeHex(chainId)}`;
}

const SCAN_OVERLAP_BLOCKS = 5;
const SCAN_MAX_BLOCKS = 240;
const SCAN_ADDRESSES = 100;
const SAVINGS_APPROVAL_MINUTES = 10;
const DROPPED_AFTER_MS = 600_000;

export interface TrackedDeposit {
  id: string;
  inserted: boolean;
  account_id: string;
  business_id: string | null;
  tx_hash: string;
  sender: string;
  mode: DepositMode;
  destination: DepositDestination | null;
  return_state?: 'QUEUED' | 'RETURNED' | null;
  return_tx_hash?: string | null;
  return_wallet?: string | null;
  amount_units: string;
  status: string;
  submitted_at: Date | null;
  detected_at: Date;
  accepted_at: Date | null;
  processing_at: Date | null;
  completed_at: Date | null;
  balance_synced_at: Date | null;
  finality_status: string | null;
  execution_status: string | null;
  block_number: string | null;
  block_hash: string | null;
  event_indices: number[] | null;
  failure_code: string | null;
  attempts: number;
}

interface DepositMatch {
  sender: string;
  amount: bigint;
  indices: number[];
}

const transfer = EVENT_KEYS.Transfer;
const gatewayDeposit = EVENT_KEYS.PublicToConfidential;

function recipientKeys(account: StarknetAccountRecord): Array<{ x: string; y: string }> {
  return account.tongoPubX && account.tongoPubY
    ? [{ x: account.tongoPubX, y: account.tongoPubY }, ...account.retiredTongoKeys]
    : account.retiredTongoKeys;
}

export function depositMatches(
  receipt: StarknetTxReceipt,
  account: StarknetAccountRecord,
  config: StarknetDeploymentConfig,
  mode: DepositMode,
): DepositMatch[] {
  const matches = new Map<string, DepositMatch>();
  const events = receipt.events;
  const keys = mode === 'DIRECT_GATEWAY' ? recipientKeys(account) : [];
  const transfersTo = (index: number, sender: string, destination: string, amount: bigint) => {
    const event = events[index]!;
    return hexEquals(event.fromAddress, config.asset.address) && event.keys.length === 3 &&
      hexEquals(event.keys[0]!, transfer) && hexEquals(event.keys[1]!, sender) &&
      hexEquals(event.keys[2]!, destination) && event.data.length === 2 && unpackU256(event.data, 0) === amount;
  };
  const add = (sender: string, amount: bigint, index: number) => {
    if (normalizeHex(sender) === '0x0' || amount <= 0n || amount >= 10n ** 39n) return;
    const prior = matches.get(sender);
    matches.set(sender, { sender, amount: (prior?.amount ?? 0n) + amount, indices: [...(prior?.indices ?? []), index] });
  };
  let previousGatewayDeposit = -1;
  for (const [index, event] of events.entries()) {
    if (mode === 'PUBLIC_ONLY') {
      if (!hexEquals(event.fromAddress, config.asset.address) || event.keys.length !== 3 || event.data.length !== 2) continue;
      const sender = event.keys[1]!;
      if ([account.smartAccountAddress, config.gatewayAddress, config.vaultAddress, config.ledgerAddress]
        .some((excluded) => hexEquals(sender, excluded))) continue;
      const amount = unpackU256(event.data, 0);
      if (transfersTo(index, sender, account.smartAccountAddress, amount)) add(sender, amount, index);
      continue;
    }
    if (!hexEquals(event.fromAddress, config.gatewayAddress) || !hexEquals(event.keys[0] ?? '0x0', gatewayDeposit)) continue;
    const start = previousGatewayDeposit + 1;
    previousGatewayDeposit = index;
    if (keys.length === 0 || event.keys.length !== 2 || event.data.length !== 4) continue;
    const sender = event.keys[1]!;
    const [accountClass, , , units] = event.data.map(BigInt);
    const amount = unpackU256(event.data, 1);
    if (accountClass !== (account.accountClass === 'PERSONAL' ? 1n : 2n) || amount !== units! * config.asset.tongoRate) continue;
    const segment = events.slice(start, index);
    const funds = segment.filter((candidate) =>
      hexEquals(candidate.fromAddress, config.ledgerAddress) && hexEquals(candidate.keys[0] ?? '0x0', EVENT_KEYS.OutsideFundEvent));
    if (funds.length !== 1) continue;
    const fund = funds[0]!;
    if (fund.keys.length !== 4 || fund.data.length !== 1 || BigInt(fund.data[0]!) !== units ||
      !keys.some(({ x, y }) => hexEquals(fund.keys[1]!, x) && hexEquals(fund.keys[2]!, y)) ||
      !hexEquals(fund.keys[3]!, config.gatewayAddress)) continue;
    if (!segment.some((_, offset) => transfersTo(start + offset, sender, config.gatewayAddress, amount))) continue;
    const gatewayToVault = segment.some((_, offset) => transfersTo(start + offset, config.gatewayAddress, config.vaultAddress, amount));
    const ledgerToVault = segment.some((_, offset) => transfersTo(start + offset, config.ledgerAddress, config.vaultAddress, amount));
    const gatewayToLedger = segment.some((_, offset) => transfersTo(start + offset, config.gatewayAddress, config.ledgerAddress, amount));
    if (!gatewayToVault && !(gatewayToLedger && ledgerToVault)) continue;
    add(sender, amount, index);
  }
  return [...matches.values()].filter((match) => match.amount < 10n ** 39n);
}

export class StarknetDepositTracking {
  constructor(
    private readonly pool: Pool,
    private readonly store: StarknetStore,
    private readonly chain: Pick<RpcStarknetClient, 'getChainId' | 'getBlockNumber' | 'getEvents' | 'getTransactionReceipt' | 'callContractAt'>,
    private readonly config: StarknetDeploymentConfig,
    private readonly scanFromBlock?: number,
    private readonly now: () => Date = () => new Date(),
    private readonly onSettled?: (settled: SettledDeposit) => Promise<void>,
    private readonly onDetected?: (detected: DetectedDeposit) => Promise<void>,
  ) {}

  async record(accountId: string, txHash: string, sender: string, mode: DepositMode, amount: bigint, submitted: boolean,
    db: Pool | PoolClient = this.pool, businessId: string | null = null, destination: DepositDestination | null = null) {
    const result = await db.query<TrackedDeposit>(
      `insert into starknet.deposit_tracking (account_id, tx_hash, sender, mode, amount_units, submitted_at, business_id, destination)
       values ($1, $2, $3, $4, $5, case when $6 then $7::timestamptz end, $8, $9)
       on conflict (account_id, tx_hash, sender, mode, amount_units)
       do update set submitted_at = coalesce(deposit_tracking.submitted_at, excluded.submitted_at),
         destination = case when deposit_tracking.by_address and $6 then coalesce(excluded.destination, 'PUBLIC')
           else coalesce(deposit_tracking.destination, excluded.destination) end,
         by_address = deposit_tracking.by_address and not $6,
         status = case when not $6 and deposit_tracking.failure_code = $10 then 'PENDING' else deposit_tracking.status end,
         failure_code = case when not $6 and deposit_tracking.failure_code = $10 then null else deposit_tracking.failure_code end
       returning *, (xmax = 0) as inserted`,
      [accountId, normalizeHex(txHash), normalizeHex(sender), mode, amount.toString(), submitted, this.now(), businessId, destination, DEPOSIT_DROPPED],
    );
    return result.rows[0]!;
  }

  async list(accountId: string, limit: number, db: Pool | PoolClient = this.pool) {
    const result = await db.query<TrackedDeposit>(
      `select d.*, r.state as return_state, r.tx_hash as return_tx_hash, u.wallet_address as return_wallet from starknet.deposit_tracking d
       left join starknet.savings_returns r on r.deposit_id = d.id and r.state in ('QUEUED', 'RETURNED')
       left join starknet.unfinished_savings_adds($1) u on u.deposit_id = d.id
       where d.account_id = $1 and not (d.mode = 'PUBLIC_ONLY' and starknet.deposit_is_own_savings(d.account_id, d.tx_hash))
       order by d.detected_at desc, d.id desc limit $2`,
      [accountId, limit],
    );
    return result.rows;
  }

  async runPending() {
    await this.verifyNetwork();
    const due = await this.pool.query<TrackedDeposit>(
      `with due as (
         select id from starknet.deposit_tracking
         where (status not in ('COMPLETED', 'FAILED') or finality_status = 'ACCEPTED_ON_L2') and next_check_at <= $1::timestamptz
         order by next_check_at, id limit 24 for update skip locked
       )
       update starknet.deposit_tracking d
       set attempts = attempts + 1,
           next_check_at = $1::timestamptz + make_interval(secs => least(60, 2 * power(2, least(5, attempts / 3))))
       from due where d.id = due.id returning d.*`, [this.now()],
    );
    await this.batch(due.rows, async (row) => {
      const account = await this.store.getAccountById(row.account_id);
      if (account) await this.process(row, account, await this.chain.getTransactionReceipt(row.tx_hash));
    });
  }

  async scanIncoming(): Promise<number> {
    const scanner = depositScanner(this.config.chainId);
    try {
      await this.verifyNetwork();
      const [latest, accounts, saved] = await Promise.all([
        this.chain.getBlockNumber(),
        this.store.listActiveAccounts(),
        this.pool.query<{ cursor: string | null }>('select ops.scan_cursor($1) as cursor', [scanner]),
      ]);
      const cursor = Number(saved.rows[0]?.cursor ?? latest);
      const fromBlock = Math.max(0, Math.max(Math.min(cursor, latest) - SCAN_OVERLAP_BLOCKS, latest - SCAN_MAX_BLOCKS));
      let detected = 0;
      for (let index = 0; index < accounts.length; index += SCAN_ADDRESSES) {
        detected += await this.scanAccounts(accounts.slice(index, index + SCAN_ADDRESSES), fromBlock);
      }
      await this.pool.query('select ops.touch_scan_cursor($1, $2, null)', [scanner, String(latest)]);
      return detected;
    } catch (error) {
      await this.pool.query("select ops.touch_scan_cursor($1, null, 'scan_failed')", [scanner]).catch(() => undefined);
      throw error;
    }
  }

  private async scanAccounts(accounts: StarknetAccountRecord[], fromBlock: number): Promise<number> {
    const owners = new Map(accounts.map((account) => [normalizeHex(account.smartAccountAddress), account]));
    const events = await this.chain.getEvents({
      fromBlock, toBlock: 'pre_confirmed', address: this.config.asset.address, keys: [[transfer], [], [...owners.keys()]],
    });
    const found = new Map<string, { account: StarknetAccountRecord; txHash: string; sender: string; amount: bigint }>();
    for (const event of events) {
      const account = event.keys.length === 3 && event.data.length === 2 && hexEquals(event.fromAddress, this.config.asset.address)
        ? owners.get(normalizeHex(event.keys[2]!)) : undefined;
      if (!account) continue;
      const sender = normalizeHex(event.keys[1]!);
      if (sender === '0x0' || this.internalSender(account, sender)) continue;
      const key = `${account.id}:${normalizeHex(event.transactionHash)}:${sender}`;
      const amount = (found.get(key)?.amount ?? 0n) + unpackU256(event.data, 0);
      found.set(key, { account, txHash: event.transactionHash, sender, amount });
    }
    let detected = 0;
    for (const { account, txHash, sender, amount } of found.values()) {
      if (amount <= 0n || amount >= 10n ** 39n || await this.fromOwnSavings(account.id, txHash)) continue;
      const row = await this.record(account.id, txHash, sender, 'PUBLIC_ONLY', amount, false, this.pool, null,
        await this.approvedDestination(account.id, sender, amount));
      if (!row.inserted) continue;
      detected += 1;
      await this.announceDetected(row, account);
    }
    return detected;
  }

  private internalSender(account: StarknetAccountRecord, sender: string): boolean {
    return [account.smartAccountAddress, this.config.gatewayAddress, this.config.vaultAddress, this.config.ledgerAddress]
      .some((excluded) => hexEquals(sender, excluded));
  }

  private async announceDetected(row: TrackedDeposit, account: StarknetAccountRecord): Promise<void> {
    await this.onDetected?.({ depositId: row.id, ownerUid: account.ownerUid, businessId: row.business_id ?? account.businessId });
  }

  async recoverMissed() {
    await this.verifyNetwork();
    const [latest, accounts] = await Promise.all([this.chain.getBlockNumber(), this.store.listActiveAccounts()]);
    const results = await Promise.allSettled([
      this.batch(accounts, (account) => this.recoverMode(account, latest, 'PUBLIC_ONLY')),
      this.batch(accounts, (account) => this.recoverMode(account, latest, 'DIRECT_GATEWAY')),
      this.batch(accounts, async (account) => {
        const balance = await this.readPublicBalance(account, latest);
        await this.pool.query(
          `update starknet.accounts set public_balance_units = $2, last_synced_block = $3
           where id = $1 and last_synced_block <= $3`, [account.id, balance, latest],
        );
      }),
    ]);
    if (results.some((result) => result.status === 'rejected')) throw new Error('Starknet deposit reconciliation will retry');
  }

  private async approvedDestination(accountId: string, sender: string, amount: bigint): Promise<DepositDestination | null> {
    const approved = await this.pool.query(
      `select 1 from starknet.savings_returns where account_id = $1 and wallet_address = $2 and units = $3::numeric
         and state = 'AUTHORIZED' and expires_at > $4::timestamptz and created_at > $4::timestamptz - make_interval(mins => $5)
       union all
       select 1 from starknet.savings_add_intents where account_id = $1 and wallet_address = $2 and units = $3::numeric
         and created_at > $4::timestamptz - make_interval(mins => $5) limit 1`,
      [accountId, normalizeHex(sender), amount.toString(), this.now(), SAVINGS_APPROVAL_MINUTES],
    );
    return approved.rowCount ? 'SAVINGS' : null;
  }

  private async fromOwnSavings(accountId: string, txHash: string): Promise<boolean> {
    const found = await this.pool.query('select starknet.deposit_is_own_savings($1, $2) as own', [accountId, normalizeHex(txHash)]);
    return found.rows[0]?.own === true;
  }

  private async recoverMode(account: StarknetAccountRecord, latest: number, mode: DepositMode) {
    const privateKeys = mode === 'DIRECT_GATEWAY' ? recipientKeys(account) : [];
    if (mode === 'DIRECT_GATEWAY' && privateKeys.length === 0) return;
    const cursor = await this.pool.query<{ last_block_number: string }>(
      'select last_block_number from starknet.deposit_recovery_cursors where account_id = $1 and mode = $2', [account.id, mode],
    );
    const prior = cursor.rows[0] ? Number(cursor.rows[0].last_block_number) : null;
    const start = prior === null
      ? this.scanFromBlock ?? Math.max(0, latest - 256)
      : Math.max(this.scanFromBlock ?? 0, Math.min(prior, latest) - 5);
    const end = Math.min(start + 127, latest);
    if (start > end) return;
    const events = await this.chain.getEvents({
      fromBlock: start, toBlock: end,
      address: mode === 'PUBLIC_ONLY' ? this.config.asset.address : this.config.ledgerAddress,
      keys: mode === 'PUBLIC_ONLY'
        ? [[transfer], [], [account.smartAccountAddress]]
        : [[EVENT_KEYS.OutsideFundEvent], privateKeys.map(({ x }) => x), privateKeys.map(({ y }) => y), [this.config.gatewayAddress]],
    });
    const hashes = [...new Set(events.map((event) => event.transactionHash))];
    await this.batch(hashes, async (txHash) => {
      if (mode === 'PUBLIC_ONLY' && await this.fromOwnSavings(account.id, txHash)) return;
      const receipt = await this.chain.getTransactionReceipt(txHash);
      if (!receipt || receipt.blockNumber === null || !this.accepted(receipt) || receipt.executionStatus !== 'SUCCEEDED' ||
        !hexEquals(receipt.transactionHash, txHash)) throw new Error('Deposit receipt unavailable');
      for (const match of depositMatches(receipt, account, this.config, mode)) {
        const row = await this.record(account.id, txHash, match.sender, mode, match.amount, false, this.pool, null,
          mode === 'PUBLIC_ONLY' ? await this.approvedDestination(account.id, match.sender, match.amount) : null);
        if (row.inserted) await this.announceDetected(row, account);
        await this.process(row, account, receipt);
      }
    });
    await this.pool.query(
      `insert into starknet.deposit_recovery_cursors (account_id, mode, last_block_number) values ($1, $2, $3)
       on conflict (account_id, mode) do update set last_block_number = greatest(deposit_recovery_cursors.last_block_number, excluded.last_block_number)`,
      [account.id, mode, end],
    );
  }

  private async verifyNetwork() {
    if (!hexEquals(await this.chain.getChainId(), this.config.chainId)) throw new Error('Wrong Starknet network');
  }

  private accepted(receipt: StarknetTxReceipt) {
    return receipt.finalityStatus === 'ACCEPTED_ON_L1' || receipt.finalityStatus === 'ACCEPTED_ON_L2';
  }

  private async batch<T>(items: T[], perform: (entry: T) => Promise<void>) {
    let failed = false;
    for (let index = 0; index < items.length; index += 6) {
      const outcomes = await Promise.allSettled(items.slice(index, index + 6).map(perform));
      failed ||= outcomes.some((result) => result.status === 'rejected');
    }
    if (failed) throw new Error('Starknet deposit reconciliation will retry');
  }

  private async readPublicBalance(account: StarknetAccountRecord, block: number): Promise<string> {
    const balance = await this.chain.callContractAt(configuredAsset(account, this.config), 'balance_of', [account.smartAccountAddress], block);
    if (balance.length !== 2) throw new Error('Invalid Starknet balance response');
    return unpackU256(balance, 0).toString();
  }

  private async process(row: TrackedDeposit, account: StarknetAccountRecord, receipt: StarknetTxReceipt | null) {
    const completed = row.status === 'COMPLETED';
    if ((completed || row.status === 'FAILED') && row.finality_status !== 'ACCEPTED_ON_L2') return;
    if (receipt && !hexEquals(receipt.transactionHash, row.tx_hash)) throw new Error('Invalid deposit receipt');
    const accepted = receipt !== null && this.accepted(receipt);
    if (accepted && (receipt.blockNumber === null || !receipt.executionStatus)) return;
    const match = accepted && receipt.executionStatus === 'SUCCEEDED'
      ? depositMatches(receipt, account, this.config, row.mode)
        .find((entry) => hexEquals(entry.sender, row.sender) && entry.amount.toString() === row.amount_units)
      : undefined;
    const dropped = receipt === null && row.submitted_at === null && !completed && row.block_number === null &&
      this.now().getTime() - row.detected_at.getTime() >= DROPPED_AFTER_MS;
    const error = match ? null : dropped ? DEPOSIT_DROPPED : receipt?.finalityStatus === 'REJECTED' ? 'TRANSACTION_REJECTED'
      : accepted ? receipt.executionStatus === 'REVERTED' ? 'TRANSACTION_REVERTED' : 'DEPOSIT_EVENT_MISMATCH' : null;
    const blockHash = accepted ? receipt.blockHash ?? null : null;
    const blockNumber = accepted ? receipt.blockNumber : null;
    const sameBlock = completed && match && blockHash !== null && blockHash === row.block_hash;
    let state = match ? 'COMPLETED' : error ? 'FAILED' : 'PENDING';
    let balance: string | null = null;
    let balanceBlock: number | null = null;
    if (row.mode === 'PUBLIC_ONLY' && (match || completed) && !sameBlock) {
      try {
        balanceBlock = await this.chain.getBlockNumber();
        if (blockNumber !== null && balanceBlock < blockNumber) throw new Error('Starknet balance block unavailable');
        balance = await this.readPublicBalance(account, balanceBlock);
      } catch (error) {
        if (!match || completed) throw error;
        state = 'CONFIRMED';
      }
    }
    const reconciliation = await this.pool.query<{ id: string }>(
      `with reconciled as (
         update starknet.deposit_tracking set status = $4, finality_status = $5, execution_status = $6,
           block_number = $7, block_hash = $8, event_indices = $9, failure_code = $10,
           accepted_at = case when $7::bigint is not null then coalesce(accepted_at, $15::timestamptz) end,
           processing_at = case when $9::integer[] is not null then coalesce(processing_at, $15::timestamptz) end,
           completed_at = case when $4 = 'COMPLETED' then coalesce(completed_at, $15::timestamptz) end,
           balance_synced_at = case when $4 = 'COMPLETED' then
             case when $11::numeric is not null then $15::timestamptz else balance_synced_at end end
         where id = $1 and attempts = $2 and status = $3 and (status not in ('COMPLETED','FAILED') or finality_status = 'ACCEPTED_ON_L2')
         returning id, account_id
       ), synced as (
         update starknet.accounts a set public_balance_units = $11, last_synced_block = $12
         from reconciled where a.id = reconciled.account_id and $11::numeric is not null
           and (a.last_synced_block <= $12 or ($13 and a.last_synced_block = $14))
         returning a.id
       )
       select id::text from reconciled`,
      [row.id, row.attempts, row.status, state, receipt?.finalityStatus ?? null, receipt?.executionStatus ?? null,
        blockNumber, blockHash, match?.indices ?? null, error, balance, balanceBlock, completed, account.lastSyncedBlock, this.now()],
    );
    if (!this.onSettled || completed || row.status === 'FAILED') return;
    if (reconciliation.rowCount !== 1 || (state !== 'COMPLETED' && state !== 'FAILED')) return;
    await this.onSettled({
      depositId: row.id,
      accountId: row.account_id,
      ownerUid: account.ownerUid,
      businessId: row.business_id ?? account.businessId,
      mode: row.mode,
      amountUnits: row.amount_units,
      txHash: row.tx_hash,
      destination: row.destination,
      status: state,
      failureCode: error,
    });
  }
}

function configuredAsset(account: StarknetAccountRecord, config: StarknetDeploymentConfig) {
  if (!hexEquals(account.assetContract, config.asset.address)) throw new Error('Deposit asset mismatch');
  return config.asset.address;
}
