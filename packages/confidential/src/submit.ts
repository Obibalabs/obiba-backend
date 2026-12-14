import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { StrKey, xdr } from '@stellar/stellar-sdk';
import { RelayRejected, type Relayer } from './relayer';
import type { InvocationRequest } from './soroban';

const MAX_BODY = 256 * 1024;

class InvalidBody extends Error {
  constructor(readonly status: number) {
    super('invalid submit body');
  }
}

async function readRequest(req: IncomingMessage): Promise<{ operationId: string; invocation: InvocationRequest }> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_BODY) throw new InvalidBody(413);
    chunks.push(bytes);
  }

  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    const { operationId } = body;
    if (typeof operationId !== 'string') throw new InvalidBody(400);
    return { operationId, invocation: parseInvocation(body) };
  } catch {
    throw new InvalidBody(400);
  }
}

export function parseInvocation(body: Record<string, unknown>): InvocationRequest {
  const { contract, fn, args, auth } = body;
  if (typeof contract !== 'string' || !StrKey.isValidContract(contract)
      || typeof fn !== 'string' || !/^[A-Za-z0-9_]{1,32}$/.test(fn)
      || !Array.isArray(args) || !Array.isArray(auth) || auth.length === 0) throw new RelayRejected('malformed invocation');
  try {
    for (const arg of args) {
      if (typeof arg !== 'string') throw new Error('arg');
      xdr.ScVal.fromXDR(arg, 'base64');
    }
    for (const value of auth) {
      if (typeof value !== 'string') throw new Error('auth');
      const credential = xdr.SorobanAuthorizationEntry.fromXDR(value, 'base64').credentials;
      if ((credential.type !== 'sorobanCredentialsAddress' && credential.type !== 'sorobanCredentialsAddressV2')
          || credential.value.signature.type === 'scvVoid') throw new Error('auth');
    }
  } catch {
    throw new RelayRejected('malformed invocation');
  }
  return { contract, fn, args: args as string[], auth: auth as string[] };
}

function send(res: ServerResponse, status: number, body: object): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', connection: 'close' });
  res.end(JSON.stringify(body));
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

export function submitServer(relayer: Relayer, bearer: string) {
  const expected = digest(`Bearer ${bearer}`);
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 5_000 }, async (req, res) => {
    if (req.url !== '/submit') return send(res, 404, { error: 'not_found' });
    if (req.method !== 'POST') return send(res, 405, { error: 'method_not_allowed' });
    if (!timingSafeEqual(expected, digest(req.headers.authorization ?? ''))) return send(res, 401, { error: 'unauthorized' });
    if (req.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') return send(res, 415, { error: 'json_required' });
    if (Number(req.headers['content-length']) > MAX_BODY) return send(res, 413, { error: 'request_too_large' });

    try {
      const { operationId, invocation } = await readRequest(req);
      const job = await relayer.submit(operationId, invocation);
      send(res, 202, { state: job.state, transactionHash: job.txHash });
    } catch (error) {
      if (error instanceof InvalidBody) return send(res, error.status, { error: 'invalid_request' });
      if (error instanceof RelayRejected) return send(res, 422, { error: 'submission_rejected' });
      send(res, 503, { error: 'submission_unavailable' });
    }
  });
  server.maxConnections = 32;
  return server;
}
