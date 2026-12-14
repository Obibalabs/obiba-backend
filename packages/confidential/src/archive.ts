import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Pool } from 'pg';

const GENESIS = '0'.repeat(64);
const DAY = 86_400;

export interface DayHead {
  day: string;
  eventCount: number;
  eventsHash: string;
  prevHash: string;
  chainHash: string;
}

export interface ArchiveMirror {
  put(stream: string, head: DayHead, lines: string[]): Promise<void>;
  get(stream: string, day: string): Promise<{ head: DayHead; lines: string[] } | undefined>;
}

export class FileMirror implements ArchiveMirror {
  constructor(private readonly dir: string) {}

  private writeOnce(base: string, path: string, value: string): void {
    if (existsSync(path)) {
      if (readFileSync(path, 'utf8') !== value) throw new Error('mirror already holds different archive data');
      return;
    }
    const temp = mkdtempSync(join(base, '.archive-'));
    const file = join(temp, 'pending');
    try {
      writeFileSync(file, value, { mode: 0o600 });
      linkSync(file, path);
    } finally {
      rmSync(temp, { recursive: true });
    }
  }

  async put(stream: string, head: DayHead, lines: string[]): Promise<void> {
    const base = join(this.dir, stream);
    mkdirSync(base, { recursive: true, mode: 0o700 });
    const events = join(base, `${head.day}.jsonl`);
    const headPath = join(base, `${head.day}.head.json`);
    this.writeOnce(base, events, lines.join('\n') + (lines.length ? '\n' : ''));
    this.writeOnce(base, headPath, JSON.stringify(head, null, 2) + '\n');
  }

  async get(stream: string, day: string): Promise<{ head: DayHead; lines: string[] } | undefined> {
    const base = join(this.dir, stream);
    const headPath = join(base, `${day}.head.json`);
    const events = join(base, `${day}.jsonl`);
    if (!existsSync(headPath) || !existsSync(events)) return undefined;
    const text = readFileSync(events, 'utf8');
    return { head: JSON.parse(readFileSync(headPath, 'utf8')) as DayHead, lines: text.split('\n').filter(Boolean) };
  }
}

export type AccessToken = () => Promise<string>;

export function metadataToken(): AccessToken {
  return async () => {
    const res = await fetch('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', {
      headers: { 'metadata-flavor': 'Google' },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) throw new Error(`metadata token returned ${res.status}`);
    return ((await res.json()) as { access_token: string }).access_token;
  };
}

export class GcsMirror implements ArchiveMirror {
  constructor(private readonly bucket: string, private readonly token: AccessToken, private readonly prefix = '', private readonly base = 'https://storage.googleapis.com') {
    if (!/^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/.test(bucket)) throw new Error('invalid bucket name');
  }

  private name(stream: string, file: string): string {
    return `${this.prefix}${stream}/${file}`;
  }

  private async request(url: string, init: RequestInit): Promise<Response> {
    return fetch(url, {
      ...init,
      headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${await this.token()}` },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  }

  private async read(name: string): Promise<string | undefined> {
    const res = await this.request(`${this.base}/storage/v1/b/${this.bucket}/o/${encodeURIComponent(name)}?alt=media`, { method: 'GET' });
    if (res.status === 404) return undefined;
    if (!res.ok) throw new Error(`mirror read returned ${res.status}`);
    return res.text();
  }

  private async writeOnce(name: string, value: string): Promise<void> {
    const url = `${this.base}/upload/storage/v1/b/${this.bucket}/o?uploadType=media&ifGenerationMatch=0&name=${encodeURIComponent(name)}`;
    const res = await this.request(url, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: value });
    if (res.status === 412) {
      if ((await this.read(name)) !== value) throw new Error('mirror already holds different archive data');
      return;
    }
    if (!res.ok) throw new Error(`mirror write returned ${res.status}`);
  }

  async put(stream: string, head: DayHead, lines: string[]): Promise<void> {
    await this.writeOnce(this.name(stream, `${head.day}.jsonl`), lines.join('\n') + (lines.length ? '\n' : ''));
    await this.writeOnce(this.name(stream, `${head.day}.head.json`), JSON.stringify(head, null, 2) + '\n');
  }

  async get(stream: string, day: string): Promise<{ head: DayHead; lines: string[] } | undefined> {
    const head = await this.read(this.name(stream, `${day}.head.json`));
    const events = await this.read(this.name(stream, `${day}.jsonl`));
    if (head === undefined || events === undefined) return undefined;
    return { head: JSON.parse(head) as DayHead, lines: events.split('\n').filter(Boolean) };
  }
}

function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function eventsHash(lines: string[]): string {
  return sha(lines.join('\n'));
}

export function chainHash(prev: string, day: string, events: string, count: number): string {
  return sha(`${prev}|${day}|${events}|${count}`);
}

function dayOf(seconds: number): string {
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

function startOf(day: string): number {
  return Date.parse(`${day}T00:00:00Z`) / 1000;
}

export class Archive {
  constructor(private readonly db: Pool, private readonly mirror: ArchiveMirror, private readonly stream: string) {}

  private async lines(day: string): Promise<string[]> {
    const from = startOf(day);
    const { rows } = await this.db.query(
      `SELECT id, ledger, contract, topics, value, tx_hash, closed_at FROM chain_events
       WHERE stream = $1 AND closed_at >= $2 AND closed_at < $3 ORDER BY ledger, id`,
      [this.stream, from, from + DAY],
    );
    return rows.map((r) => JSON.stringify([r.id, Number(r.ledger), r.contract, r.topics, r.value, r.tx_hash, Number(r.closed_at)]));
  }

  private async lastSealed(): Promise<DayHead | undefined> {
    const { rows } = await this.db.query("SELECT *, to_char(day, 'YYYY-MM-DD') AS day_text FROM archive_days WHERE stream = $1 ORDER BY day DESC LIMIT 1", [this.stream]);
    const r = rows[0];
    if (!r) return undefined;
    return { day: r.day_text, eventCount: r.event_count, eventsHash: r.events_hash, prevHash: r.prev_hash, chainHash: r.chain_hash };
  }

  async seal(completeBefore: number, firstDay?: string): Promise<DayHead[]> {
    const sealed: DayHead[] = [];
    const last = await this.lastSealed();
    let day: string;
    let prev: string;
    if (last) {
      day = dayOf(startOf(last.day) + DAY);
      prev = last.chainHash;
    } else {
      const { rows } = await this.db.query('SELECT min(closed_at) AS t FROM chain_events WHERE stream = $1', [this.stream]);
      if (!firstDay && rows[0].t === null) return sealed;
      day = firstDay ?? dayOf(Number(rows[0].t));
      prev = GENESIS;
    }
    while (startOf(day) + DAY <= completeBefore) {
      const lines = await this.lines(day);
      const events = eventsHash(lines);
      const head: DayHead = { day, eventCount: lines.length, eventsHash: events, prevHash: prev, chainHash: chainHash(prev, day, events, lines.length) };
      const ledgers = await this.db.query(
        'SELECT coalesce(min(ledger), 0) AS a, coalesce(max(ledger), 0) AS b FROM chain_events WHERE stream = $1 AND closed_at >= $2 AND closed_at < $3',
        [this.stream, startOf(day), startOf(day) + DAY],
      );
      await this.mirror.put(this.stream, head, lines);
      await this.db.query(
        `INSERT INTO archive_days (stream, day, first_ledger, last_ledger, event_count, events_hash, prev_hash, chain_hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [this.stream, day, ledgers.rows[0].a, ledgers.rows[0].b, head.eventCount, head.eventsHash, head.prevHash, head.chainHash],
      );
      sealed.push(head);
      prev = head.chainHash;
      day = dayOf(startOf(day) + DAY);
    }
    return sealed;
  }

  async restore(firstDay: string, expectedChainHash?: string): Promise<{ days: number; events: number; lastLedger: number; chainHash: string }> {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`confidential:restore:${this.stream}`]);
      const existing = await client.query(
        `SELECT (SELECT count(*) FROM chain_events WHERE stream = $1)::int + (SELECT count(*) FROM archive_days WHERE stream = $1)::int
           + (SELECT count(*) FROM index_cursor WHERE stream = $1)::int AS n`,
        [this.stream],
      );
      if (existing.rows[0].n !== 0) throw new Error('restore needs an empty stream');
      let day = firstDay;
      let prev = GENESIS;
      let days = 0;
      let events = 0;
      let lastLedger = 0;
      for (;;) {
        const copy = await this.mirror.get(this.stream, day);
        if (!copy) break;
        const { head, lines } = copy;
        if (head.day !== day || head.prevHash !== prev) throw new Error(`${day}: mirror chain link broken`);
        if (eventsHash(lines) !== head.eventsHash || lines.length !== head.eventCount) throw new Error(`${day}: mirror events do not match their seal`);
        if (chainHash(head.prevHash, head.day, head.eventsHash, head.eventCount) !== head.chainHash) throw new Error(`${day}: mirror seal does not hash correctly`);
        let first = 0;
        let last = 0;
        let previous: [number, string] | undefined;
        for (const line of lines) {
          const [id, ledger, contract, topics, value, txHash, closedAt] = JSON.parse(line) as [string, number, string, string[], string, string, number];
          if (closedAt < startOf(day) || closedAt >= startOf(day) + DAY) throw new Error(`${day}: mirror event outside its day`);
          if (previous && (ledger < previous[0] || (ledger === previous[0] && id <= previous[1]))) throw new Error(`${day}: mirror events out of order`);
          previous = [ledger, id];
          await client.query(
            `INSERT INTO chain_events (id, stream, ledger, contract, topics, value, tx_hash, closed_at, source)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'mirror')`,
            [id, this.stream, ledger, contract, JSON.stringify(topics), value, txHash, closedAt],
          );
          first = first || ledger;
          last = ledger;
        }
        await client.query(
          `INSERT INTO archive_days (stream, day, first_ledger, last_ledger, event_count, events_hash, prev_hash, chain_hash)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [this.stream, day, first, last, head.eventCount, head.eventsHash, head.prevHash, head.chainHash],
        );
        days += 1;
        events += lines.length;
        lastLedger = Math.max(lastLedger, last);
        prev = head.chainHash;
        day = dayOf(startOf(day) + DAY);
      }
      if (days === 0) throw new Error('mirror holds no archive for the first day');
      if (expectedChainHash !== undefined && prev !== expectedChainHash) throw new Error('mirror ends before the expected seal');
      if (lastLedger > 0) {
        await client.query('INSERT INTO index_cursor (stream, ledger) VALUES ($1, $2)', [this.stream, lastLedger]);
      }
      await client.query('COMMIT');
      return { days, events, lastLedger, chainHash: prev };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async verify(): Promise<string[]> {
    const problems: string[] = [];
    const { rows } = await this.db.query("SELECT *, to_char(day, 'YYYY-MM-DD') AS day_text FROM archive_days WHERE stream = $1 ORDER BY day", [this.stream]);
    let prev = GENESIS;
    for (const r of rows) {
      const day: string = r.day_text;
      const lines = await this.lines(day);
      const events = eventsHash(lines);
      if (r.prev_hash !== prev) problems.push(`${day}: chain link broken in the database`);
      if (events !== r.events_hash || lines.length !== r.event_count) problems.push(`${day}: database events no longer match the seal`);
      const expected = chainHash(r.prev_hash, day, r.events_hash, r.event_count);
      if (expected !== r.chain_hash) problems.push(`${day}: database seal does not hash correctly`);
      const copy = await this.mirror.get(this.stream, day);
      if (!copy) {
        problems.push(`${day}: missing from the independent copy`);
      } else {
        const { head, lines: mirrored } = copy;
        const mirroredHash = eventsHash(mirrored);
        if (head.day !== day || head.chainHash !== r.chain_hash || chainHash(head.prevHash, head.day, head.eventsHash, head.eventCount) !== head.chainHash) {
          problems.push(`${day}: independent copy holds a different seal`);
        }
        if (mirroredHash !== head.eventsHash || mirrored.length !== head.eventCount) problems.push(`${day}: independent copy events no longer match its seal`);
        if (mirroredHash !== events) problems.push(`${day}: independent copy and database events differ`);
      }
      prev = r.chain_hash;
    }
    return problems;
  }
}
