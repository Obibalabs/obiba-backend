import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { SignerRefused, type SignerRefusal } from './verify';
import type { TreasurySignerService } from './signer';

const LIMIT = 1_048_576;
const STATUS: Record<SignerRefusal, number> = {
  bad_request: 400,
  not_found: 404,
  chain_mismatch: 409,
  treasury_paused: 409,
  order_not_active: 409,
  run_not_funded: 409,
  bad_payroll: 400,
  bad_quote: 400,
  bad_payload: 400,
  fee_too_high: 409,
  already_signed: 409,
  budget_exceeded: 409,
  unavailable: 503,
};

export interface ServerOptions {
  token: string;
  readToken?: string;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of req) {
    size += (part as Buffer).length;
    if (size > LIMIT) throw new SignerRefused('bad_request');
    parts.push(part as Buffer);
  }
  try {
    const v: unknown = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}');
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('shape');
    return v as Record<string, unknown>;
  } catch {
    throw new SignerRefused('bad_request');
  }
}

const str = (v: unknown, max = 65_536): string => {
  if (typeof v !== 'string' || v.length === 0 || v.length > max) throw new SignerRefused('bad_request');
  return v;
};

const int = (v: unknown): number => {
  if (typeof v !== 'number' || !Number.isInteger(v)) throw new SignerRefused('bad_request');
  return v;
};

export function signerServer(service: TreasurySignerService, opts: ServerOptions): Server {
  const digest = (s: string) => createHash('sha256').update(s).digest();
  const expected = digest(`Bearer ${opts.token}`);
  const reader = opts.readToken ? digest(`Bearer ${opts.readToken}`) : null;
  const requireAuth = (req: IncomingMessage, path: string) => {
    const given = digest(req.headers.authorization ?? '');
    if (timingSafeEqual(given, expected)) return;
    if (reader && req.method === 'GET' && path === '/v1/accounts' && timingSafeEqual(given, reader)) return;
    throw new SignerRefused('not_found');
  };

  const route = async (req: IncomingMessage): Promise<unknown> => {
    const { pathname: path, searchParams } = new URL(req.url ?? '/', 'http://localhost');
    if (req.method === 'GET' && path === '/healthz') return { status: 'ok' };
    requireAuth(req, path);
    if (req.method === 'GET') {
      if (path === '/v1/identity') return service.identity();
      if (path === '/v1/log') return service.audit();
      if (path === '/v1/accounts') {
        const count = Number(searchParams.get('count'));
        return service.accounts(str(searchParams.get('business'), 32), str(searchParams.get('order_id'), 32), count);
      }
      throw new SignerRefused('not_found');
    }
    if (req.method !== 'POST') throw new SignerRefused('not_found');
    const b = await readJson(req);
    switch (path) {
      case '/v1/sign/auth':
        return service.signAuth({
          business: str(b.business, 32),
          orderId: str(b.orderId, 32),
          run: int(b.run),
          payload: str(b.payload, 8192),
        });
      case '/v1/sign/shield':
        return service.signShield({
          business: str(b.business, 32),
          order: b.order as never,
          salt: str(b.salt, 64),
          lines: b.lines as never,
          run: int(b.run),
          quote: b.quote as never,
          payload: str(b.payload, 8192),
        });
      case '/v1/sign/line':
        return service.signLine({
          business: str(b.business, 32),
          order: b.order as never,
          salt: str(b.salt, 64),
          lines: b.lines as never,
          run: int(b.run),
          index: int(b.index),
          quote: b.quote as never,
          payload: str(b.payload, 8192),
        });
      case '/v1/sign/return':
        return service.signReturn({
          business: str(b.business, 32),
          order: b.order as never,
          salt: str(b.salt, 64),
          lines: b.lines as never,
          run: int(b.run),
          amount: str(b.amount, 40),
          quote: b.quote as never,
          payload: str(b.payload, 8192),
        });
      default:
        throw new SignerRefused('not_found');
    }
  };

  const reply = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  return createServer((req, res) => {
    route(req).then(
      (body) => reply(res, 200, body),
      (err: unknown) => {
        if (err instanceof SignerRefused) return reply(res, STATUS[err.reason], { error: err.reason });
        const { name, code } = err as { name?: string; code?: string };
        process.stderr.write(`${JSON.stringify({ level: 'error', path: (req.url ?? '').split('?')[0], name, code })}\n`);
        reply(res, 500, { error: 'internal_error' });
      },
    );
  });
}
