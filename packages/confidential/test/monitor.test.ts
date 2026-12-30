import { nativePostgres, type Server as Database } from '../../db/test/harness';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Address, Keypair, StrKey, nativeToScVal } from '@stellar/stellar-sdk';
import { Pool } from 'pg';
import { MemorySink } from '../src/alerts';
import { Indexer } from '../src/indexer';
import { Monitor, type MonitorConfig } from '../src/monitor';
import { DEFAULT_OPTIONS, Relayer } from '../src/relayer';
import { RpcPool, type ChainEvent } from '../src/rpc';
import { SCHEMA } from '../src/schema';
import { FakeChain, FakeFactory, FakeRpc } from './fakes';

const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 1));
const AUDITOR = StrKey.encodeContract(Buffer.alloc(32, 2));
const TIMELOCK = StrKey.encodeContract(Buffer.alloc(32, 3));
const ASSET = StrKey.encodeContract(Buffer.alloc(32, 4));
const USER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 5)).publicKey();
const DESTINATION = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 6)).publicKey();
const RELAYER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7)).publicKey();
const ID = nativeToScVal(Buffer.alloc(32, 8)).toXDR('base64');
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
  await db.query('TRUNCATE chain_events, index_cursor, monitor_state, relay_attempts, relay_jobs');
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
    stream: 'token', contracts: [TOKEN, AUDITOR, TIMELOCK], startLedger: chain.ledger,
    batchLedgers: 20, safetyLag: 0, now,
  });
  const monitor = new Monitor(db, rpc, alerts, {
    token: TOKEN, auditor: AUDITOR, timelocks: [TIMELOCK], underlyingAsset: ASSET, tokenStream: 'token',
    relayerAccounts: [RELAYER], relayerFeeFloor: 1_000n, largeWithdrawal: 100_000n,
    maxIndexerLag: 2, stallSeconds: 10, relayerQueueMaxAgeSeconds: 20, proofRejectionsPerHour: 2,
    keeperMaxAgeSeconds: 60, now, ...overrides,
  });
  const relayer = new Relayer(db, rpc, new FakeFactory(), alerts, {
    ...DEFAULT_OPTIONS, allow: { [TOKEN]: ['merge', 'fails_simulation'] },
    source: RELAYER, owner: 'worker-1', feeFloor: 1_000n, now,
  });
  return { chain, a, b, alerts, indexer, monitor, relayer };
}

function event(chain: FakeChain, contract: string, id: string, topics: string[], value: string): void {
  const entry: ChainEvent = { contract, id, topics, value, ledger: chain.ledger, txHash: 'fixture', closedAt: chain.closeTime };
  chain.events.push(entry);
}

function governanceData(fn = 'upgrade'): string {
  return nativeToScVal({ function: fn, args: [Address.fromString(USER).toScVal()], delay: 120_960 }, {
    type: { function: ['symbol', 'symbol'], args: ['symbol', null], delay: ['symbol', 'u32'] },
  }).toXDR('base64');
}

function flowData(amount: bigint, destination?: string): string {
  const values = destination === undefined ? { amount } : { amount, destination: Address.fromString(destination).toScVal() };
  return nativeToScVal(values, { type: { amount: ['symbol', 'i128'], destination: ['symbol', null] } }).toXDR('base64');
}

test('healthy monitors emit no alerts', async () => {
  const { indexer, monitor, alerts } = rig();
  await indexer.catchUp();
  const result = await monitor.evaluate();
  expect(result.metrics).toMatchObject({ indexerLag: 0, solvencyDiff: '0', relayerQueueDepth: 0 });
  expect(alerts.rules()).toEqual([]);
});

test('a monitor started first waits for the cursor before reporting lag', async () => {
  const { chain, indexer, monitor, alerts } = rig();
  expect((await monitor.evaluate()).metrics).toMatchObject({ indexerCursor: 0, indexerLag: null, solvencyDiff: null });
  chain.advance(1, 9);
  await monitor.evaluate();
  expect(alerts.rules()).toEqual([]);
  chain.advance(1, 1);
  expect((await monitor.evaluate()).fired).toEqual([expect.objectContaining({
    rule: 'indexer_stalled', metrics: { stalled_seconds: 10 },
  })]);
  expect((await monitor.evaluate()).fired).toEqual([]);
  await indexer.catchUp();
  expect((await monitor.evaluate()).metrics.indexerLag).toBe(0);
  chain.advance(3);
  await monitor.evaluate();
  expect(alerts.rules()).toEqual(['indexer_stalled', 'indexer_stalled', 'indexer_lag']);
});

test('a queued upgrade pages once and clears from the pending count on execution', async () => {
  const { chain, indexer, monitor, alerts } = rig();
  event(chain, TIMELOCK, 'later-id', [symbol('operation_scheduled'), ID, address(TOKEN)], governanceData());
  await indexer.catchUp();
  const queued = await monitor.evaluate();
  expect(queued.metrics.pendingOperations).toBe(1);
  expect(queued.fired).toEqual([expect.objectContaining({
    rule: 'operation_queued', severity: 'page', metrics: { target: 'token', upgrade: true, delay_ledgers: 120_960, ledger: 1_000 },
  })]);
  expect((await monitor.evaluate()).fired).toEqual([]);

  chain.advance(1);
  event(chain, TIMELOCK, 'earlier-id', [symbol('operation_executed'), ID, address(TOKEN)], governanceData());
  await indexer.catchUp();
  expect((await monitor.evaluate()).metrics.pendingOperations).toBe(0);
  expect(alerts.rules()).toEqual(['operation_queued', 'operation_executed']);
});

test('an indexer stall and lag page while the chain advances and rearm after recovery', async () => {
  const { chain, indexer, monitor, alerts } = rig();
  await indexer.catchUp();
  await monitor.evaluate();
  chain.advance(3);
  await monitor.evaluate();
  await monitor.evaluate();
  expect(alerts.rules()).toEqual(['indexer_stalled', 'indexer_lag']);
  await indexer.catchUp();
  await monitor.evaluate();
  chain.advance(3);
  await monitor.evaluate();
  expect(alerts.rules()).toEqual(['indexer_stalled', 'indexer_lag', 'indexer_stalled', 'indexer_lag']);
});

test('RPC failover, complete relayer outage and overdue queued jobs are distinguished', async () => {
  const { chain, a, b, indexer, monitor, alerts, relayer } = rig();
  await indexer.catchUp();
  await relayer.submit('merge-fixture', { contract: TOKEN, fn: 'merge', args: [], auth: ['fixture'] });
  a.faults.down = true;
  expect((await monitor.evaluate()).fired).toEqual([]);
  b.faults.down = true;
  chain.advance(1, 21);
  await relayer.workOnce();
  const result = await monitor.evaluate();
  expect(result.metrics).toMatchObject({ latestLedger: null, relayerQueueDepth: 1, relayerOldestQueuedSeconds: 21 });
  expect(alerts.rules()).toEqual(['relayer_rpc_down', 'rpc_outage', 'relayer_stuck']);
});

test('solvency compares a common ledger and excludes clawbacks without a payout', async () => {
  const { chain, indexer, monitor } = rig();
  event(chain, TOKEN, 'a', [symbol('deposit'), address(USER)], flowData(234_567n));
  event(chain, TOKEN, 'b', [symbol('withdraw'), address(USER)], flowData(1_234n));
  event(chain, TOKEN, 'c', [symbol('clawback'), address(USER)], flowData(12n));
  event(chain, TOKEN, 'd', [symbol('clawback'), address(USER)], flowData(123n, DESTINATION));
  chain.tokenBalances.set(`${ASSET}:${TOKEN}`, 233_210n);
  await indexer.catchUp();
  expect((await monitor.evaluate()).metrics.solvencyDiff).toBe('0');
  chain.advance(1);
  chain.tokenBalances.set(`${ASSET}:${TOKEN}`, 999n);
  const unmatched = await monitor.evaluate();
  expect(unmatched.metrics).toMatchObject({ indexerLag: 1, solvencyDiff: null });
  expect(unmatched.fired).toEqual([]);
  await indexer.catchUp();
  const result = await monitor.evaluate();
  expect(result.metrics.solvencyDiff).toBe('-232211');
  expect(result.fired).toEqual([expect.objectContaining({ rule: 'solvency_mismatch', metrics: { ledger: 1001 } })]);
});

test('fee floor, proof rejection and missing keeper backup each alert', async () => {
  const { chain, indexer, monitor, relayer } = rig({ keeperBackupDir: '/dev/null' });
  await indexer.catchUp();
  for (const operationId of ['proof-fixture-1', 'proof-fixture-2']) {
    await relayer.submit(operationId, { contract: TOKEN, fn: 'fails_simulation', args: [], auth: ['fixture'] });
  }
  await relayer.drain();
  chain.balances.set(RELAYER, 2n);
  expect((await monitor.evaluate()).fired.map((alert) => alert.rule))
    .toEqual(['relayer_fee_low:1', 'proof_rejections', 'keeper_stale']);
});

test('cancellation, governance, auditor and compliance alerts expose no event addresses, keys or amounts', async () => {
  const { chain, indexer, monitor, alerts } = rig();
  const keyBytes = Buffer.alloc(64, 77);
  const sensitiveAmount = 98_765_432_189n;
  const voidValue = nativeToScVal(null).toXDR('base64');
  const auditorValue = nativeToScVal({ new_point: keyBytes }, { type: { new_point: ['symbol', 'bytes'] } }).toXDR('base64');
  event(chain, TIMELOCK, 'a', [symbol('operation_scheduled'), ID, address(TOKEN)], governanceData(USER.slice(0, 30)));
  event(chain, TIMELOCK, 'b', [symbol('operation_cancelled'), ID], voidValue);
  event(chain, TOKEN, 'c', [symbol('registrar_changed'), address(USER)], voidValue);
  event(chain, AUDITOR, 'd', [symbol('auditor_rotated'), nativeToScVal(55, { type: 'u32' }).toXDR('base64')], auditorValue);
  event(chain, TOKEN, 'e', [symbol('frozen'), address(USER)], voidValue);
  event(chain, TOKEN, 'f', [symbol('withdraw'), address(USER), address(DESTINATION)], flowData(sensitiveAmount));
  event(chain, AUDITOR, 'g', [symbol('withdraw'), address(USER), address(DESTINATION)], flowData(sensitiveAmount));
  chain.tokenBalances.set(`${ASSET}:${TOKEN}`, sensitiveAmount);
  await indexer.catchUp();
  const result = await monitor.evaluate();
  expect(result.metrics.pendingOperations).toBe(0);
  expect(alerts.rules()).toEqual(['operation_queued', 'operation_cancelled', 'governance_changed', 'auditor_key_changed',
    'compliance_action', 'large_withdrawals', 'solvency_mismatch']);
  expect(result.fired.find((alert) => alert.rule === 'large_withdrawals')?.metrics).toEqual({ count: 1 });

  const payload = JSON.stringify(alerts.fired);
  for (const sensitive of [USER, USER.slice(0, 30), DESTINATION, TOKEN, AUDITOR, TIMELOCK, RELAYER,
    keyBytes.toString('hex'), keyBytes.toString('base64'), String(sensitiveAmount)]) {
    expect(payload).not.toContain(sensitive);
  }
});

test('every P1-P5 security event pages or warns once, and only from the contract that may emit it', async () => {
  const { chain, indexer, monitor } = rig();
  const { SECURITY } = await import('../src/events');
  const names = Object.keys(SECURITY);
  const empty = nativeToScVal({}, { type: {} }).toXDR('base64');
  const STRANGER = StrKey.encodeContract(Buffer.alloc(32, 9));
  names.forEach((name, i) => {
    const source = SECURITY[name]!.source === 'token' ? TOKEN : AUDITOR;
    const wrong = source === TOKEN ? AUDITOR : TOKEN;
    event(chain, source, `sec-${i}`, [symbol(name)], empty);
    event(chain, wrong, `wrong-${i}`, [symbol(name)], empty);
    event(chain, STRANGER, `stranger-${i}`, [symbol(name)], empty);
  });
  await indexer.catchUp();
  const { fired } = await monitor.evaluate();
  expect(fired.map((a) => a.rule).sort()).toEqual([...names].sort());
  for (const alert of fired) expect(alert.severity).toBe(SECURITY[alert.rule]!.severity);
  for (const page of ['clawback_authorized', 'compliance_key_changed', 'compliance_registrar_changed', 'ledger_set', 'asset_status_changed']) {
    expect(fired.find((a) => a.rule === page)?.severity).toBe('page');
  }
  expect((await monitor.evaluate()).fired).toEqual([]);
});
