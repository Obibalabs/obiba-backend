import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { Writable } from 'node:stream';
import { Test } from '@nestjs/testing';
import { REDIS } from '../src/infra/tokens';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { GenericContainer, type StartedTestContainer } from 'testcontainers';
import { serialize } from 'borsh';
import { KeyPair, SCHEMA, actions, buildDelegateAction, encodeDelegateAction } from 'near-api-js';
import { ed25519KeyString } from '@obiba/domain';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { loadConfig, type AppConfig } from '../src/config';
import { NearChain, type AccountPolicy } from '../src/infra/near-chain';
import { PRIVATE_BALANCES } from '../src/infra/tokens';
import type { PrivateBalances } from '../src/modules/private-balance.resolver';
import { GuardianClient } from '../src/infra/guardian-client';
import { IdTokenVerifier, InvalidTokenError, type VerifiedIdentity } from '../src/security/identity';
import { OtpBusy, OtpProvider, OtpUnavailable, type OtpCheck } from '../src/security/sms-otp';
import { startDb, type Harness, nativeRedis } from '../../../packages/db/test/harness';

export const INVOICE_SEED = '11'.repeat(32);

export function invoicePublicKey(): string {
  const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(INVOICE_SEED, 'hex')]);
  const pub = createPublicKey(createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })).export({ format: 'jwk' });
  return ed25519KeyString(Buffer.from(pub.x!, 'base64url'));
}

export class FakeVerifier extends IdTokenVerifier {
  failWith: Error | null = null;
  revoked: string[] = [];
  phones = new Map<string, string>();
  async verifiedPhone(uid: string): Promise<string | null> {
    return this.phones.get(uid) ?? null;
  }
  credentialsChanged = new Map<string, Date>();
  async credentialsChangedAt(uid: string): Promise<Date | null> {
    return this.credentialsChanged.get(uid) ?? null;
  }
  async revokeSessions(uid: string): Promise<void> {
    this.revoked.push(uid);
  }
  async verify(token: string): Promise<VerifiedIdentity> {
    if (this.failWith) throw this.failWith;
    const [, body] = token.split('.');
    try {
      const id = JSON.parse(Buffer.from(body!, 'base64url').toString()) as VerifiedIdentity;
      if (!id.uid) throw new Error('no uid');
      return id;
    } catch {
      throw new InvalidTokenError('bad');
    }
  }
}

export class FakeChain extends NearChain {
  restrictedInvoicesSupported = true;
  override async supportsRestrictedInvoices(_accountId: string): Promise<boolean> {
    if (this.fail) throw this.fail;
    return this.restrictedInvoicesSupported;
  }
  height = 1_000n;
  fail: Error | null = null;
  registered = new Set<string>();
  policies = new Map<string, AccountPolicy>();
  async finalBlockHeight(): Promise<bigint> {
    if (this.fail) throw this.fail;
    return this.height;
  }
  async policy(accountId: string): Promise<AccountPolicy> {
    if (this.fail) throw this.fail;
    const p = this.policies.get(accountId);
    if (!p) throw new Error('unknown account');
    return p;
  }
  nonces = new Map<string, bigint>();
  async accessKeyNonce(accountId: string, publicKey: string): Promise<bigint | null> {
    if (this.fail) throw this.fail;
    return this.nonces.get(`${accountId}:${publicKey}`) ?? null;
  }
  async storageRegistered(_token: string, accountId: string): Promise<boolean> {
    if (this.fail) throw this.fail;
    return this.registered.has(accountId);
  }
  balances = new Map<string, bigint>();
  async tokenBalance(token: string, accountId: string): Promise<bigint> {
    if (this.fail) throw this.fail;
    return this.balances.get(`${token}:${accountId}`) ?? 0n;
  }
  payAccepts: string[] = [];
  async payTokens(): Promise<string[]> {
    if (this.fail) throw this.fail;
    return this.payAccepts;
  }
}

export function token(uid: string, over: Partial<VerifiedIdentity> = {}): string {
  const id: VerifiedIdentity = {
    uid,
    email: `${uid}@example.com`,
    emailVerified: true,
    authTime: Math.floor(Date.now() / 1000),
    secondFactor: null,
    provider: 'password',
    ...over,
  };
  return `Bearer h.${Buffer.from(JSON.stringify(id)).toString('base64url')}.s`;
}

export class FakeOtp extends OtpProvider {
  sent: Array<{ phone: string; id: string; code: string }> = [];
  used = new Set<string>();
  down = false;
  busy = false;
  lost = false;
  async send(phone: string): Promise<string> {
    if (this.down) throw new OtpUnavailable('down');
    if (this.busy) throw new OtpBusy('busy');
    const id = String(4000 + this.sent.length);
    this.sent.push({ phone, id, code: String(100000 + this.sent.length * 7919).slice(0, 6) });
    return id;
  }
  async check(id: string, code: string): Promise<OtpCheck> {
    if (this.down) throw new OtpUnavailable('down');
    const s = this.sent.find((x) => x.id === id);
    if (!s || this.used.has(id)) return 'no_pending_code';
    if (s.code !== code) return this.lost ? 'no_pending_code' : 'wrong_code';
    this.used.add(id);
    return 'verified';
  }
  last(): { phone: string; id: string; code: string } {
    return this.sent[this.sent.length - 1]!;
  }
}

export interface TestEnv {
  db: Harness;
  redis: StartedTestContainer;
  app: NestExpressApplication;
  config: AppConfig;
  verifier: FakeVerifier;
  chain: FakeChain;
  otp: FakeOtp;
  logs: string[];
  close(): Promise<void>;
}

export function baseEnv(db: Harness, redis: StartedTestContainer, over: Record<string, string> = {}): NodeJS.ProcessEnv {
  const host = db.container.getHost();
  const port = db.container.getPort();
  return {
    NODE_ENV: 'test',
    NEAR_NETWORK: 'sandbox',
    NEAR_RPC_URLS: 'http://127.0.0.1:9',
    DATABASE_URL: `postgres://app_user:app@${host}:${port}/obiba`,
    REDIS_URL: `redis://${redis.getHost()}:${redis.getMappedPort(6379)}`,
    IDP_PROJECT_ID: 'obiba-test',
    CORS_ORIGINS: 'https://app.obiba.test',
    TRUSTED_PROXY_HOPS: '2',
    GRAPHQL_ALLOW_ARBITRARY: 'true',
    USDC_CONTRACT: 'usdc.test.near',
    PAY_CONTRACT: 'pay.obiba.test.near',
    ACCOUNT_SUFFIX: '.obiba.near',
    INVOICE_FEE_BPS: '50',
    INVOICE_SIGNER: 'local',
    INVOICE_LOCAL_SEED_HEX: INVOICE_SEED,
    INVOICE_PUBLIC_KEY: invoicePublicKey(),
    LOG_LEVEL: 'info',
    SANDBOX_SETTLE_SECONDS: '0',
    ...over,
  };
}


export async function startInfra(): Promise<{ db: Harness; redis: StartedTestContainer }> {
  const [db, redis] = await Promise.all([
    startDb(),
    process.env.OBIBA_NATIVE_SERVICES ? nativeRedis() : new GenericContainer('redis:7-alpine').withCommand(['redis-server', '--maxmemory-policy', 'noeviction']).withExposedPorts(6379).start(),
  ]);
  return { db, redis };
}

export async function startApp(db: Harness, redis: StartedTestContainer, over: Record<string, string> = {}, guardian?: Partial<GuardianClient>, balances?: PrivateBalances): Promise<TestEnv> {
  const config = loadConfig(baseEnv(db, redis, over));
  const logs: string[] = [];
  const sink = new Writable({
    write(chunk, _enc, cb) {
      logs.push(chunk.toString());
      cb();
    },
  });
  const verifier = new FakeVerifier();
  const chain = new FakeChain();
  const otp = new FakeOtp();
  let builder = Test.createTestingModule({ imports: [AppModule.create(config, { logDestination: sink })] })
    .overrideProvider(IdTokenVerifier)
    .useValue(verifier)
    .overrideProvider(NearChain)
    .useValue(chain)
    .overrideProvider(OtpProvider)
    .useValue(otp)
    .overrideProvider(GuardianClient)
    .useValue({
      cosign: async () => ({ ok: false, reason: 'guardian disabled in test' }),
      recovery: async () => ({ ok: false, reason: 'guardian disabled in test' }),
      ...guardian,
    });
  if (balances) builder = builder.overrideProvider(PRIVATE_BALANCES).useValue(balances);
  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({ bodyParser: false, bufferLogs: true });
  configureApp(app, config);
  await app.init();
  const client = app.get<{ status: string }>(REDIS, { strict: false });
  for (let i = 0; i < 200 && client.status !== 'ready'; i++) await new Promise((r) => setTimeout(r, 10));
  return {
    db,
    redis,
    app,
    config,
    verifier,
    chain,
    otp,
    logs,
    async close() {
      await app.close();
    },
  };
}

export async function seedUser(
  db: Harness,
  uid: string,
  opts: { account?: string; merchant?: boolean; pilot?: boolean; status?: string; handle?: string; device?: KeyPair } = {},
): Promise<void> {
  await db.admin.query(
    `insert into identity.users(uid, display_name, phone_e164, email, handle, merchant, pilot_allowed, status)
     values ($1, $2, '+233241234567', $1 || '@example.com', $3, $4, $5, $6)`,
    [uid, `User ${uid}`, opts.handle ?? null, opts.merchant ?? false, opts.pilot ?? true, opts.status ?? 'active'],
  );
  if (opts.account) {
    await db.admin.query("insert into chain.accounts(account_id, uid, status) values ($1, $2, 'active')", [opts.account, uid]);
  }
  if (opts.device) {
    await db.admin.query("insert into identity.devices(uid, public_key, initial, status) values ($1, $2, true, 'active')", [
      uid,
      opts.device.getPublicKey().toString(),
    ]);
  }
}

export async function fundWallet(db: Harness, account: string, amount: bigint, ref: string): Promise<void> {
  const w = await db.as.indexer.query("select ledger.ensure_account('REAL', 'WALLET', $1, 'USDC') as id", [`wallet:${account}`]);
  const e = await db.as.indexer.query("select ledger.ensure_account('REAL', 'EXTERNAL', 'external:intents.near', 'USDC') as id");
  await db.as.indexer.query("select ledger.post_real_journal($1, 'chain_transfer', $2::jsonb, '{}'::jsonb)", [
    ref,
    JSON.stringify([
      { account_id: w.rows[0].id, amount: amount.toString(), currency: 'USDC' },
      { account_id: e.rows[0].id, amount: (-amount).toString(), currency: 'USDC' },
    ]),
  ]);
}

export function signDelegate(
  key: KeyPair,
  account: string,
  method: string,
  argsBase64: string,
  over: { args?: Uint8Array; maxBlockHeight?: bigint; receiver?: string } = {},
): string {
  const delegate = buildDelegateAction({
    senderId: account,
    receiverId: over.receiver ?? account,
    actions: [actions.functionCall(method, over.args ?? Buffer.from(argsBase64, 'base64'), 50_000_000_000_000n, 0n)],
    nonce: 1n,
    maxBlockHeight: over.maxBlockHeight ?? 1_200n,
    publicKey: key.getPublicKey(),
  });
  const hash = createHash('sha256').update(encodeDelegateAction(delegate)).digest();
  const { signature } = key.sign(hash);
  return Buffer.from(serialize(SCHEMA.SignedDelegate, { delegateAction: delegate, signature: { ed25519Signature: { data: Array.from(signature) } } })).toString('base64');
}

export { KeyPair };

export async function seedKit(db: Harness, uid: string): Promise<void> {
  const kit = KeyPair.fromRandom('ed25519').getPublicKey().toString();
  const dev = KeyPair.fromRandom('ed25519').getPublicKey().toString();
  await db.admin.query("insert into identity.recovery_kits(uid, public_key, registered_by_device, device_signature, status) values ($1, $2, $3, $4, 'active')", [uid, kit, dev, 'A'.repeat(86) + '==']);
}
