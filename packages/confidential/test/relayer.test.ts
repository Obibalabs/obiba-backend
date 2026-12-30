import { nativePostgres, type Server as Database } from '../../db/test/harness';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Pool } from 'pg';
import { MemorySink } from '../src/alerts';
import { DEFAULT_OPTIONS, Relayer, RelayRejected, type RelayerOptions } from '../src/relayer';
import { RpcPool } from '../src/rpc';
import { SCHEMA } from '../src/schema';
import type { InvocationRequest } from '../src/soroban';
import { FakeChain, FakeFactory, FakeRpc, includeHeld } from './fakes';

const TOKEN = 'CTOKEN';
const ALLOW = { [TOKEN]: ['confidential_transfer', 'withdraw', 'merge', 'fails_simulation', 'fails_on_chain'] };

let container: Database;
let db: Pool;

beforeAll(async () => {
  container = process.env.OBIBA_NATIVE_SERVICES ? await nativePostgres() : await new PostgreSqlContainer('postgres:16').start();
  db = new Pool({ connectionString: container.getConnectionUri() });
  await db.query(SCHEMA);
});

afterAll(async () => {
  await db.end();
  await container.stop();
});

beforeEach(async () => {
  await db.query('TRUNCATE relay_attempts, relay_jobs');
});

function request(n: number, fn = 'confidential_transfer'): InvocationRequest {
  return { contract: TOKEN, fn, args: [`arg-${n}`], auth: [`auth-${n}`] };
}

interface Rig {
  chain: FakeChain;
  a: FakeRpc;
  b: FakeRpc;
  sink: MemorySink;
  relayer: (owner?: string, source?: string, extra?: Partial<RelayerOptions>) => Relayer;
}

function rig(): Rig {
  const chain = new FakeChain();
  const a = new FakeRpc('rpc-a', chain);
  const b = new FakeRpc('rpc-b', chain);
  const sink = new MemorySink();
  const pool = new RpcPool([a, b]);
  return {
    chain,
    a,
    b,
    sink,
    relayer: (owner = 'relayer-1', source = 'GRELAYER1', extra = {}) => {
      chain.balances.set(source, chain.balances.get(source) ?? 10_000_000n);
      return new Relayer(db, pool, new FakeFactory(), sink, {
        ...DEFAULT_OPTIONS,
        owner,
        source,
        allow: ALLOW,
        feeFloor: 1_000_000n,
        backoffBaseSeconds: 0,
        pollSeconds: 0,
        now: () => chain.closeTime,
        ...extra,
      });
    },
  };
}

async function attempts(): Promise<number> {
  const { rows } = await db.query('SELECT count(*)::int AS n FROM relay_attempts');
  return rows[0].n;
}

test('rejects calls outside the allowlist before anything is stored or simulated', async () => {
  const r = rig();
  const relayer = r.relayer();
  await expect(relayer.submit('op-allow-1', { contract: TOKEN, fn: 'upgrade', args: [], auth: ['x'] })).rejects.toThrow(RelayRejected);
  await expect(relayer.submit('op-allow-2', { contract: 'COTHER', fn: 'merge', args: [], auth: ['x'] })).rejects.toThrow(RelayRejected);
  expect(await relayer.queueDepth()).toBe(0);
  expect(r.a.sends + r.b.sends).toBe(0);
});

test('a simulation failure is refused and never sent', async () => {
  const r = rig();
  const relayer = r.relayer();
  await relayer.submit('op-sim-0001', request(1, 'fails_simulation'));
  await relayer.drain();
  const job = await relayer.job('op-sim-0001');
  expect(job?.state).toBe('failed');
  expect(job?.lastError).toContain('simulation failed');
  expect(r.a.sends + r.b.sends).toBe(0);
});

test('duplicate submits with the same operation id produce one transaction', async () => {
  const r = rig();
  const relayer = r.relayer();
  const first = await relayer.submit('op-dup-0001', request(1));
  const second = await relayer.submit('op-dup-0001', request(1));
  expect(second.operationId).toBe(first.operationId);
  await expect(relayer.submit('op-dup-0001', request(2))).rejects.toThrow('different request');
  await relayer.drain();
  await relayer.submit('op-dup-0001', request(1));
  await relayer.drain();
  expect((await relayer.job('op-dup-0001'))?.state).toBe('confirmed');
  expect(r.chain.applied).toEqual(['arg-1']);
  expect(await attempts()).toBe(1);
});

test('an RPC failure mid-submit fails over without a second transaction', async () => {
  const r = rig();
  r.a.faults.throwAfterAcceptOnce = true;
  const relayer = r.relayer();
  await relayer.submit('op-rpc-0001', request(1));
  await relayer.drain();
  expect((await relayer.job('op-rpc-0001'))?.state).toBe('confirmed');
  expect(r.chain.applied).toEqual(['arg-1']);
  expect(r.a.sends + r.b.sends).toBe(2);
  expect(await attempts()).toBe(1);
});

test('two relayers racing on one queue never double-submit', async () => {
  const r = rig();
  const one = r.relayer('relayer-1', 'GRELAYER1');
  const two = r.relayer('relayer-2', 'GRELAYER2');
  for (let i = 0; i < 40; i++) await one.submit(`op-race-${String(i).padStart(4, '0')}`, request(i));
  const loop = async (relayer: Relayer) => {
    for (let i = 0; i < 200; i++) await relayer.workOnce();
  };
  await Promise.all([loop(one), loop(two), loop(one), loop(two)]);
  const { rows } = await db.query("SELECT state, count(*)::int AS n FROM relay_jobs GROUP BY state");
  expect(rows).toEqual([{ state: 'confirmed', n: 40 }]);
  expect(r.chain.applied.length).toBe(40);
  expect(new Set(r.chain.applied).size).toBe(40);
  const { rows: by } = await db.query('SELECT submitted_by, count(*)::int AS n FROM relay_attempts GROUP BY submitted_by ORDER BY 1');
  expect(by.reduce((s: number, x: { n: number }) => s + x.n, 0)).toBe(40);
  expect(by.length).toBe(2);
  const { rows: per } = await db.query('SELECT max(n)::int AS m FROM (SELECT count(*) AS n FROM relay_attempts GROUP BY operation_id) t');
  expect(per[0].m).toBe(1);
});

test('a relayer below its fee floor pauses and alerts', async () => {
  const r = rig();
  const relayer = r.relayer();
  r.chain.balances.set('GRELAYER1', 999_999n);
  await relayer.submit('op-fee-0001', request(1));
  await relayer.drain(1);
  expect((await relayer.job('op-fee-0001'))?.state).toBe('queued');
  expect(r.sink.rules()).toContain('relayer_fee_low');
  expect(r.a.sends + r.b.sends).toBe(0);
  r.chain.balances.set('GRELAYER1', 50_000_000n);
  await relayer.drain();
  expect((await relayer.job('op-fee-0001'))?.state).toBe('confirmed');
});

test('a process killed after submit is reconciled without resending', async () => {
  const r = rig();
  const dying = r.relayer('relayer-1', 'GRELAYER1', { leaseSeconds: 30 });
  await dying.submit('op-kill-0001', request(1));
  await db.query("UPDATE relay_jobs SET next_run_at = to_timestamp(0)");
  const sendsBefore = r.a.sends + r.b.sends;
  await dying.workOnce();
  expect(r.a.sends + r.b.sends).toBe(sendsBefore + 1);
  await db.query("UPDATE relay_jobs SET lease_owner = 'relayer-1', lease_until = to_timestamp($1)", [r.chain.closeTime + 30]);

  const survivor = r.relayer('relayer-2', 'GRELAYER2');
  expect(await survivor.workOnce()).toBe(false);
  r.chain.advance(7, 35);
  expect(await survivor.workOnce()).toBe(true);
  expect((await survivor.job('op-kill-0001'))?.state).toBe('confirmed');
  expect(r.a.sends + r.b.sends).toBe(sendsBefore + 1);
  expect(r.chain.applied).toEqual(['arg-1']);
});

test('an unseen transaction is rebuilt only after maxTime and only when two RPCs agree', async () => {
  const r = rig();
  r.chain.dropAll = true;
  const relayer = r.relayer();
  await relayer.submit('op-exp-00001', request(1));
  await relayer.workOnce();
  const first = await relayer.job('op-exp-00001');
  expect(first?.state).toBe('submitted');

  await relayer.drain(5);
  expect((await relayer.job('op-exp-00001'))?.txHash).toBe(first?.txHash);

  r.chain.advance(20, 120);
  r.b.faults.down = true;
  await relayer.drain(5);
  expect((await relayer.job('op-exp-00001'))?.txHash).toBe(first?.txHash);
  expect(await attempts()).toBe(1);

  r.b.faults.down = false;
  r.chain.dropAll = false;
  await relayer.drain(10);
  const done = await relayer.job('op-exp-00001');
  expect(done?.state).toBe('confirmed');
  expect(done?.attempt).toBe(2);
  expect(done?.txHash).not.toBe(first?.txHash);
  expect(r.chain.applied).toEqual(['arg-1']);
});

test('an on-chain failure is reported, not retried', async () => {
  const r = rig();
  const relayer = r.relayer();
  await relayer.submit('op-fail-0001', request(1, 'fails_on_chain'));
  await relayer.drain();
  const job = await relayer.job('op-fail-0001');
  expect(job?.state).toBe('failed');
  expect(job?.lastError).toContain('failed on-chain');
  expect(await attempts()).toBe(1);
});

test('both RPCs down raises an outage alert and keeps the job queued', async () => {
  const r = rig();
  const relayer = r.relayer();
  await relayer.submit('op-down-0001', request(1));
  r.a.faults.down = true;
  r.b.faults.down = true;
  await relayer.workOnce();
  expect(r.sink.rules()).toContain('relayer_rpc_down');
  expect((await relayer.job('op-down-0001'))?.state).toBe('queued');
});

test('a submission the network rejects outright is queued again and lands exactly once', async () => {
  const r = rig();
  const relayer = r.relayer();
  const send = r.a.send.bind(r.a);
  r.a.send = async () => {
    r.a.send = send;
    return { status: 'ERROR', hash: 'rejected', error: 'txBadSeq' };
  };
  await relayer.submit('op-rej-00001', request(1));
  await relayer.workOnce();
  const rejected = await relayer.job('op-rej-00001');
  expect(rejected).toMatchObject({ state: 'queued', txHash: null, lastError: 'send: ERROR txBadSeq' });
  await relayer.drain(10);
  const done = await relayer.job('op-rej-00001');
  expect(done).toMatchObject({ state: 'confirmed', attempt: 2 });
  expect(r.chain.applied).toEqual(['arg-1']);
});

test('with a single RPC an expired unseen transaction is rebuilt instead of waiting forever', async () => {
  const chain = new FakeChain();
  const only = new FakeRpc('rpc-only', chain);
  chain.balances.set('GSOLO', 10_000_000n);
  const relayer = new Relayer(db, new RpcPool([only]), new FakeFactory(), new MemorySink(), {
    ...DEFAULT_OPTIONS, owner: 'solo', source: 'GSOLO', allow: ALLOW, feeFloor: 1_000_000n, backoffBaseSeconds: 0, pollSeconds: 0, now: () => chain.closeTime,
  });
  chain.dropAll = true;
  await relayer.submit('op-solo-0001', request(1));
  await relayer.workOnce();
  const first = await relayer.job('op-solo-0001');
  await relayer.drain(5);
  expect((await relayer.job('op-solo-0001'))?.txHash).toBe(first?.txHash);
  chain.advance(20, 120);
  chain.dropAll = false;
  await relayer.drain(10);
  const done = await relayer.job('op-solo-0001');
  expect(done).toMatchObject({ state: 'confirmed', attempt: 2 });
  expect(done?.txHash).not.toBe(first?.txHash);
  expect(chain.applied).toEqual(['arg-1']);
});

test('back-to-back relays while the first is still pending use consecutive sequences and land on their first attempt', async () => {
  const r = rig();
  const relayer = r.relayer();
  r.chain.holdInclusion = true;
  await relayer.submit('op-seq-00001', request(1));
  await relayer.submit('op-seq-00002', request(2));
  await relayer.workOnce();
  await relayer.workOnce();
  expect((await relayer.job('op-seq-00001'))?.state).toBe('submitted');
  expect((await relayer.job('op-seq-00002'))).toMatchObject({ state: 'submitted', lastError: null });
  includeHeld(r.chain);
  await relayer.drain(10);
  expect(await relayer.job('op-seq-00001')).toMatchObject({ state: 'confirmed', attempt: 1 });
  expect(await relayer.job('op-seq-00002')).toMatchObject({ state: 'confirmed', attempt: 1 });
  expect(r.chain.applied).toEqual(['arg-1', 'arg-2']);
});
