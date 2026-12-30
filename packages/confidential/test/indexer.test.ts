import { mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nativePostgres, type Server as Database } from '../../db/test/harness';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { nativeToScVal } from '@stellar/stellar-sdk';
import { Pool } from 'pg';
import { MemorySink } from '../src/alerts';
import { Archive, FileMirror } from '../src/archive';
import { Indexer, type IndexerOptions } from '../src/indexer';
import type { ChainEvent } from '../src/rpc';
import { SCHEMA } from '../src/schema';
import { FakeChain, FakeRpc } from './fakes';

const TOKEN = 'CTOKEN';
const DAY = 86_400;
const T0 = Date.parse('2026-11-01T00:00:00Z') / 1000;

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
  await db.query('ALTER TABLE chain_events DISABLE TRIGGER chain_events_no_change');
  await db.query('TRUNCATE chain_events, index_cursor, archive_days');
  await db.query('ALTER TABLE chain_events ENABLE TRIGGER chain_events_no_change');
});

function event(ledger: number, n: number, name = 'deposit', closedAt = T0 + ledger * 5): ChainEvent {
  return {
    id: `${String(ledger).padStart(19, '0')}-${String(n).padStart(10, '0')}`,
    ledger,
    contract: TOKEN,
    topics: [nativeToScVal(name, { type: 'symbol' }).toXDR('base64')],
    value: nativeToScVal({ amount: BigInt(100 + n) }, { type: { amount: ['symbol', 'i128'] } }).toXDR('base64'),
    txHash: `tx-${ledger}-${n}`,
    closedAt,
  };
}

function rig(opts: Partial<IndexerOptions> = {}) {
  const chain = new FakeChain();
  chain.ledger = 1_100;
  const a = new FakeRpc('rpc-a', chain);
  const b = new FakeRpc('rpc-b', chain);
  const sink = new MemorySink();
  const indexer = new Indexer(db, a, b, sink, {
    stream: 'token',
    contracts: [TOKEN],
    startLedger: 1_000,
    batchLedgers: 25,
    safetyLag: 0,
    now: () => T0,
    ...opts,
  });
  return { chain, a, b, sink, indexer };
}

async function stored(): Promise<string[]> {
  const { rows } = await db.query('SELECT id FROM chain_events ORDER BY ledger, id');
  return rows.map((r) => r.id);
}

test('indexes ranges gap-free from the stored cursor', async () => {
  const r = rig();
  r.chain.events = [event(1_003, 0), event(1_030, 0), event(1_060, 1)];
  await r.indexer.catchUp();
  expect(await r.indexer.cursor()).toBe(1_100);
  expect(await stored()).toEqual(r.chain.events.map((e) => e.id));
});

test('a crash in the middle of a ledger leaves nothing half-written', async () => {
  const r = rig();
  r.chain.events = [event(1_010, 0), event(1_010, 1), event(1_010, 2)];
  await db.query(`CREATE OR REPLACE FUNCTION crash_once() RETURNS trigger AS $$
    BEGIN IF NEW.id = '${r.chain.events[1]!.id}' THEN RAISE EXCEPTION 'process killed'; END IF; RETURN NEW; END; $$ LANGUAGE plpgsql`);
  await db.query('CREATE TRIGGER crash_once BEFORE INSERT ON chain_events FOR EACH ROW EXECUTE FUNCTION crash_once()');
  await expect(r.indexer.step()).rejects.toThrow('process killed');
  expect(await stored()).toEqual([]);
  expect(await r.indexer.cursor()).toBe(999);
  await db.query('DROP TRIGGER crash_once ON chain_events');
  await r.indexer.catchUp();
  expect(await stored()).toEqual(r.chain.events.map((e) => e.id));
});

test('out-of-order and duplicate events are stored once in order', async () => {
  const r = rig();
  const e = [event(1_001, 0), event(1_001, 1), event(1_002, 0)];
  r.chain.events = [e[2]!, e[0]!, e[1]!, e[0]!, e[2]!];
  await r.indexer.catchUp();
  expect(await stored()).toEqual(e.map((x) => x.id));
});

test('two different events with one id stop the indexer and alert', async () => {
  const r = rig();
  const good = event(1_001, 0);
  r.chain.events = [good, { ...good, value: event(1_001, 9).value }];
  const out = await r.indexer.step();
  expect(out.kind).toBe('blocked');
  expect(r.sink.rules()).toContain('indexer_conflict');
  expect(await r.indexer.cursor()).toBe(999);
});

test('a source that disagrees with an archived event is refused', async () => {
  const r = rig();
  r.chain.events = [event(1_001, 0)];
  await r.indexer.step();
  await db.query('DELETE FROM index_cursor');
  r.chain.events = [{ ...event(1_001, 0), value: event(1_001, 7).value }];
  const out = await r.indexer.step();
  expect(out.kind).toBe('blocked');
  expect(r.sink.rules()).toContain('indexer_conflict');
});

test('a stale primary never moves the cursor backwards and the secondary is used', async () => {
  const r = rig();
  r.chain.events = [event(1_005, 0), event(1_090, 0)];
  await r.indexer.catchUp();
  expect(await r.indexer.cursor()).toBe(1_100);
  r.chain.advance(10);
  r.chain.events.push(event(1_105, 0));
  r.a.faults.staleLedger = 1_050;
  const out = await r.indexer.step();
  expect(r.sink.rules()).toContain('indexer_stale_source');
  expect(out).toMatchObject({ kind: 'indexed', source: 'rpc-b', to: 1_110 });
  expect(await r.indexer.cursor()).toBe(1_110);
});

test('a primary that no longer retains the range is backfilled from the secondary', async () => {
  const r = rig();
  r.chain.events = [event(1_002, 0), event(1_070, 0)];
  r.a.faults.eventsFrom = 1_050;
  const first = await r.indexer.step();
  expect(first).toMatchObject({ kind: 'indexed', source: 'rpc-b' });
  await r.indexer.catchUp();
  expect(await stored()).toEqual(r.chain.events.map((e) => e.id));
  const sources = await db.query('SELECT DISTINCT source FROM chain_events ORDER BY 1');
  expect(sources.rows.map((x) => x.source)).toEqual(['rpc-a', 'rpc-b']);
});

test('a gap neither source covers stops at the cursor and pages', async () => {
  const r = rig();
  r.chain.events = [event(1_002, 0)];
  r.a.faults.eventsFrom = 1_050;
  r.b.faults.eventsFrom = 1_050;
  const out = await r.indexer.step();
  expect(out.kind).toBe('blocked');
  expect(r.sink.rules()).toContain('indexer_gap');
  expect(await r.indexer.cursor()).toBe(999);
});

test('the event table refuses updates and deletes', async () => {
  const r = rig();
  r.chain.events = [event(1_001, 0)];
  await r.indexer.step();
  await expect(db.query("UPDATE chain_events SET value = 'x'")).rejects.toThrow('append-only');
  await expect(db.query('DELETE FROM chain_events')).rejects.toThrow('append-only');
});

describe('daily hash chain', () => {
  function days(r: ReturnType<typeof rig>) {
    r.chain.events = [event(1_001, 0, 'deposit', T0 + 100), event(1_002, 0, 'withdraw', T0 + 200), event(1_050, 0, 'deposit', T0 + 2 * DAY + 50)];
  }

  test('seals every complete day, including empty ones, and verifies against the copy', async () => {
    const r = rig();
    days(r);
    await r.indexer.catchUp();
    const dir = mkdtempSync(join(tmpdir(), 'obiba-archive-'));
    const archive = new Archive(db, new FileMirror(dir), 'token');
    const sealed = await archive.seal(T0 + 3 * DAY);
    expect(sealed.map((d) => [d.day, d.eventCount])).toEqual([
      ['2026-11-01', 2],
      ['2026-11-02', 0],
      ['2026-11-03', 1],
    ]);
    expect(sealed[1]!.prevHash).toBe(sealed[0]!.chainHash);
    expect(await archive.verify()).toEqual([]);
    expect(await archive.seal(T0 + 3 * DAY)).toEqual([]);
  });

  test('a mirror write that finishes before a restart can be retried before committing the seal', async () => {
    const r = rig();
    days(r);
    await r.indexer.catchUp();
    const mirror = new FileMirror(mkdtempSync(join(tmpdir(), 'obiba-archive-')));
    const interrupted = new Archive(db, {
      get: (stream, day) => mirror.get(stream, day),
      async put(stream, head, lines) {
        await mirror.put(stream, head, lines);
        throw new Error('writer stopped after mirror write');
      },
    }, 'token');
    await expect(interrupted.seal(T0 + DAY)).rejects.toThrow('writer stopped after mirror write');
    expect((await db.query('SELECT day FROM archive_days')).rowCount).toBe(0);
    expect(await mirror.get('token', '2026-11-01')).toBeDefined();
    const archive = new Archive(db, mirror, 'token');
    expect(await archive.seal(T0 + DAY)).toHaveLength(1);
    expect(await archive.verify()).toEqual([]);
  });

  test('a tampered database event is detected', async () => {
    const r = rig();
    days(r);
    await r.indexer.catchUp();
    const archive = new Archive(db, new FileMirror(mkdtempSync(join(tmpdir(), 'obiba-archive-'))), 'token');
    await archive.seal(T0 + 3 * DAY);
    await db.query('ALTER TABLE chain_events DISABLE TRIGGER chain_events_no_change');
    await db.query(`UPDATE chain_events SET value = $1 WHERE id = $2`, [event(1_001, 5).value, event(1_001, 0).id]);
    await db.query('ALTER TABLE chain_events ENABLE TRIGGER chain_events_no_change');
    const problems = await archive.verify();
    expect(problems).toContain('2026-11-01: database events no longer match the seal');
    expect(problems).toContain('2026-11-01: independent copy and database events differ');
  });

  test('a tampered or missing independent copy is detected', async () => {
    const r = rig();
    days(r);
    await r.indexer.catchUp();
    const dir = mkdtempSync(join(tmpdir(), 'obiba-archive-'));
    const archive = new Archive(db, new FileMirror(dir), 'token');
    await archive.seal(T0 + 3 * DAY);
    const file = join(dir, 'token', '2026-11-03.jsonl');
    writeFileSync(file, readFileSync(file, 'utf8').replace('"tx-1050-0"', '"tx-forged"'));
    writeFileSync(join(dir, 'token', '2026-11-02.head.json.bak'), '');
    const head = join(dir, 'token', '2026-11-02.head.json');
    writeFileSync(head, readFileSync(head, 'utf8').replace(/"chainHash": "[0-9a-f]+"/, `"chainHash": "${'f'.repeat(64)}"`));
    unlinkSync(join(dir, 'token', '2026-11-01.head.json'));
    const problems = await archive.verify();
    expect(problems).toContain('2026-11-03: independent copy events no longer match its seal');
    expect(problems).toContain('2026-11-02: independent copy holds a different seal');
    expect(problems).toContain('2026-11-01: missing from the independent copy');
  });

  test('a rewritten seal breaks the chain', async () => {
    const r = rig();
    days(r);
    await r.indexer.catchUp();
    const archive = new Archive(db, new FileMirror(mkdtempSync(join(tmpdir(), 'obiba-archive-'))), 'token');
    await archive.seal(T0 + 3 * DAY);
    await db.query(`UPDATE archive_days SET chain_hash = $1 WHERE day = '2026-11-01'`, ['a'.repeat(64)]);
    const problems = await archive.verify();
    expect(problems).toContain('2026-11-01: database seal does not hash correctly');
    expect(problems).toContain('2026-11-02: chain link broken in the database');
  });
});
