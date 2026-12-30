import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { nativePostgres, type Server as Database } from '../../db/test/harness';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Address, Keypair, Networks, StrKey, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { Pool } from 'pg';
import { MemorySink, NtfySink, type Alert } from '../src/alerts';
import { DeadMan } from '../src/deadman';
import { FailureScanner, contractErrorCode, failedInvocations, invokedFunction } from '../src/failures';
import { Indexer } from '../src/indexer';
import { Monitor, type MonitorConfig } from '../src/monitor';
import { DEFAULT_OPTIONS, Relayer } from '../src/relayer';
import { RpcPool, type ChainEvent } from '../src/rpc';
import { SCHEMA } from '../src/schema';
import { FakeChain, FakeFactory, FakeRpc } from './fakes';

const fixture = JSON.parse(readFileSync(join(__dirname, 'fixtures/testnet_failed_deposits.json'), 'utf8')) as {
  token: string;
  cases: { code: number; provider: string; txHash: string; status: string; ledger: number; createdAt: string; envelopeXdr: string; diagnosticEventsXdr: string[] }[];
  page: { latestLedger: number; oldestLedger: number; transactions: { txHash: string; status: string; ledger: number; createdAt: number | string; envelopeXdr: string; diagnosticEventsXdr?: string[] }[] };
};
const TESTNET_TOKEN = fixture.token;
const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 1));
const AUDITOR = StrKey.encodeContract(Buffer.alloc(32, 2));
const TIMELOCK = StrKey.encodeContract(Buffer.alloc(32, 3));
const ASSET = StrKey.encodeContract(Buffer.alloc(32, 4));
const USER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 5)).publicKey();
const RELAYER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7)).publicKey();
const PROOF_HEX = 'ab'.repeat(64);
const symbol = (name: string) => nativeToScVal(name, { type: 'symbol' }).toXDR('base64');
const address = (id: string) => Address.fromString(id).toScVal().toXDR('base64');

let container: Database;
let db: Pool;

beforeAll(async () => {
  container = process.env.OBIBA_NATIVE_SERVICES ? await nativePostgres() : await new PostgreSqlContainer('postgres:16').start();
  db = new Pool({ connectionString: container.getConnectionUri() });
  await db.query(SCHEMA);
});

afterAll(async () => {
  await db?.end();
  await container?.stop();
});

beforeEach(async () => {
  await db.query('ALTER TABLE chain_events DISABLE TRIGGER chain_events_no_change');
  await db.query('TRUNCATE chain_events, index_cursor, monitor_state, relay_attempts, relay_jobs, failed_invocations');
  await db.query('ALTER TABLE chain_events ENABLE TRIGGER chain_events_no_change');
});

function rig(overrides: Partial<MonitorConfig> = {}) {
  const chain = new FakeChain();
  const a = new FakeRpc('primary', chain);
  const b = new FakeRpc('secondary', chain);
  const alerts = new MemorySink();
  const now = () => chain.closeTime;
  const rpc = new RpcPool([a, b]);
  chain.balances.set(RELAYER, 2_000n);
  const indexer = new Indexer(db, a, b, alerts, {
    stream: 'token', contracts: [TOKEN, AUDITOR, TIMELOCK], startLedger: chain.ledger, batchLedgers: 20, safetyLag: 0, now,
  });
  const monitor = new Monitor(db, rpc, alerts, {
    token: TOKEN, auditor: AUDITOR, timelocks: [TIMELOCK], underlyingAsset: ASSET, tokenStream: 'token',
    relayerAccounts: [RELAYER], relayerFeeFloor: 1_000n, largeWithdrawal: 10n ** 15n,
    maxIndexerLag: 2, stallSeconds: 10, relayerQueueMaxAgeSeconds: 20, proofRejectionsPerHour: 100,
    keeperMaxAgeSeconds: 60, capRejectionWindowSeconds: 600, capRejectionPageCount: 5, now, ...overrides,
  });
  const relayer = new Relayer(db, rpc, new FakeFactory(), alerts, {
    ...DEFAULT_OPTIONS, allow: { [TOKEN]: ['deposit', 'fails_cap', 'fails_on_chain'] }, source: RELAYER, owner: 'w1', feeFloor: 1_000n, now,
  });
  return { chain, a, b, alerts, indexer, monitor, relayer };
}

async function chainRejection(chain: FakeChain, hash: string, code: number | null, fn = 'deposit', ageSeconds = 0): Promise<void> {
  await db.query(
    `INSERT INTO failed_invocations (tx_hash, stream, ledger, closed_at, fn, code, source) VALUES ($1, 'token', $2, $3, $4, $5, 'primary')`,
    [hash, chain.ledger, chain.closeTime - ageSeconds, fn, code],
  );
}

function event(chain: FakeChain, contract: string, id: string, topics: string[], value: string): void {
  const entry: ChainEvent = { contract, id, topics, value, ledger: chain.ledger, txHash: `tx-${id}`, closedAt: chain.closeTime };
  chain.events.push(entry);
}

function flow(amount: bigint): string {
  return nativeToScVal({ amount }, { type: { amount: ['symbol', 'i128'] } }).toXDR('base64');
}

function haltData(fields: Record<string, number | null>): string {
  const entries = Object.entries(fields).map(([k, v]) => new xdr.ScMapEntry({
    key: xdr.ScVal.scvSymbol(k),
    val: v === null ? xdr.ScVal.scvVoid() : xdr.ScVal.scvU32(v),
  }));
  return xdr.ScVal.scvMap(entries).toXDR('base64');
}

function receiptData(reason: string): string {
  return xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('reason'), val: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(reason)]) })]).toXDR('base64');
}

describe('reading failed calls from real testnet responses', () => {
  test('SDF diagnostics carry the contract error code and Ankr responses do not', () => {
    for (const c of fixture.cases) {
      expect(c.status).toBe('FAILED');
      expect(invokedFunction(c.envelopeXdr, Networks.TESTNET, TESTNET_TOKEN)).toBe('deposit');
      expect(invokedFunction(c.envelopeXdr, Networks.TESTNET, TOKEN)).toBeNull();
      const code = contractErrorCode(c.diagnosticEventsXdr, TESTNET_TOKEN);
      expect(code).toBe(c.provider === 'sdf' ? c.code : null);
      expect(contractErrorCode(c.diagnosticEventsXdr, TOKEN)).toBeNull();
    }
  });

  test('a real getTransactions page yields only the failed token deposit in that ledger', () => {
    const page = {
      latestLedger: fixture.page.latestLedger,
      oldestLedger: fixture.page.oldestLedger,
      transactions: fixture.page.transactions.map((t) => ({ ...t, createdAt: Number(t.createdAt), diagnosticEventsXdr: t.diagnosticEventsXdr ?? [] })),
    };
    expect(page.transactions.length).toBeGreaterThan(5);
    const found = failedInvocations(page, TESTNET_TOKEN, Networks.TESTNET);
    expect(found).toEqual([expect.objectContaining({ txHash: fixture.cases[0]!.txHash, fn: 'deposit', code: 3428, ledger: 6009797 })]);
  });

  test('the scanner reads codes from the other provider when its source has no diagnostics, and records unknown otherwise', async () => {
    const { chain, a, b, alerts } = rig();
    const sdf = fixture.cases.filter((c) => c.provider === 'sdf');
    chain.ledger = 6009838;
    chain.transactions = sdf.map((c) => ({ txHash: c.txHash, status: c.status, ledger: c.ledger, createdAt: Date.parse(c.createdAt) / 1000 || Number(c.createdAt), envelopeXdr: c.envelopeXdr, diagnosticEventsXdr: c.diagnosticEventsXdr }));
    a.faults.noDiagnostics = true;
    const scanner = new FailureScanner(db, a, b, alerts, { stream: 'token', contract: TESTNET_TOKEN, passphrase: Networks.TESTNET, startLedger: 6009790, batchLedgers: 100, now: () => chain.closeTime });
    const first = await scanner.step();
    expect(first).toMatchObject({ kind: 'scanned', failures: 2, unclassified: 0, source: 'primary' });
    const { rows } = await db.query('SELECT code FROM failed_invocations ORDER BY code');
    expect(rows.map((r) => r.code)).toEqual([3428, 3429]);
    await db.query('TRUNCATE failed_invocations, index_cursor');
    b.faults.noDiagnostics = true;
    expect(await scanner.step()).toMatchObject({ kind: 'scanned', failures: 2, unclassified: 2 });
    expect(await scanner.step()).toEqual({ kind: 'idle' });
  });
});

describe('cap_rejected', () => {
  test('one rejection is logged only and never reaches the pager', async () => {
    const { chain, indexer, monitor, alerts } = rig();
    await indexer.catchUp();
    await chainRejection(chain, 'h1', 3428);
    const { fired } = await monitor.evaluate();
    expect(fired).toEqual([expect.objectContaining({ rule: 'cap_rejected', severity: 'log', metrics: { code: 3428, count: 1, window: 600, source: 'chain' } })]);
    expect((await monitor.evaluate()).fired).toEqual([]);
    const posts: string[] = [];
    const server: Server = createServer((req, res) => { posts.push(req.url ?? ''); res.end(); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const ntfy = new NtfySink(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'obiba-test-0123456789abcdefghijklmnopqrstuv');
    await ntfy.fire(alerts.fired[0]!);
    await ntfy.fire({ ...alerts.fired[0]!, severity: 'page' });
    await new Promise<void>((r) => server.close(() => r()));
    expect(posts).toHaveLength(1);
  });

  test('five rejections inside the window page once, deduplicated across chain and relayer', async () => {
    const { chain, indexer, monitor, relayer } = rig();
    await indexer.catchUp();
    for (const h of ['c1', 'c2']) await chainRejection(chain, h, 3428);
    await relayer.submit('relay-cap-1', { contract: TOKEN, fn: 'fails_cap', args: [], auth: [PROOF_HEX] });
    await relayer.drain();
    await relayer.submit('relay-chain-1', { contract: TOKEN, fn: 'fails_on_chain', args: [], auth: ['x'] });
    await relayer.drain();
    chain.advance(1);
    await relayer.drain();
    const job = await relayer.job('relay-chain-1');
    expect(job?.state).toBe('failed');
    await chainRejection(chain, job!.txHash!, 3428);
    await db.query('UPDATE relay_jobs SET error_code = 3428 WHERE operation_id = $1', ['relay-chain-1']);
    let result = await monitor.evaluate();
    expect(result.metrics.capRejections).toEqual([{ code: 3428, count: 4, window: 600, source: 'chain+relayer' }]);
    expect(result.fired.filter((a) => a.severity === 'page')).toEqual([]);
    await chainRejection(chain, 'c4', 3428);
    result = await monitor.evaluate();
    expect(result.fired.filter((a) => a.severity === 'page')).toEqual([expect.objectContaining({
      rule: 'cap_rejected', severity: 'page', metrics: { code: 3428, count: 5, window: 600, source: 'chain+relayer' },
    })]);
    expect((await monitor.evaluate()).fired).toEqual([]);
  });

  test('a single cap-unset rejection pages at once, and old rejections fall out of the window', async () => {
    const { chain, indexer, monitor } = rig();
    await indexer.catchUp();
    await chainRejection(chain, 'old', 3427, 'deposit', 601);
    expect((await monitor.evaluate()).fired).toEqual([]);
    await chainRejection(chain, 'u1', 3427);
    const fired = (await monitor.evaluate()).fired.map((a) => [a.rule, a.severity, a.metrics.code]);
    expect(fired).toEqual([['cap_rejected', 'log', 3427], ['cap_rejected', 'page', 3427]]);
  });

  test('receipt events and relayer refusals count, while unrelated failures and codes do not', async () => {
    const { chain, indexer, monitor } = rig();
    event(chain, TOKEN, 'r1', [symbol('deposit_rejected')], receiptData('BusinessCapExceeded'));
    event(chain, AUDITOR, 'r2', [symbol('deposit_rejected')], receiptData('BusinessCapExceeded'));
    await indexer.catchUp();
    await chainRejection(chain, 'w1', 3428, 'withdraw');
    await chainRejection(chain, 'p1', 3424);
    await chainRejection(chain, 'n1', null);
    const { metrics } = await monitor.evaluate();
    expect(metrics.capRejections).toEqual([{ code: 3429, count: 1, window: 600, source: 'chain' }]);
  });
});

describe('reserve rules', () => {
  test('headroom warns at 80 percent, pages at 95, rearms, and an unset cap pages', async () => {
    const { chain, indexer, monitor } = rig();
    await indexer.catchUp();
    chain.poolCap = 1_000n;
    chain.tokenBalances.set(`${ASSET}:${TOKEN}`, 799n);
    expect((await monitor.evaluate()).fired.map((a) => a.rule)).not.toContain('cap_headroom_low');
    chain.tokenBalances.set(`${ASSET}:${TOKEN}`, 800n);
    expect((await monitor.evaluate()).fired.map((a) => [a.rule, a.severity, a.metrics.threshold_percent])).toContainEqual(['cap_headroom_low', 'warn', 80]);
    chain.tokenBalances.set(`${ASSET}:${TOKEN}`, 950n);
    expect((await monitor.evaluate()).fired.map((a) => [a.rule, a.severity, a.metrics.threshold_percent])).toContainEqual(['cap_headroom_low', 'page', 95]);
    chain.tokenBalances.set(`${ASSET}:${TOKEN}`, 100n);
    await monitor.evaluate();
    chain.tokenBalances.set(`${ASSET}:${TOKEN}`, 960n);
    expect((await monitor.evaluate()).fired.filter((a) => a.rule === 'cap_headroom_low')).toHaveLength(2);
    chain.poolCap = null;
    expect((await monitor.evaluate()).fired.map((a) => a.rule)).toContain('cap_unset');
  });

  test('a surplus over indexed flows beyond the tolerance pages and points at the solvency check', async () => {
    for (const [tolerance, expected] of [[10n, true], [50n, false]] as const) {
      await db.query('ALTER TABLE chain_events DISABLE TRIGGER chain_events_no_change');
      await db.query('TRUNCATE chain_events, index_cursor, monitor_state');
      await db.query('ALTER TABLE chain_events ENABLE TRIGGER chain_events_no_change');
      const { chain, indexer, monitor } = rig({ reserveSurplusTolerance: tolerance });
      event(chain, TOKEN, 'd', [symbol('deposit'), address(USER)], flow(100n));
      chain.tokenBalances.set(`${ASSET}:${TOKEN}`, 150n);
      await indexer.catchUp();
      const surplus = (await monitor.evaluate()).fired.filter((a) => a.rule === 'reserve_surplus');
      expect(surplus.length > 0).toBe(expected);
      if (expected) expect(surplus[0]!.metrics).toEqual({ ledger: 1000, check: 'solvency' });
    }
  });

  test('a reserve falling faster than the drain threshold pages', async () => {
    const { chain, indexer, monitor } = rig({ drainLedgers: 10, drainPercent: 20 });
    await indexer.catchUp();
    for (const reserve of [1_000n, 950n, 900n, 850n]) {
      chain.tokenBalances.set(`${ASSET}:${TOKEN}`, reserve);
      expect((await monitor.evaluate()).fired.map((a) => a.rule)).not.toContain('drain_suspected');
      chain.advance(1);
      await indexer.catchUp();
    }
    chain.tokenBalances.set(`${ASSET}:${TOKEN}`, 790n);
    const drain = (await monitor.evaluate()).fired.filter((a) => a.rule === 'drain_suspected');
    expect(drain).toEqual([expect.objectContaining({ severity: 'page', metrics: { drop_percent: 21, ledgers: 10 } })]);
  });
});

test('halt events page immediately with the guardian index, never an address', async () => {
  const { chain, indexer, monitor } = rig();
  event(chain, TOKEN, 'h1', [symbol('halted')], haltData({ expiry_ledger: 18_280, initiator_index: 0 }));
  event(chain, TOKEN, 'h2', [symbol('halt_lifted')], haltData({ lifter_index: 1 }));
  event(chain, TOKEN, 'h3', [symbol('halted')], haltData({ expiry_ledger: 20_000, initiator_index: 0 }));
  event(chain, TOKEN, 'h4', [symbol('halt_extended')], haltData({ expiry_ledger: 30_000 }));
  event(chain, TOKEN, 'h5', [symbol('halt_expired')], haltData({ expiry_ledger: 30_000 }));
  event(chain, TOKEN, 'h6', [symbol('halt_lifted')], haltData({ lifter_index: null }));
  await indexer.catchUp();
  const fired = (await monitor.evaluate()).fired.filter((a) => a.rule.startsWith('halt'));
  expect(fired.map((a) => [a.rule, a.severity, a.metrics.by])).toEqual([
    ['halted', 'page', 'guardian_0'], ['halt_lifted', 'page', 'guardian_1'], ['halted', 'page', 'guardian_0'],
    ['halt_extended', 'page', 'timelock'], ['halt_expired', 'page', 'timelock'], ['halt_lifted', 'page', 'timelock'],
  ]);
  expect(fired[0]!.metrics.expiry_ledger).toBe(18_280);
});

test('the dead-man fires when the monitor stops, when RPC stays down, and when it cannot read the heartbeat', async () => {
  const { chain, a, b, monitor } = rig();
  const sink = new MemorySink();
  const deadman = new DeadMan(db, sink, { tokenStream: 'token', maxHeartbeatAgeSeconds: 60, maxRpcDownSeconds: 120, now: () => chain.closeTime });
  expect(await deadman.check()).toEqual([]);
  chain.advance(1, 60);
  expect(await deadman.check()).toEqual([]);
  chain.advance(1, 1);
  expect((await deadman.check()).map((x) => [x.rule, x.metrics.heartbeat_seen])).toEqual([['monitor_dead', false]]);
  await monitor.evaluate();
  expect(await deadman.check()).toEqual([]);
  chain.advance(1, 61);
  expect((await deadman.check()).map((x) => x.rule)).toEqual(['monitor_dead']);
  expect(await deadman.check()).toEqual([]);
  a.faults.down = true;
  b.faults.down = true;
  await monitor.evaluate();
  chain.advance(1, 30);
  await monitor.evaluate();
  expect(await deadman.check()).toEqual([]);
  chain.advance(1, 100);
  await monitor.evaluate();
  expect((await deadman.check()).map((x) => x.rule)).toEqual(['rpc_source_down']);
  const closed = new Pool({ connectionString: container.getConnectionUri() });
  await closed.end();
  const lost = new DeadMan(closed, sink, { tokenStream: 'token', maxHeartbeatAgeSeconds: 60, maxRpcDownSeconds: 120, now: () => chain.closeTime });
  expect((await lost.check()).map((x) => x.rule)).toEqual(['monitor_db_unreachable']);
});

test('every alert serializes without addresses, amounts, keys or proofs', async () => {
  const { chain, indexer, monitor, relayer, alerts } = rig({ drainLedgers: 5, drainPercent: 10, reserveSurplusTolerance: 1n });
  const amount = 98_765_432_189n;
  const keyHex = 'cd'.repeat(64);
  event(chain, TOKEN, 'd', [symbol('deposit'), address(USER)], flow(amount));
  event(chain, TOKEN, 'h', [symbol('halted')], haltData({ expiry_ledger: 18_280, initiator_index: 2 }));
  event(chain, TOKEN, 'r', [symbol('deposit_rejected')], receiptData('PoolCapExceeded'));
  chain.tokenBalances.set(`${ASSET}:${TOKEN}`, amount + 777_777n);
  chain.poolCap = amount;
  await indexer.catchUp();
  for (let i = 0; i < 6; i++) await chainRejection(chain, `hash-${i}-${USER}`, i === 0 ? 3427 : 3428);
  await relayer.submit('relay-cap-2', { contract: TOKEN, fn: 'fails_cap', args: [amount.toString(), keyHex], auth: [PROOF_HEX] });
  await relayer.drain();
  await monitor.evaluate();
  chain.advance(1);
  chain.tokenBalances.set(`${ASSET}:${TOKEN}`, 1n);
  await indexer.catchUp();
  await monitor.evaluate();
  const deadman = new DeadMan(db, alerts, { tokenStream: 'token', maxHeartbeatAgeSeconds: 1, maxRpcDownSeconds: 1, now: () => chain.closeTime + 10 });
  await deadman.check();
  const rules = new Set(alerts.fired.map((x: Alert) => x.rule));
  for (const rule of ['cap_rejected', 'cap_headroom_low', 'reserve_surplus', 'drain_suspected', 'halted', 'monitor_dead']) expect(rules).toContain(rule);
  const payload = JSON.stringify(alerts.fired);
  for (const sensitive of [USER, TOKEN, ASSET, RELAYER, String(amount), String(amount + 777_777n), keyHex, PROOF_HEX, 'hash-0']) {
    expect(payload).not.toContain(sensitive);
  }
  expect(payload).not.toMatch(/\b[GC][A-Z2-7]{55}\b/);
});
