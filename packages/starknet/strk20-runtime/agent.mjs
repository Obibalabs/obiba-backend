import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import service from '../dist/index.js';
import { createStrk20SavingsRuntime } from './index.mjs';

const { createStrk20ApprovalStore, createStrk20Approvals, createStrk20KeyStore, createStrk20KmsSealer,
  createStrk20MetadataTokens, createStrk20KmsCipher, createStrk20ServiceAccountTokens, createStrk20Vault,
  strk20ServiceAccount } = service;
const MAX_BODY = 262_144;

function constantTimeEquals(a, b) {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

function reasonChain(error) {
  const parts = [];
  let current = error;
  while (current instanceof Error && parts.length < 4) {
    parts.push(current.message);
    current = current.cause;
  }
  return parts.join(' <- ').slice(0, 200) || 'failed';
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error('Invalid request');
    chunks.push(chunk);
  }
  return size ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}

export async function startStrk20Agent(options) {
  const { host = '127.0.0.1', port, token, keyTtlMs = 300_000, approvalTimeoutMs = 120_000,
    compatibility = null, logger = null, viewingKeyStoreSecret = null, viewingKeyKmsKey = null,
    viewingKeyKmsCredentials = null, keyStorePool = null, role = 'full',
    createRuntime = createStrk20SavingsRuntime, ...runtimeConfig } = options;
  if (role !== 'full' && role !== 'discovery') throw new Error('STRK20 agent role unavailable');
  if (host !== '127.0.0.1' && host !== '::1') throw new Error('STRK20 agent must stay on loopback');
  if (typeof token !== 'string' || token.length < 32) throw new Error('STRK20 agent token unavailable');
  if (viewingKeyKmsKey !== null && viewingKeyStoreSecret !== null) throw new Error('STRK20 viewing key store unavailable');
  const accessToken = viewingKeyKmsCredentials === null ? createStrk20MetadataTokens()
    : createStrk20ServiceAccountTokens(strk20ServiceAccount(await readFile(viewingKeyKmsCredentials, 'utf8')));
  const sealer = viewingKeyKmsKey === null ? viewingKeyStoreSecret
    : createStrk20KmsSealer(createStrk20KmsCipher({ keyName: viewingKeyKmsKey, accessToken }));
  const keyStoreDb = keyStorePool ?? runtimeConfig.workerPool;
  const keyStore = sealer === null || !keyStoreDb ? null : createStrk20KeyStore(keyStoreDb, sealer);
  const vault = createStrk20Vault(keyStore, keyTtlMs);
  const approvalStore = runtimeConfig.workerPool ? createStrk20ApprovalStore(runtimeConfig.workerPool) : null;
  const approvals = createStrk20Approvals(approvalTimeoutMs, approvalStore);
  const runtime = await createRuntime({
    ...runtimeConfig,
    role,
    viewingKey: async (accountAddress) => vault.resolve(accountAddress),
    passkeyApproval: (userId, challenge) => approvals.request(userId, { ...challenge, requestId: randomUUID() }),
  });
  const note = (event, detail) => logger?.info?.({ event, ...detail }, 'strk20-agent');

  const readRoutes = {
    'POST /key': async (body) => {
      if (typeof body.accountAddress !== 'string') throw new Error('Invalid request');
      await vault.seal(body.accountAddress, body.envelope ?? {}, keyTtlMs);
      note('key.sealed', { persisted: keyStore !== null });
      return { accepted: true };
    },
    'GET /keys': async () => ({ keys: vault.sealed(), persistent: keyStore !== null }),
    'POST /key/release': async (body) => {
      await vault.release(String(body.accountAddress ?? ''));
      return { released: true };
    },
    'POST /refresh': async (body) => {
      await runtime.refresh(String(body.accountId ?? ''), String(body.uid ?? ''), BigInt(body.maxPoolFee ?? 0));
      return { refreshed: true };
    },
  };

  const writeRoutes = {
    'GET /add/ready': async (_body, url) => {
      const report = compatibility ? await compatibility.report().catch(() => null) : null;
      const ready = report?.compatible === true && await runtime.addReady(url.searchParams.get('accountId') ?? '', url.searchParams.get('address') ?? '')
        .catch(() => false);
      return { ready };
    },
    'GET /approval': async (_body, url) => ({ challenge: await approvals.list(url.searchParams.get('userId') ?? '') }),
    'POST /approval': async (body) => {
      if (typeof body.userId !== 'string' || typeof body.digest !== 'string' || !Array.isArray(body.signature)) {
        throw new Error('Invalid request');
      }
      await approvals.approve(body.userId, body.digest, body.signature);
      return { accepted: true };
    },
    'POST /approval/deny': async (body) => {
      await approvals.deny(String(body.userId ?? ''));
      return { denied: true };
    },
    'POST /prepare': async (body) => {
      const intent = body.intent ?? {};
      const prepared = await runtime.prepare({
        uid: String(intent.uid ?? ''),
        accountId: String(intent.accountId ?? ''),
        requestKey: String(intent.requestKey ?? ''),
        direction: String(intent.direction ?? ''),
        amountUnits: BigInt(intent.amountUnits ?? 0),
        maxGasFee: BigInt(intent.maxGasFee ?? 0),
        maxPoolFee: BigInt(intent.maxPoolFee ?? 0),
        recipientId: intent.recipientId ?? undefined,
        destinationAddress: intent.destinationAddress ?? undefined,
      });
      return { operationId: prepared.id, state: prepared.state, notes: prepared.notes,
        expiresAt: new Date(prepared.expiresAt).toISOString() };
    },
    'POST /allowance': async (body) => runtime.approveAllowance(String(body.operationId ?? ''), String(body.userId ?? ''), String(body.asset ?? '')),
    'POST /execute': async (body) => runtime.execute(String(body.operationId ?? ''), String(body.userId ?? '')),
    'POST /register': async (body) => runtime.register(String(body.accountId ?? ''), String(body.userId ?? ''),
      { maxGasFee: BigInt(body.maxGasFee ?? 0), maxPoolFee: BigInt(body.maxPoolFee ?? 0) }),
    'POST /reconcile': async () => runtime.reconcile(),
  };

  const routes = role === 'discovery' ? readRoutes : { ...readRoutes, ...writeRoutes };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const key = `${req.method} ${url.pathname}`;
    const reply = (status, payload) => {
      const body = JSON.stringify(payload, (_name, value) => (typeof value === 'bigint' ? value.toString() : value));
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(body);
    };
    if (key === 'GET /health') {
      const report = compatibility ? await compatibility.report().catch(() => null) : null;
      return reply(200, { status: 'ok', role, viewingKeyPublic: vault.publicKey,
        compatible: report?.compatible ?? null, checks: report?.checks ?? [] });
    }
    const header = req.headers.authorization ?? '';
    if (!header.startsWith('Bearer ') || !constantTimeEquals(header.slice(7), token)) return reply(401, { error: 'unauthorized' });
    const route = routes[key];
    if (!route) return reply(404, { error: 'not_found' });
    try {
      const body = req.method === 'GET' ? {} : await readJson(req);
      if (compatibility && key !== 'GET /approval' && key !== 'POST /approval' && key !== 'POST /approval/deny' &&
          key !== 'POST /key/release' && key !== 'GET /keys' && key !== 'POST /key') {
        await compatibility.requireCompatible();
      }
      return reply(200, await route(body, url));
    } catch (error) {
      note('request.failed', { route: key, reason: reasonChain(error) });
      return reply(400, { error: error instanceof Error ? error.message : 'failed' });
    }
  });
  server.keepAliveTimeout = 5_000;
  await new Promise((resolve) => server.listen(port, host, resolve));
  note('listening', { port, role });
  return {
    port: server.address().port,
    role,
    viewingKeyPublic: vault.publicKey,
    async close() {
      vault.clear();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export function strk20AgentToken(secret, scope) {
  return createHmac('sha256', secret).update(scope).digest('base64url');
}
