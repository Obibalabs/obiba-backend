import type { Pool, PoolClient } from 'pg';
import { hexEquals, normalizeHex, unpackU256 } from './assets';
import type { RpcStarknetClient } from './rpc';
import { EVENT_KEYS } from './selectors';
import type { StarknetAccountRecord, StarknetDeploymentConfig, StarknetTxReceipt } from './types';
import type { StarknetStore } from './store';

export type DepositMode = 'PUBLIC_ONLY' | 'DIRECT_GATEWAY';

export interface TrackedDeposit {
  id: string;
  inserted: boolean;
  account_id: string;
  tx_hash: string;
  sender: string;
  mode: DepositMode;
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
  ) {}

  async record(accountId: string, txHash: string, sender: string, mode: DepositMode, amount: bigint, submitted: boolean, db: Pool | PoolClient = this.pool) {
    const result = await db.query<TrackedDeposit>(
      `insert into starknet.deposit_tracking (account_id, tx_hash, sender, mode, amount_units, submitted_at)
       values ($1, $2, $3, $4, $5, case when $6 then now() end)
       on conflict (account_id, tx_hash, sender, mode, amount_units)
       do update set submitted_at = coalesce(deposit_tracking.submitted_at, excluded.submitted_at)
       returning *, (xmax = 0) as inserted`,
      [accountId, normalizeHex(txHash), normalizeHex(sender), mode, amount.toString(), submitted],
    );
    return result.rows[0]!;
  }

  async list(accountId: string, limit: number, db: Pool | PoolClient = this.pool) {
    const result = await db.query<TrackedDeposit>(
      'select * from starknet.deposit_tracking where account_id = $1 order by detected_at desc, id desc limit $2',
      [accountId, limit],
    );
    return result.rows;
  }

  async runPending() {
    await this.verifyNetwork();
    const due = await this.pool.query<TrackedDeposit>(
      `with due as (
         select id from starknet.deposit_tracking
         where status not in ('COMPLETED', 'FAILED') and next_check_at <= now()
         order by next_check_at, id limit 24 for update skip locked
       )
       update starknet.deposit_tracking d
       set attempts = attempts + 1,
           next_check_at = now() + make_interval(secs => least(60, 2 * power(2, least(5, attempts / 3))))
       from due where d.id = due.id returning d.*`,
    );
    await this.batch(due.rows, async (row) => {
      const account = await this.store.getAccountById(row.account_id);
      if (account) await this.process(row, account, await this.chain.getTransactionReceipt(row.tx_hash));
    });
  }

  async recoverMissed() {
    await this.verifyNetwork();
    const [latest, accounts] = await Promise.all([this.chain.getBlockNumber(), this.store.listActiveAccounts()]);
    await this.batch(accounts, async (account) => {
      const cursor = await this.store.getCursor(account.smartAccountAddress);
      const initial = this.scanFromBlock ?? Math.max(0, latest - 256);
      const start = cursor ? Math.max(this.scanFromBlock ?? 0, cursor - 5) : initial;
      const end = Math.min(start + 127, latest);
      if (start > end) return;
      const range = { fromBlock: start, toBlock: end };
      const requests = [this.chain.getEvents({
        ...range, address: this.config.asset.address, keys: [[transfer], [], [account.smartAccountAddress]],
      })];
      const keys = recipientKeys(account);
      if (keys.length) requests.push(this.chain.getEvents({
        ...range, address: this.config.ledgerAddress,
        keys: [[EVENT_KEYS.OutsideFundEvent], keys.map(({ x }) => x), keys.map(({ y }) => y), [this.config.gatewayAddress]],
      }));
      const hashes = new Set((await Promise.all(requests)).flat().map((event) => event.transactionHash));
      for (const txHash of hashes) {
        const receipt = await this.chain.getTransactionReceipt(txHash);
        if (!receipt || !receipt.blockNumber || !this.accepted(receipt) || receipt.executionStatus !== 'SUCCEEDED' ||
          !hexEquals(receipt.transactionHash, txHash)) throw new Error('Deposit receipt unavailable');
        for (const mode of ['PUBLIC_ONLY', 'DIRECT_GATEWAY'] as const) {
          for (const match of depositMatches(receipt, account, this.config, mode)) {
            const row = await this.record(account.id, txHash, match.sender, mode, match.amount, false);
            await this.process(row, account, receipt);
          }
        }
      }
      await this.store.setCursor(account.smartAccountAddress, end, new Date());
    });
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

  private async process(row: TrackedDeposit, account: StarknetAccountRecord, receipt: StarknetTxReceipt | null) {
    if (row.status === 'COMPLETED' || row.status === 'FAILED') return;
    if (receipt && !hexEquals(receipt.transactionHash, row.tx_hash)) throw new Error('Invalid deposit receipt');
    if (!receipt || (!this.accepted(receipt) && receipt.finalityStatus !== 'REJECTED')) {
      await this.pool.query(
        `update starknet.deposit_tracking set status = 'PENDING', finality_status = $2, execution_status = $3
         where id = $1 and status in ('SUBMITTED', 'PENDING')`,
        [row.id, receipt?.finalityStatus ?? null, receipt?.executionStatus ?? null],
      );
      return;
    }
    if (this.accepted(receipt) && (receipt.blockNumber === null || !receipt.executionStatus)) return;

    const match = receipt.executionStatus === 'SUCCEEDED' && this.accepted(receipt)
      ? depositMatches(receipt, account, this.config, row.mode)
        .find((entry) => hexEquals(entry.sender, row.sender) && entry.amount.toString() === row.amount_units)
      : undefined;
    const error = receipt.finalityStatus === 'REJECTED' ? 'TRANSACTION_REJECTED'
      : receipt.executionStatus === 'REVERTED' ? 'TRANSACTION_REVERTED' : 'DEPOSIT_EVENT_MISMATCH';
    await this.pool.query(
      `update starknet.deposit_tracking set
         status = case when $5::integer[] is null then 'FAILED' else 'CONFIRMED' end,
         accepted_at = case when $4::bigint is not null then coalesce(accepted_at, now()) end,
         finality_status = $2, execution_status = $3, block_number = $4, event_indices = $5, failure_code = $6
       where id = $1 and status in ('SUBMITTED', 'PENDING')`,
      [row.id, receipt.finalityStatus, receipt.executionStatus, receipt.blockNumber, match?.indices ?? null, match ? null : error],
    );
    if (!match) return;
    await this.pool.query(
      `update starknet.deposit_tracking set status = 'PROCESSING', processing_at = coalesce(processing_at, now())
       where id = $1 and status = 'CONFIRMED'`, [row.id],
    );
    const block = receipt.blockNumber!;
    const balance = await this.chain.callContractAt(configuredAsset(account, this.config), 'balance_of', [account.smartAccountAddress], block);
    await this.pool.query(
      `with completed as (
         update starknet.deposit_tracking set status = 'COMPLETED', completed_at = now(), balance_synced_at = now()
         where id = $1 and status = 'PROCESSING' returning account_id
       )
       update starknet.accounts a set public_balance_units = $2, last_synced_block = $3
       from completed where a.id = completed.account_id and a.last_synced_block <= $3`,
      [row.id, unpackU256(balance, 0).toString(), block],
    );
  }
}

function configuredAsset(account: StarknetAccountRecord, config: StarknetDeploymentConfig) {
  if (!hexEquals(account.assetContract, config.asset.address)) throw new Error('Deposit asset mismatch');
  return config.asset.address;
}
