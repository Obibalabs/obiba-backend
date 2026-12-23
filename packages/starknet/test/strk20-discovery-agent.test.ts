import { fork, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { resolve } from 'node:path';

const harness = resolve(__dirname, 'fixtures/discovery-agent-harness.mjs');
const candidates = [process.env.STRK20_NODE24,
  process.env.HOME + '/.nvm/versions/node/v24.24.0/bin/node'].filter((path): path is string => typeof path === 'string');
const node24 = Number(process.versions.node.split('.')[0]) >= 24
  ? process.execPath : candidates.find((path) => existsSync(path));
const onNode24 = node24 ? describe : describe.skip;

const SCOPE = 'discovery-service-test';
const agentToken = (scope: string) => createHmac('sha256', 'a'.repeat(48)).update(scope).digest('base64url');
const token = agentToken(SCOPE);

const writeRoutes: Array<[string, string, unknown]> = [
  ['GET', '/approval', undefined],
  ['POST', '/approval', { userId: 'u', digest: '0x1', signature: [] }],
  ['POST', '/approval/deny', { userId: 'u' }],
  ['POST', '/prepare', { intent: { uid: 'u', accountId: 'a', requestKey: 'r', direction: 'SHIELD', amountUnits: '1' } }],
  ['POST', '/allowance', { operationId: 'o', userId: 'u', asset: 'USDC' }],
  ['POST', '/execute', { operationId: 'o', userId: 'u' }],
  ['POST', '/reconcile', {}],
];

const readRoutes: Array<[string, string, unknown]> = [
  ['POST', '/key', { accountAddress: '0x1' }],
  ['GET', '/keys', undefined],
  ['POST', '/key/release', { accountAddress: '0x1' }],
  ['POST', '/refresh', { accountId: 'a', uid: 'u', maxPoolFee: '0' }],
];

type Started = {
  child: ChildProcess;
  port: number;
  role: string;
  send: (method: string, path: string, body?: unknown, auth?: boolean) => Promise<Response>;
  calls: () => Promise<string[]>;
};

async function startAgent(role: string,
  options: { kmsKey?: string; localSecret?: string; host?: string; token?: string; keyStore?: boolean } = {}): Promise<Started> {
  const child = fork(harness, [role, SCOPE, options.kmsKey ?? '', options.localSecret ?? '',
    options.host ?? '', options.token ?? '', options.keyStore ? 'keystore' : ''],
    { execPath: node24, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const first = await new Promise<{ ready: boolean; port?: number; role?: string; error?: string }>((done, fail) => {
    let buffer = '';
    const timer = setTimeout(() => fail(new Error('agent did not start')), 30_000);
    child.stdout!.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      const line = buffer.indexOf('\n');
      if (line >= 0) {
        clearTimeout(timer);
        done(JSON.parse(buffer.slice(0, line)));
      }
    });
    child.on('exit', () => { clearTimeout(timer); fail(new Error('agent exited: ' + buffer)); });
  });
  if (!first.ready) throw new Error(first.error);
  const base = 'http://127.0.0.1:' + first.port;
  return {
    child,
    port: first.port!,
    role: first.role!,
    send: (method, path, body, auth = true) => fetch(base + path, {
      method,
      headers: { ...(auth ? { authorization: 'Bearer ' + token } : {}), 'content-type': 'application/json' },
      ...(method === 'GET' || body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    calls: () => new Promise<string[]>((done) => {
      child.once('message', (message) => done((message as { calls: string[] }).calls));
      child.send('calls');
    }),
  };
}

onNode24('the discovery-only agent refuses every write', () => {
  let started: Started | null = null;

  afterEach(async () => {
    if (!started) return;
    const child = started.child;
    started = null;
    await new Promise<void>((done) => {
      child.once('exit', () => done());
      child.kill('SIGTERM');
      setTimeout(() => { child.kill('SIGKILL'); done(); }, 5_000).unref();
    });
  });

  it('reports its role on an unauthenticated health probe', async () => {
    started = await startAgent('discovery');
    const response = await started.send('GET', '/health', undefined, false);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.role).toBe('discovery');
    expect(body.status).toBe('ok');
    expect(typeof body.viewingKeyPublic).toBe('string');
    expect(started.role).toBe('discovery');
  });

  it('answers 404 on every write route and never reaches the runtime', async () => {
    started = await startAgent('discovery');
    for (const [method, path, body] of writeRoutes) {
      const response = await started.send(method, path, body);
      expect([method, path, response.status]).toEqual([method, path, 404]);
      expect(await response.json()).toEqual({ error: 'not_found' });
    }
    expect(await started.calls()).toEqual([]);
  });

  it('serves every read route', async () => {
    started = await startAgent('discovery');
    for (const [method, path, body] of readRoutes) {
      const response = await started.send(method, path, body);
      expect([method, path, response.status]).not.toEqual([method, path, 404]);
    }
  });

  it('serves the write routes when the same build runs as the full agent', async () => {
    started = await startAgent('full');
    expect(started.role).toBe('full');
    for (const [method, path, body] of writeRoutes) {
      const response = await started.send(method, path, body);
      expect([method, path, response.status]).not.toEqual([method, path, 404]);
    }
    expect((await started.calls()).length).toBeGreaterThan(0);
  });

  it('refuses an unauthenticated or wrong-token request on every route', async () => {
    started = await startAgent('discovery');
    for (const [method, path, body] of [...readRoutes, ...writeRoutes]) {
      expect([method, path, (await started.send(method, path, body, false)).status]).toEqual([method, path, 401]);
    }
    const wrong = await fetch('http://127.0.0.1:' + started.port + '/keys', {
      headers: { authorization: 'Bearer ' + agentToken('other-scope') },
    });
    expect(wrong.status).toBe(401);
  });

  it('keeps no viewing key store when no secret or Cloud KMS key is given', async () => {
    started = await startAgent('discovery');
    const body = await (await started.send('GET', '/keys')).json();
    expect(body.persistent).toBe(false);
    expect(body.keys).toEqual([]);
  });

  it('refuses to start outside loopback, with a short token, or with an unknown role', async () => {
    await expect(startAgent('indexer')).rejects.toThrow('role');
    for (const host of ['0.0.0.0', '10.20.0.2', '::']) {
      await expect(startAgent('discovery', { host })).rejects.toThrow('loopback');
    }
    await expect(startAgent('discovery', { token: 'short-token' })).rejects.toThrow('token');
    const loopback = await startAgent('discovery', { host: '::1' });
    expect(loopback.role).toBe('discovery');
    loopback.child.kill('SIGKILL');
  });

  it('refuses a Cloud KMS key and a local secret at the same time', async () => {
    await expect(startAgent('discovery', {
      kmsKey: 'projects/p/locations/us-central1/keyRings/r/cryptoKeys/k',
      localSecret: Buffer.alloc(32, 3).toString('base64'),
    })).rejects.toThrow('STRK20 viewing key store unavailable');
  });
  it('keeps a viewing key store on its own connection', async () => {
    started = await startAgent('discovery', {
      keyStore: true, localSecret: Buffer.alloc(32, 5).toString('base64'),
    });
    const body = await (await started.send('GET', '/keys')).json();
    expect(body.persistent).toBe(true);
  });
});
