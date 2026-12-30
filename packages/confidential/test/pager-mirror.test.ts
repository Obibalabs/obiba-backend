import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { nativePostgres, type Server as Database } from '../../db/test/harness';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Keypair, nativeToScVal } from '@stellar/stellar-sdk';
import { Pool } from 'pg';
import { MemorySink, NtfySink, type Alert } from '../src/alerts';
import { Archive, GcsMirror } from '../src/archive';
import { Indexer } from '../src/indexer';
import type { ChainEvent } from '../src/rpc';
import { SCHEMA } from '../src/schema';
import { FakeChain, FakeRpc } from './fakes';

const TOKEN = 'CTOKEN';
const DAY = 86_400;
const T0 = Date.parse('2026-11-01T00:00:00Z') / 1000;
const TOPIC = 'obiba-test-0123456789abcdefghijklmnopqrstuv';
const USER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 5)).publicKey();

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

async function wipe(): Promise<void> {
  await db.query('ALTER TABLE chain_events DISABLE TRIGGER chain_events_no_change');
  await db.query('TRUNCATE chain_events, index_cursor, archive_days');
  await db.query('ALTER TABLE chain_events ENABLE TRIGGER chain_events_no_change');
}

beforeEach(wipe);

function body(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
  });
}

async function serve(handler: (req: IncomingMessage, text: string) => { status: number; body?: string }): Promise<{ server: Server; base: string }> {
  const server = createServer(async (req, res) => {
    const out = handler(req, await body(req));
    res.writeHead(out.status);
    res.end(out.body ?? '');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

function fakeGcs() {
  const objects = new Map<string, string>();
  const requests: string[] = [];
  return {
    objects,
    requests,
    handler: (req: IncomingMessage, text: string) => {
      const url = new URL(req.url!, 'http://x');
      requests.push(`${req.method} ${req.headers.authorization}`);
      if (req.headers.authorization !== 'Bearer t0ken') return { status: 401 };
      if (req.method === 'POST' && url.pathname === '/upload/storage/v1/b/obiba-archive/o') {
        const name = url.searchParams.get('name')!;
        if (url.searchParams.get('ifGenerationMatch') !== '0') return { status: 400 };
        if (objects.has(name)) return { status: 412 };
        objects.set(name, text);
        return { status: 200, body: '{}' };
      }
      const m = url.pathname.match(/^\/storage\/v1\/b\/obiba-archive\/o\/(.+)$/);
      if (req.method === 'GET' && m && url.searchParams.get('alt') === 'media') {
        const value = objects.get(decodeURIComponent(m[1]!));
        return value === undefined ? { status: 404 } : { status: 200, body: value };
      }
      return { status: 400 };
    },
  };
}

function event(ledger: number, n: number, closedAt: number): ChainEvent {
  return {
    id: `${String(ledger).padStart(19, '0')}-${String(n).padStart(10, '0')}`,
    ledger,
    contract: TOKEN,
    topics: [nativeToScVal('deposit', { type: 'symbol' }).toXDR('base64')],
    value: nativeToScVal({ amount: BigInt(100 + n) }, { type: { amount: ['symbol', 'i128'] } }).toXDR('base64'),
    txHash: `tx-${ledger}-${n}`,
    closedAt,
  };
}

function indexed(chain: FakeChain) {
  return new Indexer(db, new FakeRpc('rpc-a', chain), new FakeRpc('rpc-b', chain), new MemorySink(), {
    stream: 'token', contracts: [TOKEN], startLedger: 1_000, batchLedgers: 25, safetyLag: 0, now: () => T0,
  });
}

describe('ntfy pager sink', () => {
  test('a page posts the rule, priority and aggregate metrics only', async () => {
    const seen: { headers: IncomingMessage['headers']; path: string; text: string }[] = [];
    const { server, base } = await serve((req, text) => {
      seen.push({ headers: req.headers, path: req.url!, text });
      return { status: 200 };
    });
    try {
      const alert: Alert = { rule: 'solvency_mismatch', severity: 'page', summary: 'Pool holdings differ', metrics: { ledger: 42 }, at: T0 };
      await new NtfySink(base, TOPIC, 'secret').fire(alert);
      await new NtfySink(base, TOPIC).fire({ ...alert, rule: 'indexer_lag', severity: 'warn' });
      expect(seen[0]!.path).toBe(`/${TOPIC}`);
      expect(seen[0]!.headers.title).toBe('PAGE solvency_mismatch');
      expect(seen[0]!.headers.priority).toBe('5');
      expect(seen[0]!.headers.authorization).toBe('Bearer secret');
      expect(seen[0]!.text).toBe('Pool holdings differ\nledger: 42\nat: 2026-11-01T00:00:00.000Z');
      expect(seen[1]!.headers.priority).toBe('3');
      expect(seen[1]!.headers.authorization).toBeUndefined();
      for (const s of seen) expect(JSON.stringify(s)).not.toContain(USER);
    } finally {
      server.close();
    }
  });

  test('a rejected post throws so the fanout can report it', async () => {
    const { server, base } = await serve(() => ({ status: 429 }));
    try {
      await expect(new NtfySink(base, TOPIC).fire({ rule: 'r', severity: 'page', summary: 's', metrics: {}, at: T0 })).rejects.toThrow('ntfy returned 429');
    } finally {
      server.close();
    }
  });

  test('a short or guessable topic and plain HTTP to a remote host are refused', () => {
    expect(() => new NtfySink('https://ntfy.sh', 'alerts')).toThrow('ntfy topic');
    expect(() => new NtfySink('http://ntfy.sh', TOPIC)).toThrow('HTTPS');
  });
});

describe('off-host mirror and restore drill', () => {
  async function sealed() {
    const gcs = fakeGcs();
    const { server, base } = await serve(gcs.handler);
    const mirror = new GcsMirror('obiba-archive', async () => 't0ken', 'testnet/', base);
    const chain = new FakeChain();
    chain.ledger = 1_100;
    chain.events = [event(1_001, 0, T0 + 100), event(1_002, 0, T0 + 200), event(1_050, 0, T0 + 2 * DAY + 50)];
    await indexed(chain).catchUp();
    const archive = new Archive(db, mirror, 'token');
    const heads = await archive.seal(T0 + 3 * DAY);
    return { gcs, server, mirror, chain, archive, heads };
  }

  test('sealed days land in the bucket write-once and verify against it', async () => {
    const s = await sealed();
    try {
      expect([...s.gcs.objects.keys()].sort()).toEqual([
        'testnet/token/2026-11-01.head.json', 'testnet/token/2026-11-01.jsonl',
        'testnet/token/2026-11-02.head.json', 'testnet/token/2026-11-02.jsonl',
        'testnet/token/2026-11-03.head.json', 'testnet/token/2026-11-03.jsonl',
      ]);
      expect(await s.archive.verify()).toEqual([]);
      await s.mirror.put('token', s.heads[0]!, (await s.mirror.get('token', '2026-11-01'))!.lines);
      await expect(s.mirror.put('token', { ...s.heads[0]!, eventCount: 9 }, [])).rejects.toThrow('mirror already holds different archive data');
      expect(s.gcs.requests.every((r) => r.endsWith('Bearer t0ken'))).toBe(true);
    } finally {
      s.server.close();
    }
  });

  test('after losing the database, a restore from the bucket verifies and indexing resumes without a gap', async () => {
    const s = await sealed();
    try {
      const before = (await db.query('SELECT id, topics, value FROM chain_events ORDER BY ledger, id')).rows;
      const head = s.heads.at(-1)!.chainHash;
      await wipe();
      const restored = await new Archive(db, s.mirror, 'token').restore('2026-11-01', head);
      expect(restored).toEqual({ days: 3, events: 3, lastLedger: 1_050, chainHash: head });
      expect((await db.query('SELECT id, topics, value FROM chain_events ORDER BY ledger, id')).rows).toEqual(before);
      expect(await new Archive(db, s.mirror, 'token').verify()).toEqual([]);
      s.chain.events.push(event(1_120, 0, T0 + 3 * DAY + 10));
      s.chain.ledger = 1_130;
      const indexer = indexed(s.chain);
      await indexer.catchUp();
      expect(await indexer.cursor()).toBe(1_130);
      expect((await db.query('SELECT count(*)::int AS n FROM chain_events')).rows[0].n).toBe(4);
      expect(await new Archive(db, s.mirror, 'token').seal(T0 + 4 * DAY)).toHaveLength(1);
    } finally {
      s.server.close();
    }
  });

  test('a tampered, truncated or reordered mirror is refused and nothing is restored', async () => {
    const s = await sealed();
    try {
      const head = s.heads.at(-1)!.chainHash;
      await wipe();
      const key = 'testnet/token/2026-11-01.jsonl';
      const original = s.gcs.objects.get(key)!;
      s.gcs.objects.set(key, original.replace('"tx-1001-0"', '"tx-9999-0"'));
      await expect(new Archive(db, s.mirror, 'token').restore('2026-11-01')).rejects.toThrow('2026-11-01: mirror events do not match their seal');
      s.gcs.objects.set(key, original);
      const last = 'testnet/token/2026-11-03.head.json';
      const tail = s.gcs.objects.get(last)!;
      s.gcs.objects.delete(last);
      await expect(new Archive(db, s.mirror, 'token').restore('2026-11-01', head)).rejects.toThrow('mirror ends before the expected seal');
      s.gcs.objects.set(last, tail);
      const middle = 'testnet/token/2026-11-02.head.json';
      const m = JSON.parse(s.gcs.objects.get(middle)!);
      s.gcs.objects.set(middle, JSON.stringify({ ...m, prevHash: '0'.repeat(64) }));
      await expect(new Archive(db, s.mirror, 'token').restore('2026-11-01')).rejects.toThrow('2026-11-02: mirror chain link broken');
      expect((await db.query('SELECT (SELECT count(*) FROM chain_events)::int + (SELECT count(*) FROM archive_days)::int + (SELECT count(*) FROM index_cursor)::int AS n')).rows[0].n).toBe(0);
    } finally {
      s.server.close();
    }
  });

  test('a restore never writes over a stream that still has data', async () => {
    const s = await sealed();
    try {
      await expect(new Archive(db, s.mirror, 'token').restore('2026-11-01')).rejects.toThrow('restore needs an empty stream');
    } finally {
      s.server.close();
    }
  });
});
