import type { Pool } from 'pg';
import type { Logger } from 'pino';
import { withTx } from '@obiba/db';
import { EvmRpc } from '@obiba/intents';

export const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const HASH = /^0x[0-9a-f]{64}$/;
const ADDRESS = /^0x[0-9a-f]{40}$/;
const WORD = /^0x[0-9a-f]{64}$/;
const WATCH_DAYS = 180;
const NATIVE_DAYS = 30;
const TERMINAL = new Set(['CREDITED', 'REFUNDED', 'FAILED']);
const ADDRESS_CHUNK = 50;
const FINALIZE_BATCH = 500;
const MAX_BACKOFF_MINUTES = 30;

export interface EvmLog {
  address: string;
  topics: string[];
  data: string;
  blockNumber: string;
  blockHash: string;
  transactionHash: string;
  transactionIndex: string;
  logIndex: string;
  removed?: boolean;
}

export interface EvmChain {
  chainId(): Promise<number>;
  blockNumber(tag: 'latest' | 'finalized'): Promise<bigint>;
  blockHash(n: bigint): Promise<string | null>;
  logs(filter: { fromBlock: bigint; toBlock: bigint; address?: string; topics: Array<string | string[] | null> }): Promise<EvmLog[]>;
  balance(address: string, block: bigint): Promise<bigint>;
}

export class EvmRpcError extends Error {
  constructor(readonly code: 'rate_limited' | 'unavailable' | 'bad_response') {
    super(code);
  }
}

const hexNum = (n: bigint) => `0x${n.toString(16)}`;

export class JsonRpcEvm implements EvmChain {
  private readonly rpc: EvmRpc;

  constructor(url: string, timeoutMs = 10_000) {
    this.rpc = new EvmRpc(url, timeoutMs);
  }

  private async call<T>(method: string, params: unknown[]): Promise<T> {
    let result: T;
    try {
      result = await this.rpc.call<T>(method, params);
    } catch (err) {
      const message = (err as Error).message;
      throw new EvmRpcError(message === 'evm rpc status 429' ? 'rate_limited' : message === 'evm rpc error' || err instanceof SyntaxError ? 'bad_response' : 'unavailable');
    }
    if (result === undefined) throw new EvmRpcError('bad_response');
    return result;
  }

  async chainId(): Promise<number> {
    const r = await this.call<string>('eth_chainId', []);
    if (!/^0x[0-9a-f]+$/i.test(r)) throw new EvmRpcError('bad_response');
    return Number.parseInt(r, 16);
  }

  async blockNumber(tag: 'latest' | 'finalized'): Promise<bigint> {
    const b = await this.call<{ number?: string } | null>('eth_getBlockByNumber', [tag, false]);
    if (!b?.number || !/^0x[0-9a-f]+$/i.test(b.number)) throw new EvmRpcError('bad_response');
    return BigInt(b.number);
  }

  async blockHash(n: bigint): Promise<string | null> {
    const b = await this.call<{ hash?: string } | null>('eth_getBlockByNumber', [hexNum(n), false]);
    return b?.hash ? b.hash.toLowerCase() : null;
  }

  async logs(filter: { fromBlock: bigint; toBlock: bigint; address?: string; topics: Array<string | string[] | null> }): Promise<EvmLog[]> {
    const query = { fromBlock: hexNum(filter.fromBlock), toBlock: hexNum(filter.toBlock), topics: filter.topics, ...(filter.address ? { address: filter.address } : {}) };
    const r = await this.call<EvmLog[]>('eth_getLogs', [query]);
    if (!Array.isArray(r)) throw new EvmRpcError('bad_response');
    return r;
  }

  async balance(address: string, block: bigint): Promise<bigint> {
    const r = await this.call<string>('eth_getBalance', [address, hexNum(block)]);
    if (typeof r !== 'string' || !/^0x[0-9a-f]+$/i.test(r)) throw new EvmRpcError('bad_response');
    return BigInt(r);
  }
}

export interface WatchedNetwork {
  chainId: number;
  token: string;
  rpcs: EvmChain[];
  confirmations: number;
  maxRange: number;
  lookback: number;
}

interface WatchedDeposit {
  id: string;
  uid: string;
  address: string;
  refund: string | null;
  chainId: number;
  token: string | null;
  status: string;
  recent: boolean;
}

export type RecoveryReason = 'wrong_token' | 'wrong_network' | 'after_completion' | 'native_asset';

interface Observation {
  txHash: string;
  logIndex: number;
  txIndex: number;
  blockNumber: bigint;
  blockHash: string;
  from: string;
  to: string;
  amount: bigint;
  token: string;
}

const topicFor = (address: string) => `0x${address.slice(2).padStart(64, '0')}`;

export function parseTransfer(log: EvmLog, token: string | null): Observation | null {
  if (log.removed === true) return null;
  const contract = typeof log.address === 'string' ? log.address.toLowerCase() : '';
  if (!ADDRESS.test(contract) || (token !== null && contract !== token)) return null;
  if (!Array.isArray(log.topics) || log.topics.length !== 3 || log.topics[0]?.toLowerCase() !== TRANSFER_TOPIC) return null;
  const [, fromTopic, toTopic] = log.topics.map((t) => (typeof t === 'string' ? t.toLowerCase() : ''));
  if (!WORD.test(fromTopic!) || !WORD.test(toTopic!) || !fromTopic!.startsWith('0x000000000000000000000000') || !toTopic!.startsWith('0x000000000000000000000000')) return null;
  const data = typeof log.data === 'string' ? log.data.toLowerCase() : '';
  if (!WORD.test(data)) return null;
  const txHash = String(log.transactionHash).toLowerCase();
  const blockHash = String(log.blockHash).toLowerCase();
  if (!HASH.test(txHash) || !HASH.test(blockHash)) return null;
  for (const n of [log.blockNumber, log.logIndex, log.transactionIndex]) if (typeof n !== 'string' || !/^0x[0-9a-f]+$/i.test(n)) return null;
  return {
    txHash,
    logIndex: Number.parseInt(log.logIndex, 16),
    txIndex: Number.parseInt(log.transactionIndex, 16),
    blockNumber: BigInt(log.blockNumber),
    blockHash,
    from: `0x${fromTopic!.slice(26)}`,
    to: `0x${toTopic!.slice(26)}`,
    amount: BigInt(data),
    token: contract,
  };
}

export class EvmSourceWatcher {
  constructor(
    private readonly pool: Pool,
    private readonly networks: WatchedNetwork[],
    private readonly log: Logger,
  ) {}

  async run(): Promise<void> {
    for (const net of this.networks) await this.scan(net);
  }

  async scan(net: WatchedNetwork): Promise<void> {
    const cur = (await this.pool.query<{ last_block: string; due: boolean }>('select last_block::text, coalesce(next_attempt_at <= now(), true) as due from ops.evm_watch_cursor where chain_id = $1', [net.chainId])).rows[0];
    if (cur && !cur.due) return;
    try {
      for (const rpc of net.rpcs) if ((await rpc.chainId()) !== net.chainId) throw new Error('chain_mismatch');
      const primary = net.rpcs[0]!;
      const latest = await primary.blockNumber('latest');
      const finalized = await primary.blockNumber('finalized');
      const safe = latest - BigInt(net.confirmations);
      let from = cur ? BigInt(cur.last_block) + 1n : safe - BigInt(net.lookback) > 0n ? safe - BigInt(net.lookback) : 0n;
      const deposits = await this.deposits();
      while (from <= safe) {
        const to = from + BigInt(net.maxRange) - 1n < safe ? from + BigInt(net.maxRange) - 1n : safe;
        if (deposits.size > 0) await this.scanRange(net, deposits, from, to);
        from = to + 1n;
      }
      if (deposits.size > 0 && safe > 0n) await this.probeNative(net, deposits, safe);
      await this.finalize(net, finalized);
      await this.confirmCases(net, finalized);
      const mark = safe < finalized ? safe : finalized;
      await this.pool.query(
        `insert into ops.evm_watch_cursor(chain_id, last_block, failures, next_attempt_at, last_error, updated_at) values ($1, $2, 0, null, null, now())
         on conflict (chain_id) do update set last_block = greatest(ops.evm_watch_cursor.last_block, excluded.last_block), failures = 0, next_attempt_at = null, last_error = null, updated_at = now()`,
        [net.chainId, (mark < 0n ? 0n : mark).toString()],
      );
    } catch (err) {
      const code = err instanceof EvmRpcError ? err.code : (err as Error).message === 'chain_mismatch' ? 'chain_mismatch' : 'scan_failed';
      await this.pool.query(
        `insert into ops.evm_watch_cursor(chain_id, last_block, failures, next_attempt_at, last_error) values ($1, 0, 1, now() + interval '1 minute', $2)
         on conflict (chain_id) do update set failures = ops.evm_watch_cursor.failures + 1,
           next_attempt_at = now() + make_interval(mins => least(power(2, least(ops.evm_watch_cursor.failures, 20)), $3)::int), last_error = $2, updated_at = now()`,
        [net.chainId, code, MAX_BACKOFF_MINUTES],
      );
      this.log.warn({ chain: net.chainId, code }, 'source chain scan failed');
    }
  }

  private async deposits(): Promise<Map<string, WatchedDeposit>> {
    const r = await this.pool.query<{ id: string; uid: string; deposit_address: string; refund_address: string | null; source_chain_id: string; source_token: string | null; status: string; recent: boolean }>(
      `select id, uid, deposit_address, refund_address, source_chain_id::text, source_token, status, created_at > now() - make_interval(days => $2) as recent from ops.deposits
        where source_chain_id is not null and created_at > now() - make_interval(days => $1)`,
      [WATCH_DAYS, NATIVE_DAYS],
    );
    const out = new Map<string, WatchedDeposit>();
    for (const d of r.rows) {
      const address = d.deposit_address.toLowerCase();
      if (!ADDRESS.test(address)) continue;
      const refund = d.refund_address?.toLowerCase() ?? null;
      const token = d.source_token?.toLowerCase() ?? null;
      out.set(address, {
        id: d.id, uid: d.uid, address, refund: refund && ADDRESS.test(refund) ? refund : null,
        chainId: Number(d.source_chain_id), token: token && ADDRESS.test(token) ? token : null, status: d.status, recent: d.recent,
      });
    }
    return out;
  }

  private async recoveryCase(chainId: number, o: Observation | null, d: WatchedDeposit, reason: RecoveryReason, native?: { amount: bigint; block: bigint }): Promise<void> {
    const row = o
      ? [d.id, d.uid, chainId, o.txHash, o.logIndex, o.blockNumber.toString(), o.blockHash, o.token, o.from, o.to, o.amount.toString(), reason, false]
      : [d.id, d.uid, chainId, 'balance', -1, native!.block.toString(), null, 'native', null, d.address, native!.amount.toString(), reason, true];
    await withTx(this.pool, async (c) => {
      const r = await c.query(
        `insert into ops.deposit_recovery_cases(deposit_id, uid, chain_id, tx_hash, log_index, block_number, block_hash, token, from_address, to_address, amount, reason, confirmed)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         on conflict (chain_id, tx_hash, log_index, to_address, token) do update set
           amount = greatest(ops.deposit_recovery_cases.amount, excluded.amount), block_number = excluded.block_number, updated_at = now()
           where excluded.tx_hash = 'balance' and excluded.amount > ops.deposit_recovery_cases.amount
         returning (xmax = 0) as inserted`,
        row,
      );
      if (!r.rows[0]?.inserted) return;
      await c.query(
        "insert into ops.deposit_events(deposit_id, uid, from_status, to_status, source, reference, details) values ($1, $2, $3, $3, 'source_chain', $4, $5)",
        [d.id, d.uid, d.status, o ? o.txHash : 'balance', JSON.stringify({ chain_id: chainId, recovery: reason, token: o ? o.token : 'native', amount: (o ? o.amount : native!.amount).toString() })],
      );
    });
    this.log.warn({ chain: chainId, deposit: d.id, reason }, 'deposit needs recovery');
  }

  private async probeNative(net: WatchedNetwork, deposits: Map<string, WatchedDeposit>, block: bigint): Promise<void> {
    for (const d of deposits.values()) {
      if (!d.recent || (d.chainId === net.chainId && d.token === null)) continue;
      const amount = await net.rpcs[0]!.balance(d.address, block);
      if (amount > 0n) await this.recoveryCase(net.chainId, null, d, 'native_asset', { amount, block });
    }
  }

  private async confirmCases(net: WatchedNetwork, finalized: bigint): Promise<void> {
    const rows = (
      await this.pool.query<{ id: string; block_number: string; block_hash: string }>(
        `select id::text, block_number::text, block_hash from ops.deposit_recovery_cases
          where chain_id = $1 and not confirmed and status = 'OPEN' and block_hash is not null and block_number <= $2 order by block_number limit $3`,
        [net.chainId, finalized.toString(), FINALIZE_BATCH],
      )
    ).rows;
    for (const row of rows) {
      const hashes = await Promise.all(net.rpcs.map((rpc) => rpc.blockHash(BigInt(row.block_number))));
      if (!hashes.every((h) => h !== null && h === hashes[0])) continue;
      await this.pool.query(
        hashes[0] === row.block_hash
          ? "update ops.deposit_recovery_cases set confirmed = true, updated_at = now() where id = $1 and status = 'OPEN'"
          : "update ops.deposit_recovery_cases set status = 'REORGED', updated_at = now() where id = $1 and status = 'OPEN'",
        [row.id],
      );
    }
  }

  private async scanRange(net: WatchedNetwork, deposits: Map<string, WatchedDeposit>, from: bigint, to: bigint): Promise<void> {
    const addresses = [...deposits.keys()];
    for (let i = 0; i < addresses.length; i += ADDRESS_CHUNK) {
      const topics = addresses.slice(i, i + ADDRESS_CHUNK).map(topicFor);
      const incoming = await net.rpcs[0]!.logs({ fromBlock: from, toBlock: to, topics: [TRANSFER_TOPIC, null, topics] });
      const outgoing = await net.rpcs[0]!.logs({ fromBlock: from, toBlock: to, topics: [TRANSFER_TOPIC, topics, null] });
      for (const log of incoming) {
        const o = parseTransfer(log, null);
        const d = o ? deposits.get(o.to) : undefined;
        if (!o || !d) continue;
        if (d.chainId !== net.chainId) {
          await this.recoveryCase(net.chainId, o, d, 'wrong_network');
        } else if (d.token === null || o.token !== d.token) {
          await this.recoveryCase(net.chainId, o, d, 'wrong_token');
        } else {
          await this.record(net.chainId, o.token, o, d, 'in');
          if (TERMINAL.has(d.status)) await this.recoveryCase(net.chainId, o, d, 'after_completion');
        }
      }
      for (const log of outgoing) {
        const o = parseTransfer(log, null);
        const d = o ? deposits.get(o.from) : undefined;
        if (!o || !d || d.refund === null || o.to !== d.refund || d.chainId !== net.chainId) continue;
        if (o.token === d.token) await this.record(net.chainId, o.token, o, d, 'out');
        await this.pool.query(
          `update ops.deposit_recovery_cases set status = 'PROVIDER_REFUNDED', resolved_by = $4, updated_at = now()
            where deposit_id = $1 and chain_id = $2 and token = $3 and status = 'OPEN' and amount = $5`,
          [d.id, net.chainId, o.token, o.txHash, o.amount.toString()],
        );
      }
    }
  }

  private async record(chainId: number, token: string, o: Observation, d: WatchedDeposit, direction: 'in' | 'out'): Promise<void> {
    await withTx(this.pool, async (c) => {
      const r = await c.query(
        `insert into ops.evm_source_transfers(chain_id, tx_hash, log_index, tx_index, block_number, block_hash, token, from_address, to_address, amount, direction, deposit_id)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) on conflict do nothing`,
        [chainId, o.txHash, o.logIndex, o.txIndex, o.blockNumber.toString(), o.blockHash, token, o.from, o.to, o.amount.toString(), direction, d.id],
      );
      if (!r.rowCount || direction !== 'out') return;
      await c.query(
        `insert into ops.deposit_refunds(deposit_id, uid, source_network, source_chain_id, refund_address, refund_asset, status, detected_at)
         select d.id, d.uid, d.source_network, d.source_chain_id, d.refund_address, coalesce(d.source_asset, d.origin_asset), 'TX_DETECTED', now() from ops.deposits d where d.id = $1
         on conflict (deposit_id) do update set status = 'TX_DETECTED', detected_at = coalesce(ops.deposit_refunds.detected_at, now()), updated_at = now()
           where ops.deposit_refunds.status in ('EXPECTED', 'PROVIDER_REPORTED')`,
        [d.id],
      );
    });
  }

  private async finalize(net: WatchedNetwork, finalized: bigint): Promise<void> {
    const rows = (
      await this.pool.query<{ tx_hash: string; log_index: number; block_number: string; block_hash: string; direction: 'in' | 'out'; deposit_id: string; amount: string }>(
        `select tx_hash, log_index, block_number::text, block_hash, direction, deposit_id, amount::text from ops.evm_source_transfers
          where chain_id = $1 and status = 'observed' and block_number <= $2 order by block_number limit $3`,
        [net.chainId, finalized.toString(), FINALIZE_BATCH],
      )
    ).rows;
    const canonical = new Map<string, string | null>();
    for (const n of new Set(rows.map((r) => r.block_number))) {
      const hashes = await Promise.all(net.rpcs.map((rpc) => rpc.blockHash(BigInt(n))));
      const agreed = hashes.every((h) => h !== null && h === hashes[0]) ? hashes[0]! : null;
      if (agreed === null) this.log.warn({ chain: net.chainId, block: n }, 'providers disagree on a finalized block');
      canonical.set(n, agreed);
    }
    for (const row of rows) {
      const hash = canonical.get(row.block_number);
      if (hash === null || hash === undefined) continue;
      const final = hash === row.block_hash;
      await withTx(this.pool, async (c) => {
        const moved = await c.query(
          final
            ? "update ops.evm_source_transfers set status = 'final', finalized_at = now() where chain_id = $1 and tx_hash = $2 and log_index = $3 and status = 'observed'"
            : "update ops.evm_source_transfers set status = 'reorged', reorged_at = now() where chain_id = $1 and tx_hash = $2 and log_index = $3 and status = 'observed'",
          [net.chainId, row.tx_hash, row.log_index],
        );
        if (!moved.rowCount) return;
        const d = (await c.query<{ uid: string; status: string }>('select uid, status from ops.deposits where id = $1', [row.deposit_id])).rows[0]!;
        await c.query(
          "insert into ops.deposit_events(deposit_id, uid, from_status, to_status, source, reference, details) values ($1, $2, $3, $3, 'source_chain', $4, $5)",
          [row.deposit_id, d.uid, d.status, row.tx_hash, JSON.stringify({ chain_id: net.chainId, log_index: row.log_index, direction: row.direction, amount: row.amount, outcome: final ? 'final' : 'reorged' })],
        );
        if (row.direction !== 'out') return;
        if (final) {
          await c.query(
            `update ops.deposit_refunds set
               status = case when provider_amount is not null and provider_amount <> $3::numeric then 'MANUAL' else 'COMPLETED' end,
               failure_reason = case when provider_amount is not null and provider_amount <> $3::numeric then 'amount_differs_from_provider' end,
               refund_tx_hash = $2, refund_log_index = $4, refund_amount = $3::numeric, completed_at = now(), updated_at = now()
             where deposit_id = $1 and status in ('EXPECTED', 'PROVIDER_REPORTED', 'TX_DETECTED')`,
            [row.deposit_id, row.tx_hash, row.amount, row.log_index],
          );
        } else {
          await c.query(
            "update ops.deposit_refunds set status = 'PROVIDER_REPORTED', updated_at = now() where deposit_id = $1 and status = 'TX_DETECTED' and provider_status is not null",
            [row.deposit_id],
          );
          await c.query("update ops.deposit_refunds set status = 'EXPECTED', updated_at = now() where deposit_id = $1 and status = 'TX_DETECTED'", [row.deposit_id]);
        }
      });
    }
  }
}
