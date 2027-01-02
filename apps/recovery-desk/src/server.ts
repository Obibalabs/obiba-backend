import { createHash, timingSafeEqual } from 'node:crypto';
import type { PasskeyResponse, SignedDecision, StaffDecision } from '@obiba/domain';
import { STAFF_FILES } from './staff-page';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Refused, type RecoveryDeskService, type Refusal } from './desk';

const LIMIT = 16_384;
const PER_MINUTE = 60;
const STATUS: Record<Refusal, number> = {
  bad_request: 400,
  not_found: 404,
  not_ready: 409,
  not_approved: 403,
  account_changed: 409,
  too_many: 429,
  blocked: 403,
  same_person: 409,
  wrong_code: 409,
  log_mismatch: 409,
  unavailable: 503,
};

export interface ServerOptions {
  origins: string[];
  consoleToken: string;
  trustProxy: boolean;
}

async function json(req: IncomingMessage): Promise<Record<string, never>> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of req) {
    size += (part as Buffer).length;
    if (size > LIMIT) throw new Refused('bad_request');
    parts.push(part as Buffer);
  }
  try {
    const v: unknown = JSON.parse(Buffer.concat(parts).toString() || '{}');
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('shape');
    return v as Record<string, never>;
  } catch {
    throw new Refused('bad_request');
  }
}

const text = (v: unknown, max = 256): string => {
  if (typeof v !== 'string' || v.length === 0 || v.length > max) throw new Refused('bad_request');
  return v;
};

const signed = (v: unknown): SignedDecision => {
  const s = v as SignedDecision | null;
  if (!s || typeof s !== 'object' || !s.decision || !s.approval) throw new Refused('bad_request');
  return s;
};

const tapped = (v: unknown): PasskeyResponse => {
  const r = v as PasskeyResponse | null;
  return { authenticatorData: text(r?.authenticatorData, 2048), clientDataJSON: text(r?.clientDataJSON, 4096), signature: text(r?.signature, 256) };
};

export function deskServer(service: RecoveryDeskService, opts: ServerOptions): Server {
  const seen = new Map<string, { at: number; n: number }>();
  const fromConsole = (req: IncomingMessage) => {
    const digest = (s: string) => createHash('sha256').update(s).digest();
    if (!timingSafeEqual(digest(req.headers.authorization ?? ''), digest(`Bearer ${opts.consoleToken}`))) throw new Refused('not_found');
  };
  const throttle = (req: IncomingMessage) => {
    const forwarded = opts.trustProxy ? String(req.headers['x-forwarded-for'] ?? '').split(',').pop()!.trim() : '';
    const who = forwarded || (req.socket.remoteAddress ?? '');
    const minute = Math.floor(Date.now() / 60_000);
    if (seen.size > 10_000) seen.clear();
    const s = seen.get(who);
    const n = s?.at === minute ? s.n + 1 : 1;
    seen.set(who, { at: minute, n });
    if (n > PER_MINUTE) throw new Refused('too_many');
  };

  const route = async (req: IncomingMessage): Promise<unknown> => {
    const { pathname: path, searchParams } = new URL(req.url ?? '/', 'http://localhost');
    const at = `${req.method} ${path}`;
    if (at === 'GET /healthz') return { status: 'ok' };
    if (at === 'GET /v1/identity') return service.identity();
    const account = /^\/v1\/enrolments\/([a-z0-9._-]{2,64})(\/settle)?$/.exec(path);
    const internal = /^\/v1\/(cases|heads|log)(?:\/([0-9a-f-]{36})(?:\/(support|stop|clear|cancel|remind))?)?$/.exec(path);
    if (internal) fromConsole(req);
    else throttle(req);
    if (req.method === 'GET') {
      if (account && !account[2]) return service.attest(account[1]!, searchParams.get('hash') ?? undefined);
      if (internal?.[1] === 'cases' && internal[2] && !internal[3]) return service.view(internal[2]);
      if (path === '/v1/heads') return service.heads();
      if (path === '/v1/log') return service.audit();
      throw new Refused('not_found');
    }
    if (req.method !== 'POST') throw new Refused('not_found');
    const b = (await json(req)) as Record<string, unknown>;
    if (internal) {
      const [, kind, id, action] = internal;
      if (kind === 'heads' && !id) {
        await service.anchor(text(b.seq, 18), text(b.hash, 64));
        return { ok: true };
      }
      if (kind !== 'cases') throw new Refused('not_found');
      if (!id) return service.open({ caseId: text(b.caseId, 36), account: text(b.account, 64), newKey: text(b.newKey, 44) });
      switch (action) {
        case 'support':
          await service.supported(id, signed(b.support));
          break;
        case 'cancel':
          return service.cancel(id);
        case 'clear':
          await service.clear(id, signed(b.own));
          break;
        case 'stop':
          await service.stopCase(id);
          break;
        case 'remind':
          await service.remind(id);
          break;
        default:
          throw new Refused('not_found');
      }
      return { ok: true };
    }
    if (account?.[2]) return service.settle(account[1]!, b.attestations as never);
    switch (path) {
      case '/v1/enrolments':
        if (!b.statement || !b.box) throw new Refused('bad_request');
        return service.enrol(b.statement as never, b.box as never, (b.proof ?? {}) as never);
      case '/staff/challenge':
        return service.openChallenge(text(b.id, 36));
      case '/staff/open':
        return service.openForStaff(text(b.id, 36), Number(b.issuedAt), tapped(b.response));
      case '/staff/prepare':
        return service.prepareDecision(text(b.token, 1024), typeof b.code === 'string' ? b.code.slice(0, 40) : '');
      case '/staff/decide':
        if (!b.decision || typeof b.decision !== 'object') throw new Refused('bad_request');
        await service.decide(text(b.token, 1024), b.decision as StaffDecision, tapped(b.response));
        return { ok: true };
      case '/v1/stop':
        await service.stop(text(b.token, 120));
        return { ok: true };
      case '/v1/savings':
        if (!/^0x[0-9a-f]{1,64}$/.test(text(b.savings, 66))) throw new Refused('bad_request');
        return service.savings({ account: text(b.account, 64), newKey: text(b.newKey, 44), savings: b.savings as string });
      case '/v1/treasury':
        return service.treasury({ account: text(b.account, 64), newKey: text(b.newKey, 44), oldKey: text(b.oldKey, 44), business: text(b.business, 32), expiresAtNs: text(b.expiresAtNs, 20) });
      case '/v1/releases':
        if (!b.release || !b.approval) throw new Refused('bad_request');
        return service.release(b.release as never, b.approval as never);
      default:
        throw new Refused('not_found');
    }
  };

  return createServer((req: IncomingMessage, res: ServerResponse) => {
    const origin = req.headers.origin;
    if (origin && opts.origins.includes(origin)) {
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('vary', 'origin');
      res.setHeader('access-control-allow-headers', 'content-type');
      res.setHeader('access-control-allow-methods', 'GET, POST');
    }
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }
    const file = req.method === 'GET' ? STAFF_FILES[new URL(req.url ?? '/', 'http://localhost').pathname] : undefined;
    if (file) {
      res.setHeader('content-security-policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
      res.setHeader('referrer-policy', 'no-referrer');
      res.setHeader('strict-transport-security', 'max-age=31536000');
      res.writeHead(200, { 'content-type': file.type }).end(file.body);
      return;
    }
    route(req).then(
      (body) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body)),
      (err: unknown) => {
        const reason: Refusal | 'error' = err instanceof Refused ? err.reason : err instanceof TypeError ? 'bad_request' : 'error';
        if (reason === 'error') process.stderr.write(`request failed: ${err instanceof Error ? err.name : 'unknown'}\n`);
        res.writeHead(reason === 'error' ? 500 : STATUS[reason], { 'content-type': 'application/json' }).end(JSON.stringify({ reason }));
      },
    );
  });
}
