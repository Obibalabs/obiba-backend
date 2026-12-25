import { randomBytes, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { Keypair } from '@stellar/stellar-sdk';
import type { CustodyOperation, KeyHandle } from '../src/custody/custody';
import { IDENTITY, SHIELD_SUBJECT } from '../src/custody/testnet-keystore';
import { DepositShielding, SHIELD_DEFAULTS, SHIELD_SCHEMA, type ShieldChain } from '../src/personal/shielding';
import type { InvocationRequest } from '../src/soroban';
import { FakePersonalChain } from './personal-fixtures';
import { startTwoDatabases, type TwoDatabases } from './live-db';

const point = () => randomBytes(64).toString('hex');
const TIDEPOOL = 'USDC:GDXABUSRHP4YA5CELHLNJQ4M3TX2BSJ6PEMDFCG2RA4PQLAQLRMFFQAN';
const CIRCLE = 'USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const vault = Keypair.random();
let dbs: TwoDatabases;
let clock = 1_970_000_000;
let seq = 0;

class ShieldFakeChain extends FakePersonalChain implements ShieldChain {
  deposits: Array<{ from: string; to: string; units: bigint; hash: string }> = [];
  settled = new Map<string, 'sent' | 'failed' | 'sending'>();
  sends = 0;
  refuse = false;
  async prepareDeposit(source: Keypair, account: string, units: bigint) {
    if (this.refuse) throw new Error('simulation failed');
    const hash = randomBytes(32).toString('hex');
    this.deposits.push({ from: source.publicKey(), to: account, units, hash });
    return { envelope: `env-${hash}`, hash };
  }
  async settleDeposit(envelope: string) {
    this.sends += 1;
    return this.settled.get(envelope.slice(4)) ?? 'sending';
  }
}

class FakeCustody {
  handles = new Map<string, KeyHandle>();
  signed: CustodyOperation[] = [];
  spendable = 0n;
  receiving = 0n;
  constructor(private readonly chain: ShieldFakeChain) {}
  async generate(_purpose: 'business_prover', subject: string): Promise<KeyHandle> {
    if (!this.handles.has(subject)) {
      this.handles.set(subject, { keyRef: `tk-${subject}`, purpose: 'business_prover', subject, account: Keypair.random().publicKey(), spendingKey: point(), viewingKey: point() });
    }
    return this.handles.get(subject)!;
  }
  async handle(subject: string) {
    return this.handles.get(subject) ?? null;
  }
  async authorize(_keyRef: string, op: CustodyOperation): Promise<InvocationRequest> {
    this.signed.push(op);
    if (op.kind === 'shield_batch') {
      const row = (await dbs.confidential.query('SELECT state, lines FROM shield_batches WHERE id = $1', [op.batchId])).rows[0];
      const same = row && row.state === 'proving' && row.lines.every((l: { account: string; units: string }, i: number) => l.account === op.lines[i]!.account && BigInt(l.units) === op.lines[i]!.units);
      if (!same) throw new Error('not approved');
    }
    return { contract: 'C'.padEnd(56, 'A'), fn: op.kind === 'shield_batch' ? 'confidential_transfer_batch' : op.kind, args: [], auth: ['signed'] };
  }
  async afterMerge() {
    this.spendable += this.receiving;
    this.receiving = 0n;
  }
  async balance() {
    return { spendable: this.spendable, receiving: this.receiving };
  }
}

class FakeRelayer {
  jobs = new Map<string, { state: string; txHash: string | null; request: InvocationRequest; caller: unknown }>();
  async submit(operationId: string, request: InvocationRequest, caller: unknown) {
    if (!this.jobs.has(operationId)) this.jobs.set(operationId, { state: operationId.startsWith('shield-merge-') ? 'confirmed' : 'submitted', txHash: null, request, caller });
    return { operationId } as never;
  }
  async job(operationId: string) {
    const j = this.jobs.get(operationId);
    return j ? ({ operationId, state: j.state, txHash: j.txHash } as never) : undefined;
  }
  finish(prefix: string, state: 'confirmed' | 'failed') {
    for (const [id, j] of this.jobs) if (id.startsWith(prefix) && j.state === 'submitted') this.jobs.set(id, { ...j, state, txHash: state === 'confirmed' ? randomBytes(32).toString('hex') : null });
  }
}

const accounts = {
  async view(caller: { uid: string }) {
    const { rows } = await dbs.confidential.query('SELECT state, account FROM personal_accounts WHERE uid = $1', [caller.uid]);
    return rows[0] ?? null;
  },
};

async function user(chain: ShieldFakeChain, opts: { registered?: boolean } = {}): Promise<{ uid: string; account: string }> {
  seq += 1;
  const uid = `uid-shield-${seq}`;
  await dbs.liveAdmin.query('insert into identity.users(uid, display_name, handle, email, phone_e164, account_name) values ($1, $2, $2, $3, $4, $2)', [
    uid, `shield${seq}`, `shield${seq}@example.com`, `+23326${String(2000000 + seq).slice(-7)}`,
  ]);
  const account = Keypair.random().publicKey();
  if (opts.registered !== false) {
    const auditorId = 100 + seq;
    await dbs.confidential.query('INSERT INTO auditor_key_pool (auditor_id, point, uid, assigned_at) VALUES ($1, $2, $3, now())', [auditorId, point(), uid]);
    await dbs.confidential.query(
      "INSERT INTO personal_accounts (uid, account, spending_key, viewing_key, auditor_id, state, next_run_at, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, 'active', now(), now(), now())",
      [uid, account, point(), point(), auditorId],
    );
    chain.auditors.set(auditorId, { point: point(), account });
    chain.registered.set(account, { spendingKey: point(), viewingKey: point(), spendable: IDENTITY, receiving: IDENTITY, auditorId });
  }
  return { uid, account };
}

async function settledDeposit(uid: string, units: number, opts: { asset?: string | null; to?: string } = {}): Promise<string> {
  const { rows } = await dbs.liveAdmin.query(
    `insert into ops.deposits(uid, origin_asset, deposit_address, amount_in, min_amount_out, quote, status, destination_chain, destination_network, destination_address,
                              destination_usdc_contract, destination_tx_hash, requires_shielding, privacy_mode, actual_settled_amount, shielding_status, shielding_next_at)
     values ($1, 'nep141:x', $2, '1', 1, '{}'::jsonb, 'SHIELDING_PENDING', 'stellar', 'stellar-testnet', $3, $4, $5, true, 'confidential', $6, 'PENDING', now())
     returning id`,
    [uid, `0x${randomBytes(20).toString('hex')}`, opts.to ?? vault.publicKey(), opts.asset === undefined ? null : opts.asset, randomBytes(32).toString('hex'), units],
  );
  return rows[0].id;
}

const deposit = (id: string) => dbs.liveAdmin.query('select * from ops.deposits where id = $1', [id]).then((r) => r.rows[0]);

function desk(chain: ShieldFakeChain, custody: FakeCustody, relayer: FakeRelayer, source: Keypair | null = vault, custodyBalance?: (holder: string) => Promise<bigint>) {
  return new DepositShielding(dbs.confidential, dbs.bridge, accounts, chain, custody as never, relayer as never, source, {
    ...SHIELD_DEFAULTS, groupId: 1, allowanceLedgers: 100, asset: TIDEPOOL, unlabeledAsset: TIDEPOOL, now: () => clock, sleep: async () => undefined, custodyBalance,
  });
}

async function asUser<T>(uid: string, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await dbs.liveAdmin.connect();
  try {
    await c.query('begin');
    await c.query("select set_config('obiba.uid', $1, true)", [uid]);
    const out = await fn(c);
    await c.query('commit');
    return out;
  } catch (error) {
    await c.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    c.release();
  }
}

async function publicAccount(uid: string, units: number): Promise<{ id: string; ref: string }> {
  const ref = `pa-${uid}`;
  const { rows } = await dbs.liveAdmin.query(
    `insert into identity.personal_accounts(uid, account_type, slot, label, status, network, network_name, asset, asset_decimals, wallet_address, ledger_ref)
     values ($1, 'PUBLIC', 1, 'Public Personal 1', 'ACTIVE', 'stellar-testnet', 'Stellar Testnet', 'USDC', 6, $2, $2) returning id`,
    [uid, ref],
  );
  await dbs.liveAdmin.query(
    `select ledger.post_journal_internal('REAL', $1, 'DEPOSIT', jsonb_build_array(
       jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'stellar_settlement', 'USDC'), 'amount', (-$2::numeric)::text, 'currency', 'USDC'),
       jsonb_build_object('account_id', ledger.ensure_account('REAL', 'WALLET', $3, 'USDC'), 'amount', $2::text, 'currency', 'USDC')), '{}'::jsonb)`,
    [`test_dep:${randomUUID()}`, String(units), ref],
  );
  return { id: rows[0].id, ref };
}

async function privateAccount(uid: string): Promise<string> {
  const { rows } = await dbs.liveAdmin.query(
    `insert into identity.personal_accounts(uid, account_type, slot, label, status, network, network_name, asset, asset_decimals, wallet_address, ledger_ref)
     values ($1, 'CONFIDENTIAL', 1, 'Savings', 'ACTIVE', 'stellar-testnet', 'Stellar Testnet', 'USDC', 7, $2, null) returning id`,
    [uid, vault.publicKey()],
  );
  return rows[0].id;
}

async function requestMove(uid: string, source: string, destination: string, units: number): Promise<string> {
  const id = randomUUID();
  await asUser(uid, async (c) => {
    await c.query(
      `insert into ops.personal_account_transfers(id, uid, source_account_id, destination_account_id, asset, amount, source_decimals, destination_decimals, fee_amount,
                                                  source_network, destination_network, direction, execution_method, status, disclosure_accepted)
       values ($1, $2, $3, $4, 'USDC', $5, 6, 7, 0, 'stellar-testnet', 'stellar-testnet', 'PUBLIC_TO_CONFIDENTIAL', 'CUSTODY_SHIELD_BATCH', 'PENDING', false)`,
      [id, uid, source, destination, units],
    );
    await c.query('select ledger.hold_personal_private_move($1, $2, $3)', [id, source, units]);
  });
  await dbs.liveAdmin.query('update ops.personal_account_transfers set created_at = to_timestamp($2) where id = $1', [id, clock - 10]);
  return id;
}

const transfer = (id: string) => dbs.liveAdmin.query('select * from ops.personal_account_transfers where id = $1', [id]).then((r) => r.rows[0]);
const wallet = (ref: string) =>
  dbs.liveAdmin.query("select b.posted::text as posted, b.held::text as held from ledger.balances b where b.account_id = ledger.ensure_account('REAL', 'WALLET', $1, 'USDC')", [ref]).then((r) => r.rows[0]);
const owedByCustody = async () => BigInt((await dbs.bridge.query("select bridge.custody_backing('USDC', 7) as owed")).rows[0].owed);
const makeDue = (id: string) => dbs.liveAdmin.query('update ops.personal_account_transfers set shield_next_at = null where id = $1', [id]);

function land(chain: ShieldFakeChain, custody: FakeCustody, shield: KeyHandle, state: 'sent' | 'failed' = 'sent') {
  for (const d of chain.deposits) {
    if (chain.settled.has(d.hash)) continue;
    chain.settled.set(d.hash, state);
    if (state !== 'sent') continue;
    custody.receiving += d.units;
    chain.registered.set(shield.account, { ...chain.registered.get(shield.account)!, receiving: point() });
  }
}

const count = async (sql: string, params: unknown[] = []) => (await dbs.confidential.query(sql, params)).rows[0].n as number;

async function shieldAccountReady(chain: ShieldFakeChain, custody: FakeCustody) {
  const handle = await custody.generate('business_prover', SHIELD_SUBJECT);
  chain.auditors.set(9_000, { point: point(), account: handle.account });
  chain.registered.set(handle.account, { spendingKey: handle.spendingKey, viewingKey: handle.viewingKey, spendable: IDENTITY, receiving: IDENTITY, auditorId: 9_000 });
  return handle;
}

beforeAll(async () => {
  dbs = await startTwoDatabases();
  await dbs.confidential.query(SHIELD_SCHEMA);
  for (let i = 2; i < 40; i++) await dbs.confidential.query('INSERT INTO auditor_key_pool (auditor_id, point) VALUES ($1, $2)', [i, point()]);
}, 300_000);

afterAll(async () => {
  await dbs?.stop();
});

beforeEach(async () => {
  await dbs.confidential.query('TRUNCATE shield_credits, shield_batches, shield_fundings');
  await dbs.liveAdmin.query("update ops.deposits set status = 'CREDITED' where status = 'SHIELDING_PENDING'");
  await dbs.liveAdmin.query("update ops.personal_account_transfers set status = 'CANCELLED' where execution_method = 'CUSTODY_SHIELD_BATCH' and status = 'PENDING'");
});

test('the omnibus shield account registers itself without anyone connecting it', async () => {
  const chain = new ShieldFakeChain();
  const custody = new FakeCustody(chain);
  const relayer = new FakeRelayer();
  const d = desk(chain, custody, relayer);
  expect(await d.ensureAccount()).toBeNull();
  const handle = custody.handles.get(SHIELD_SUBJECT)!;
  expect(chain.created.has(handle.account)).toBe(true);
  expect(chain.allowed.has(handle.account)).toBe(true);
  expect([...relayer.jobs.keys()]).toEqual([`shield-register-${handle.account}-0`]);
  expect(relayer.jobs.get(`shield-register-${handle.account}-0`)!.caller).toEqual({ kind: 'business', id: SHIELD_SUBJECT, account: handle.account });
  expect(await d.ensureAccount()).toBeNull();
  expect(relayer.jobs.size).toBe(1);
  const assigned = await dbs.confidential.query("SELECT count(*)::int AS n FROM auditor_key_pool WHERE uid = 'shield:omnibus'");
  expect(assigned.rows[0].n).toBe(1);
}, 120_000);

test('a deposit waits, without failing, until its owner has a private account, then retry wakes it', async () => {
  const chain = new ShieldFakeChain();
  const custody = new FakeCustody(chain);
  await shieldAccountReady(chain, custody);
  const newcomer = await user(chain, { registered: false });
  const id = await settledDeposit(newcomer.uid, 2_883_237);
  const tick = await desk(chain, custody, new FakeRelayer()).run();
  expect(tick.queued).toBe(0);
  const row = await deposit(id);
  expect(row.status).toBe('SHIELDING_PENDING');
  expect(row.shielding_error).toBe('account_not_ready');
  expect(new Date(row.shielding_next_at).getTime()).toBeGreaterThan(Date.now() + 30_000);
  const due = await dbs.bridge.query('select * from bridge.due_shield_deposits(10) where deposit_id = $1', [id]);
  expect(due.rows).toHaveLength(0);
  const c = await dbs.liveAdmin.connect();
  try {
    await c.query('begin');
    await c.query("select set_config('obiba.uid', $1, true)", [newcomer.uid]);
    expect((await c.query('select ops.request_shield_retry($1) as s', [id])).rows[0].s).toBe('PENDING');
    await c.query('commit');
  } finally {
    c.release();
  }
  expect((await dbs.bridge.query('select * from bridge.due_shield_deposits(10) where deposit_id = $1', [id])).rows).toHaveLength(1);
}, 120_000);

test('deposits fund the omnibus with exactly their own value, then are credited in a padded, shuffled batch, once', async () => {
  const chain = new ShieldFakeChain();
  const custody = new FakeCustody(chain);
  const relayer = new FakeRelayer();
  const shield = await shieldAccountReady(chain, custody);
  const ama = await user(chain);
  const kofi = await user(chain);
  const others = [await user(chain), await user(chain), await user(chain)];
  const a = await settledDeposit(ama.uid, 2_883_237, { asset: TIDEPOOL });
  const k = await settledDeposit(kofi.uid, 14_423_477);
  const d = desk(chain, custody, relayer);

  const first = await d.run();
  expect(first).toMatchObject({ queued: 2, funded: 17_306_714n, submitted: false });
  expect(chain.deposits).toEqual([{ from: vault.publicKey(), to: shield.account, units: 17_306_714n, hash: expect.any(String) }]);
  expect((await deposit(a)).status).toBe('SHIELDING_PENDING');

  clock += 300;
  expect((await d.run()).submitted).toBe(false);
  expect(chain.deposits).toHaveLength(1);
  expect(await count('SELECT count(*)::int AS n FROM shield_batches')).toBe(0);

  land(chain, custody, shield);
  const second = await d.run();
  expect(second.submitted).toBe(true);
  expect([...relayer.jobs.keys()].some((id) => id.startsWith('shield-merge-'))).toBe(true);
  const batches = (await dbs.confidential.query('SELECT id, lines, real_lines, state FROM shield_batches')).rows;
  expect(batches).toHaveLength(1);
  const lines = batches[0].lines as Array<{ account: string; units: string }>;
  expect(lines).toHaveLength(8);
  expect(batches[0].real_lines).toBe(2);
  const byAccount = new Map(lines.map((l) => [l.account, l.units]));
  expect(byAccount.get(ama.account)).toBe('2883237');
  expect(byAccount.get(kofi.account)).toBe('14423477');
  expect(lines.reduce((sum, l) => sum + BigInt(l.units), 0n)).toBe(17_306_714n);
  const decoys = lines.filter((l) => others.some((o) => o.account === l.account));
  expect(decoys.length).toBeGreaterThanOrEqual(1);
  expect(decoys.every((l) => l.units === '0')).toBe(true);
  expect(new Set(lines.filter((l) => l.account !== shield.account).map((l) => l.account)).size).toBe(lines.filter((l) => l.account !== shield.account).length);
  const signed = custody.signed.find((o) => o.kind === 'shield_batch')!;
  expect(signed.kind === 'shield_batch' && signed.lines.map((l) => l.account)).toEqual(lines.map((l) => l.account));
  expect([...relayer.jobs.values()].find((j) => j.request.fn === 'confidential_transfer_batch')!.caller).toEqual({ kind: 'business', id: SHIELD_SUBJECT, account: shield.account });

  await d.run();
  expect(await count('SELECT count(*)::int AS n FROM shield_batches')).toBe(1);
  expect(chain.deposits).toHaveLength(1);

  relayer.finish('shield-', 'confirmed');
  const third = await d.run();
  expect(third.confirmed).toBe(2);
  const tx = [...relayer.jobs.values()].find((j) => j.request.fn === 'confidential_transfer_batch')!.txHash;
  for (const id of [a, k]) {
    const row = await deposit(id);
    expect(row.status).toBe('CREDITED');
    expect(row.shielding_status).toBe('CONFIRMED');
    expect(row.shielding_tx_hash).toBe(tx);
    expect(row.shielding_batch).toBe(batches[0].id);
  }
  expect((await d.run()).confirmed).toBe(0);
  const events = await dbs.liveAdmin.query("select count(*)::int as n from ops.deposit_events where deposit_id = any($1::uuid[]) and to_status = 'CREDITED'", [[a, k]]);
  expect(events.rows[0].n).toBe(2);
  const books = await d.reconcile(shield);
  expect(books).toMatchObject({ funded: 17_306_714n, paid: 17_306_714n, owed: 0n, unfunded: 0n, backed: true });
}, 120_000);

test('nothing is credited without a confirmed funding from custody, and no float is ever used', async () => {
  const chain = new ShieldFakeChain();
  const custody = new FakeCustody(chain);
  const relayer = new FakeRelayer();
  const shield = await shieldAccountReady(chain, custody);
  custody.spendable = 1_000_000_000_000n;
  const esi = await user(chain);
  await settledDeposit(esi.uid, 9_000_000);
  const d = desk(chain, custody, relayer);
  await d.run();
  clock += 600;
  await d.run();
  expect(await count('SELECT count(*)::int AS n FROM shield_batches')).toBe(0);
  expect(chain.deposits.map((x) => x.units)).toEqual([9_000_000n]);
  land(chain, custody, shield);
  expect((await d.run()).submitted).toBe(true);
}, 120_000);

test('a failed relay puts the credit back and a new batch pays it once, without funding it twice', async () => {
  const chain = new ShieldFakeChain();
  const custody = new FakeCustody(chain);
  const relayer = new FakeRelayer();
  const shield = await shieldAccountReady(chain, custody);
  const efua = await user(chain);
  const id = await settledDeposit(efua.uid, 5_000_000);
  const d = desk(chain, custody, relayer);
  await d.run();
  land(chain, custody, shield);
  clock += 300;
  expect((await d.run()).submitted).toBe(true);
  relayer.finish('shield-', 'failed');
  await d.run();
  const after = (await dbs.confidential.query('SELECT state, batch_id, funding FROM shield_credits WHERE deposit_id = $1', [id])).rows[0];
  expect(after.state).toBe('batched');
  expect(after.funding).toBe(chain.deposits[0]!.hash);
  expect((await dbs.confidential.query('SELECT state FROM shield_batches ORDER BY created_at')).rows.map((r) => r.state)).toEqual(['failed', 'submitted']);
  relayer.finish('shield-', 'confirmed');
  await d.run();
  expect((await deposit(id)).status).toBe('CREDITED');
  expect(await count("SELECT count(*)::int AS n FROM shield_credits WHERE state = 'confirmed'")).toBe(1);
  expect(chain.deposits).toHaveLength(1);
}, 120_000);

test('a funding that fails on chain releases its deposits, which are funded again once after a pause', async () => {
  const chain = new ShieldFakeChain();
  const custody = new FakeCustody(chain);
  const relayer = new FakeRelayer();
  const shield = await shieldAccountReady(chain, custody);
  const yaw = await user(chain);
  const id = await settledDeposit(yaw.uid, 14_423_477);
  const d = desk(chain, custody, relayer);
  await d.run();
  land(chain, custody, shield, 'failed');
  clock += 10;
  await d.run();
  expect((await dbs.confidential.query('SELECT funding FROM shield_credits WHERE deposit_id = $1', [id])).rows[0].funding).toBeNull();
  expect(chain.deposits).toHaveLength(1);
  clock += 30;
  await d.run();
  expect(chain.deposits).toHaveLength(1);
  clock += SHIELD_DEFAULTS.fundRetrySeconds;
  await d.run();
  expect(chain.deposits).toHaveLength(2);
  expect(chain.deposits[1]!.units).toBe(14_423_477n);
  expect(await count("SELECT count(*)::int AS n FROM shield_fundings WHERE state = 'failed'")).toBe(1);
  expect(await count("SELECT count(*)::int AS n FROM shield_fundings WHERE state = 'sending'")).toBe(1);
  expect(custody.signed.some((o) => o.kind === 'shield_batch')).toBe(false);
}, 120_000);

test('a lost funding response is resent as the same transaction, across restarts, and never doubled', async () => {
  const chain = new ShieldFakeChain();
  const custody = new FakeCustody(chain);
  const relayer = new FakeRelayer();
  const shield = await shieldAccountReady(chain, custody);
  const abena = await user(chain);
  await settledDeposit(abena.uid, 3_000_000);
  await desk(chain, custody, relayer).run();
  const late = await user(chain);
  await settledDeposit(late.uid, 4_000_000);
  for (let i = 0; i < 3; i++) {
    clock += 400;
    await desk(chain, custody, relayer).run();
  }
  expect(chain.deposits.map((x) => x.units)).toEqual([3_000_000n]);
  expect(chain.sends).toBeGreaterThanOrEqual(4);
  land(chain, custody, shield);
  await desk(chain, custody, relayer).run();
  expect(chain.deposits.map((x) => x.units)).toEqual([3_000_000n, 4_000_000n]);
  const funded = (await dbs.confidential.query('SELECT units::text AS u, credits FROM shield_fundings ORDER BY created_at')).rows;
  expect(funded).toEqual([{ u: '3000000', credits: 1 }, { u: '4000000', credits: 1 }]);
}, 120_000);

test('a deposit in another asset, or held by another account, is never funded from someone else’s money', async () => {
  const chain = new ShieldFakeChain();
  const custody = new FakeCustody(chain);
  const relayer = new FakeRelayer();
  await shieldAccountReady(chain, custody);
  const kwame = await user(chain);
  const circle = await settledDeposit(kwame.uid, 1_000_000, { asset: CIRCLE });
  const elsewhere = await settledDeposit(kwame.uid, 2_000_000, { to: Keypair.random().publicKey() });
  await desk(chain, custody, relayer).run();
  expect(await deposit(circle)).toMatchObject({ status: 'SHIELDING_FAILED', shielding_error: 'asset_unsupported' });
  expect(await deposit(elsewhere)).toMatchObject({ status: 'SHIELDING_FAILED', shielding_error: 'custody_mismatch' });
  expect(chain.deposits).toHaveLength(0);
  expect(await count('SELECT count(*)::int AS n FROM shield_credits')).toBe(0);
}, 120_000);

test('without the custody key a deposit waits instead of failing', async () => {
  const chain = new ShieldFakeChain();
  const custody = new FakeCustody(chain);
  await shieldAccountReady(chain, custody);
  const adjoa = await user(chain);
  const id = await settledDeposit(adjoa.uid, 1_500_000);
  await desk(chain, custody, new FakeRelayer(), null).run();
  expect(await deposit(id)).toMatchObject({ status: 'SHIELDING_PENDING', shielding_error: 'custody_unavailable' });
  expect(chain.deposits).toHaveLength(0);
}, 120_000);

test('two desks running at once fund and batch each deposit once', async () => {
  const chain = new ShieldFakeChain();
  const custody = new FakeCustody(chain);
  const relayer = new FakeRelayer();
  const shield = await shieldAccountReady(chain, custody);
  const people = [await user(chain), await user(chain), await user(chain), await user(chain), await user(chain)];
  for (const [i, p] of people.entries()) await settledDeposit(p.uid, 1_000_000 * (i + 1));
  await Promise.all([desk(chain, custody, relayer).run(), desk(chain, custody, relayer).run(), desk(chain, custody, relayer).run()]);
  await desk(chain, custody, relayer).run();
  expect(chain.deposits.map((x) => x.units)).toEqual([15_000_000n]);
  land(chain, custody, shield);
  clock += 300;
  await Promise.all([desk(chain, custody, relayer).run(), desk(chain, custody, relayer).run()]);
  await desk(chain, custody, relayer).run();
  expect(await count('SELECT count(*)::int AS n FROM shield_batches')).toBe(1);
  expect(await count("SELECT count(*)::int AS n FROM shield_credits WHERE state = 'batched'")).toBe(5);
}, 120_000);

test('the desk stops paying when the omnibus holds less than it owes', async () => {
  const chain = new ShieldFakeChain();
  const custody = new FakeCustody(chain);
  const relayer = new FakeRelayer();
  const shield = await shieldAccountReady(chain, custody);
  const fiifi = await user(chain);
  await settledDeposit(fiifi.uid, 8_000_000);
  const d = desk(chain, custody, relayer);
  await d.run();
  land(chain, custody, shield);
  custody.receiving -= 1n;
  clock += 300;
  const tick = await d.run();
  expect(tick).toMatchObject({ backed: false, submitted: false });
  expect(await count('SELECT count(*)::int AS n FROM shield_batches')).toBe(0);
  expect(await d.reconcile(shield)).toMatchObject({ omnibus: 7_999_999n, owed: 8_000_000n, backed: false });
}, 120_000);

test('a custody that cannot pay is not retried every tick', async () => {
  const chain = new ShieldFakeChain();
  const custody = new FakeCustody(chain);
  await shieldAccountReady(chain, custody);
  const kojo = await user(chain);
  await settledDeposit(kojo.uid, 6_000_000);
  chain.refuse = true;
  const d = desk(chain, custody, new FakeRelayer());
  await d.run();
  await d.run();
  expect(await count("SELECT count(*)::int AS n FROM shield_fundings WHERE state = 'failed'")).toBe(1);
  chain.refuse = false;
  clock += SHIELD_DEFAULTS.fundRetrySeconds + 1;
  await d.run();
  expect(chain.deposits.map((x) => x.units)).toEqual([6_000_000n]);
}, 120_000);

const FLOAT_SCHEMA = `
CREATE TABLE shield_batches (id TEXT PRIMARY KEY, state TEXT NOT NULL, lines JSONB NOT NULL, real_lines INTEGER NOT NULL, operation_id TEXT UNIQUE, tx_hash TEXT, failure TEXT, created_at TIMESTAMPTZ NOT NULL, done_at TIMESTAMPTZ);
CREATE TABLE shield_credits (deposit_id UUID PRIMARY KEY, uid TEXT NOT NULL, account TEXT NOT NULL, units NUMERIC(39, 0) NOT NULL, state TEXT NOT NULL, batch_id TEXT REFERENCES shield_batches (id), queued_at TIMESTAMPTZ NOT NULL, done_at TIMESTAMPTZ);
CREATE TABLE shield_topups (hash TEXT PRIMARY KEY, envelope TEXT NOT NULL, units NUMERIC(39, 0) NOT NULL, state TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL, done_at TIMESTAMPTZ);
`;

test('a desk from the float design upgrades its empty tables, and refuses to drop any credit it still holds', async () => {
  const c = await dbs.confidential.connect();
  const columns = async () => (await c.query("SELECT column_name FROM information_schema.columns WHERE table_schema = 'shield_upgrade' AND table_name = 'shield_credits' ORDER BY column_name")).rows.map((r) => r.column_name);
  const tables = async () => (await c.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'shield_upgrade' ORDER BY table_name")).rows.map((r) => r.table_name);
  try {
    await c.query('CREATE SCHEMA shield_upgrade');
    await c.query('SET search_path TO shield_upgrade');
    await c.query(FLOAT_SCHEMA);
    await c.query(SHIELD_SCHEMA);
    expect(await tables()).toEqual(['shield_batches', 'shield_credits', 'shield_fundings']);
    expect(await columns()).toEqual(expect.arrayContaining(['asset', 'funding', 'settlement_tx']));
    await c.query(SHIELD_SCHEMA);
    expect(await tables()).toEqual(['shield_batches', 'shield_credits', 'shield_fundings']);

    await c.query('DROP TABLE shield_credits, shield_batches, shield_fundings');
    await c.query(FLOAT_SCHEMA);
    await c.query("INSERT INTO shield_credits (deposit_id, uid, account, units, state, queued_at) VALUES ($1, 'u', $2, 5, 'queued', now())", [randomUUID(), Keypair.random().publicKey()]);
    await c.query('DROP TABLE shield_topups');
    await expect(c.query(SHIELD_SCHEMA)).rejects.toThrow('shield tables still hold float-funded credits');
    expect((await c.query('SELECT count(*)::int AS n FROM shield_credits')).rows[0].n).toBe(1);

    await c.query('DELETE FROM shield_credits');
    await c.query("CREATE TABLE shield_topups (hash TEXT PRIMARY KEY, units NUMERIC NOT NULL)");
    await c.query("INSERT INTO shield_topups VALUES ($1, 10)", [randomBytes(32).toString('hex')]);
    await expect(c.query(SHIELD_SCHEMA)).rejects.toThrow('shield_topups still holds float top-ups');
    expect(await tables()).toContain('shield_topups');
  } finally {
    await c.query('DROP SCHEMA IF EXISTS shield_upgrade CASCADE');
    await c.query('RESET search_path');
    c.release();
  }
});

test('an auditor key already bound to another account is retired, and the omnibus registers with a fresh one', async () => {
  await dbs.confidential.query("UPDATE auditor_key_pool SET uid = NULL, assigned_at = NULL WHERE uid = 'shield:omnibus'");
  const chain = new ShieldFakeChain();
  const custody = new FakeCustody(chain);
  const relayer = new FakeRelayer();
  const d = desk(chain, custody, relayer);
  const taken = Number((await dbs.confidential.query('SELECT auditor_id FROM auditor_key_pool WHERE uid IS NULL ORDER BY auditor_id LIMIT 1')).rows[0].auditor_id);
  const stranger = Keypair.random().publicKey();
  chain.auditors.set(taken, { point: point(), account: stranger });

  expect(await d.ensureAccount()).toBeNull();
  expect(relayer.jobs.size).toBe(0);
  expect(chain.auditors.get(taken)!.account).toBe(stranger);
  expect((await dbs.confidential.query('SELECT uid FROM auditor_key_pool WHERE auditor_id = $1', [taken])).rows[0].uid).toBe(`retired:${taken}`);

  expect(await d.ensureAccount()).toBeNull();
  const handle = custody.handles.get(SHIELD_SUBJECT)!;
  const used = Number((await dbs.confidential.query("SELECT auditor_id FROM auditor_key_pool WHERE uid = 'shield:omnibus'")).rows[0].auditor_id);
  expect(used).not.toBe(taken);
  expect(chain.auditors.get(used)!.account).toBe(handle.account);
  expect([...relayer.jobs.keys()]).toEqual([`shield-register-${handle.account}-0`]);
});

test('an omnibus that replaces one whose registration gave up gets attempts of its own', async () => {
  await dbs.confidential.query("UPDATE auditor_key_pool SET uid = NULL, assigned_at = NULL WHERE uid = 'shield:omnibus'");
  const chain = new ShieldFakeChain();
  const custody = new FakeCustody(chain);
  const relayer = new FakeRelayer();
  const old = Keypair.random().publicKey();
  for (let i = 0; i < 5; i++) relayer.jobs.set(`shield-register-${old}-${i}`, { state: 'failed', txHash: null, request: {} as InvocationRequest, caller: null });
  const d = desk(chain, custody, relayer);
  expect(await d.ensureAccount()).toBeNull();
  const handle = custody.handles.get(SHIELD_SUBJECT)!;
  expect(relayer.jobs.get(`shield-register-${handle.account}-0`)?.state).toBe('submitted');
});

test('moving Public to Private debits Public once, funds the omnibus from custody and credits only after the batch confirms', async () => {
  const chain = new ShieldFakeChain();
  const custody = new FakeCustody(chain);
  const relayer = new FakeRelayer();
  const shield = await shieldAccountReady(chain, custody);
  const ama = await user(chain);
  const kofi = await user(chain);
  for (let i = 0; i < 3; i++) await user(chain);
  const pub = await publicAccount(ama.uid, 5_000_000);
  const id = await requestMove(ama.uid, pub.id, await privateAccount(ama.uid), 2_000_000);
  const dep = await settledDeposit(kofi.uid, 14_423_477);
  expect(await wallet(pub.ref)).toEqual({ posted: '5000000', held: '2000000' });

  const owed = await owedByCustody();
  const d = desk(chain, custody, relayer, vault, async () => owed);
  const first = await d.run();
  expect(first).toMatchObject({ queued: 1, moved: 1, covered: true, funded: 34_423_477n });
  expect(chain.deposits).toEqual([{ from: vault.publicKey(), to: shield.account, units: 34_423_477n, hash: expect.any(String) }]);
  expect(await wallet(pub.ref)).toEqual({ posted: '3000000', held: '0' });
  expect((await transfer(id)).status).toBe('PROCESSING');
  expect(await owedByCustody()).toBe(owed - 20_000_000n - 14_423_477n);

  expect((await dbs.bridge.query('select bridge.claim_private_move($1) as s', [id])).rows[0].s).toBe('OK');
  expect((await dbs.liveAdmin.query("select count(*)::int as n from ledger.journals where op_ref = 'pat_shield:' || $1", [id])).rows[0].n).toBe(1);
  expect(await wallet(pub.ref)).toEqual({ posted: '3000000', held: '0' });
  expect((await dbs.bridge.query('select bridge.fail_private_move($1, $2) as s', [id, 'late'])).rows[0].s).toBe('PROCESSING');

  clock += 300;
  await d.run();
  expect(await count('SELECT count(*)::int AS n FROM shield_batches')).toBe(0);
  land(chain, custody, shield);
  expect((await d.run()).submitted).toBe(true);
  const batch = (await dbs.confidential.query('SELECT id, lines, real_lines FROM shield_batches')).rows[0];
  expect(batch.real_lines).toBe(2);
  const lines = batch.lines as Array<{ account: string; units: string }>;
  expect(lines).toHaveLength(8);
  expect(lines.find((l) => l.account === ama.account)!.units).toBe('20000000');
  expect((await transfer(id)).status).toBe('PROCESSING');

  relayer.finish('shield-', 'confirmed');
  expect((await d.run()).confirmed).toBe(2);
  const tx = [...relayer.jobs.values()].find((j) => j.request.fn === 'confidential_transfer_batch')!.txHash;
  const done = await transfer(id);
  expect(done).toMatchObject({ status: 'COMPLETED', shielding_tx_hash: tx, shield_batch: batch.id, destination_amount: '20000000' });
  expect((await deposit(dep)).status).toBe('CREDITED');
  expect((await dbs.bridge.query('select bridge.complete_private_move($1, $2, $3) as s', [id, batch.id, tx])).rows[0].s).toBe('OK');
  expect((await dbs.bridge.query('select bridge.complete_private_move($1, $2, $3) as s', [id, 'f'.repeat(24), tx])).rows[0].s).toBe('CONFLICT');
  expect((await d.run()).confirmed).toBe(0);
  expect(await d.reconcile(shield)).toMatchObject({ owed: 0n, unfunded: 0n, backed: true });
}, 120_000);

test('a move completes in one pass without waiting for a batch window, and a fresh deposit is not sent early with it', async () => {
  const chain = new ShieldFakeChain();
  const custody = new FakeCustody(chain);
  const relayer = new FakeRelayer();
  const shield = await shieldAccountReady(chain, custody);
  const ama = await user(chain);
  const kofi = await user(chain);
  for (let i = 0; i < 3; i++) await user(chain);
  const pub = await publicAccount(ama.uid, 5_000_000);
  const id = await requestMove(ama.uid, pub.id, await privateAccount(ama.uid), 1_000_000);
  const dep = await settledDeposit(kofi.uid, 3_000_000);
  const owed = await owedByCustody();
  let polls = 0;
  const d = new DepositShielding(dbs.confidential, dbs.bridge, accounts, chain, custody as never, relayer as never, vault, {
    ...SHIELD_DEFAULTS, groupId: 1, allowanceLedgers: 100, asset: TIDEPOOL, unlabeledAsset: TIDEPOOL, now: () => clock, custodyBalance: async () => owed,
    sleep: async () => {
      polls += 1;
      land(chain, custody, shield);
      relayer.finish('shield-', 'confirmed');
    },
  });

  const tick = await d.run();
  expect(tick).toMatchObject({ queued: 1, moved: 1, submitted: true, confirmed: 1 });
  expect(polls).toBeLessThanOrEqual(4);
  const batch = (await dbs.confidential.query('SELECT lines, real_lines FROM shield_batches')).rows[0];
  expect(batch.real_lines).toBe(1);
  expect((batch.lines as Array<{ account: string; units: string }>).find((l) => l.account === ama.account)!.units).toBe('10000000');
  expect((batch.lines as Array<{ account: string; units: string }>).find((l) => l.account === kofi.account && l.units !== '0')).toBeUndefined();
  expect((await transfer(id)).status).toBe('COMPLETED');
  expect((await deposit(dep)).status).toBe('SHIELDING_PENDING');
  expect(await count("SELECT count(*)::int AS n FROM shield_credits WHERE kind = 'deposit' AND state = 'queued'")).toBe(1);
}, 120_000);

test('a move waits, with Public still held, while custody does not cover everything it owes', async () => {
  const chain = new ShieldFakeChain();
  const custody = new FakeCustody(chain);
  await shieldAccountReady(chain, custody);
  const ama = await user(chain);
  const pub = await publicAccount(ama.uid, 1_000_000);
  const priv = await privateAccount(ama.uid);
  await expect(requestMove(ama.uid, pub.id, priv, 1_000_001)).rejects.toThrow('insufficient_funds');
  const id = await requestMove(ama.uid, pub.id, priv, 1_000_000);

  const blind = await desk(chain, custody, new FakeRelayer()).run();
  expect(blind).toMatchObject({ moved: 0, covered: false });
  expect((await transfer(id)).error_code).toBe('custody_unavailable');

  await makeDue(id);
  const owed = await owedByCustody();
  const short = await desk(chain, custody, new FakeRelayer(), vault, async () => owed - 1n).run();
  expect(short).toMatchObject({ moved: 0, covered: false, funded: 0n });
  expect(await transfer(id)).toMatchObject({ status: 'PENDING', error_code: 'custody_short' });
  expect(await wallet(pub.ref)).toEqual({ posted: '1000000', held: '1000000' });
  expect(chain.deposits).toHaveLength(0);

  await makeDue(id);
  const unreadable = await desk(chain, custody, new FakeRelayer(), vault, async () => { throw new Error('rpc down'); }).run();
  expect(unreadable).toMatchObject({ moved: 0, covered: false });

  await makeDue(id);
  const covered = await desk(chain, custody, new FakeRelayer(), vault, async () => owed).run();
  expect(covered).toMatchObject({ moved: 1, covered: true, funded: 10_000_000n });
  expect(await wallet(pub.ref)).toEqual({ posted: '0', held: '0' });
}, 120_000);

test('a move whose private account never becomes ready is refunded once, after a day', async () => {
  const chain = new ShieldFakeChain();
  const custody = new FakeCustody(chain);
  await shieldAccountReady(chain, custody);
  const newcomer = await user(chain, { registered: false });
  const pub = await publicAccount(newcomer.uid, 3_000_000);
  const id = await requestMove(newcomer.uid, pub.id, await privateAccount(newcomer.uid), 3_000_000);
  const owed = await owedByCustody();
  const d = desk(chain, custody, new FakeRelayer(), vault, async () => owed);

  expect((await d.run()).moved).toBe(0);
  expect(await transfer(id)).toMatchObject({ status: 'PENDING', error_code: 'account_not_ready' });
  expect(await wallet(pub.ref)).toEqual({ posted: '3000000', held: '3000000' });

  clock += 86_401;
  await makeDue(id);
  await d.run();
  expect(await transfer(id)).toMatchObject({ status: 'FAILED', error_code: 'account_not_ready' });
  expect(await wallet(pub.ref)).toEqual({ posted: '3000000', held: '0' });
  expect((await dbs.bridge.query('select bridge.fail_private_move($1, $2) as s', [id, 'account_not_ready'])).rows[0].s).toBe('FAILED');
  expect((await dbs.bridge.query('select bridge.claim_private_move($1) as s', [id])).rows[0].s).toBe('FAILED');
  expect(await wallet(pub.ref)).toEqual({ posted: '3000000', held: '0' });
  expect(chain.deposits).toHaveLength(0);
  expect(await count("SELECT count(*)::int AS n FROM shield_credits WHERE kind = 'move'")).toBe(0);
}, 120_000);

test('with no batch window a lone deposit is credited in one pass', async () => {
  const chain = new ShieldFakeChain();
  const custody = new FakeCustody(chain);
  const relayer = new FakeRelayer();
  const shield = await shieldAccountReady(chain, custody);
  const esi = await user(chain);
  for (let i = 0; i < 3; i++) await user(chain);
  const dep = await settledDeposit(esi.uid, 2_500_000);
  let polls = 0;
  const d = new DepositShielding(dbs.confidential, dbs.bridge, accounts, chain, custody as never, relayer as never, vault, {
    ...SHIELD_DEFAULTS, windowSeconds: 0, jitterSeconds: 0, groupId: 1, allowanceLedgers: 100, asset: TIDEPOOL, unlabeledAsset: TIDEPOOL, now: () => clock,
    sleep: async () => {
      polls += 1;
      land(chain, custody, shield);
      relayer.finish('shield-', 'confirmed');
    },
  });

  const tick = await d.run();
  expect(tick).toMatchObject({ submitted: true });
  expect(polls).toBeLessThanOrEqual(4);
  expect((await deposit(dep)).status).toBe('CREDITED');
  const batch = (await dbs.confidential.query("SELECT lines FROM shield_batches WHERE state = 'confirmed' ORDER BY created_at DESC LIMIT 1")).rows[0];
  expect(batch.lines as unknown[]).toHaveLength(8);
}, 120_000);

test('a move larger than custody holds is not taken, and Public is released after ten minutes', async () => {
  const chain = new ShieldFakeChain();
  const custody = new FakeCustody(chain);
  await shieldAccountReady(chain, custody);
  const ama = await user(chain);
  const pub = await publicAccount(ama.uid, 1_000_000);
  const id = await requestMove(ama.uid, pub.id, await privateAccount(ama.uid), 1_000_000);
  await dbs.liveAdmin.query("update ledger.balances b set posted = 0 from ledger.accounts a where a.id = b.account_id and a.kind = 'CLEARING' and a.ref = 'stellar_settlement'");
  const d = desk(chain, custody, new FakeRelayer(), vault, async () => 9_999_999n);
  expect(await d.run()).toMatchObject({ moved: 0, covered: false, funded: 0n });
  expect(await transfer(id)).toMatchObject({ status: 'PENDING', error_code: 'custody_short' });
  expect(await wallet(pub.ref)).toEqual({ posted: '1000000', held: '1000000' });
  clock += 700;
  await makeDue(id);
  await d.run();
  expect(await transfer(id)).toMatchObject({ status: 'FAILED', error_code: 'custody_short' });
  expect(await wallet(pub.ref)).toEqual({ posted: '1000000', held: '0' });
}, 120_000);

test('a taken move that custody can no longer fund does not block others and is returned once', async () => {
  const chain = new ShieldFakeChain();
  const custody = new FakeCustody(chain);
  await shieldAccountReady(chain, custody);
  const ama = await user(chain);
  const kofi = await user(chain);
  const large = await publicAccount(ama.uid, 5_000_000);
  const small = await publicAccount(kofi.uid, 1_000_000);
  const stuck = await requestMove(ama.uid, large.id, await privateAccount(ama.uid), 5_000_000);
  const next = await requestMove(kofi.uid, small.id, await privateAccount(kofi.uid), 1_000_000);
  const relayer = new FakeRelayer();
  let held = 1_000_000_000_000n;
  let reads = 0;
  await desk(chain, custody, relayer, vault, async () => (++reads <= 2 ? held : 0n)).run();
  expect((await transfer(stuck)).status).toBe('PROCESSING');
  expect(chain.deposits).toHaveLength(0);
  await dbs.liveAdmin.query("update ledger.balances b set posted = 0 from ledger.accounts a where a.id = b.account_id and a.kind = 'CLEARING' and a.ref = 'stellar_settlement'");
  held = 40_000_000n;
  expect((await desk(chain, custody, relayer, vault, async () => held).run()).funded).toBeGreaterThan(0n);
  expect(chain.deposits.map((x) => x.units)).toEqual([10_000_000n]);
  expect((await transfer(next)).status).toBe('PROCESSING');
  clock += 700;
  await dbs.confidential.query("UPDATE shield_fundings SET state = 'sent' WHERE state = 'sending'");
  held = 0n;
  const d = desk(chain, custody, relayer, vault, async () => held);
  const credits = async () => count(`SELECT count(*)::int AS n FROM shield_credits WHERE deposit_id = '${stuck}' AND funding IS NULL`);
  expect(await credits()).toBe(1);
  await d.releaseUnfunded();
  await d.releaseUnfunded();
  expect(await transfer(stuck)).toMatchObject({ status: 'FAILED', error_code: 'custody_short' });
  expect(await wallet(large.ref)).toEqual({ posted: '5000000', held: '0' });
  expect(await credits()).toBe(0);
}, 120_000);
