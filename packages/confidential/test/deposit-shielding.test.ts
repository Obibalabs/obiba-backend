import { randomBytes, randomUUID } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import type { CustodyOperation, KeyHandle } from '../src/custody/custody';
import { IDENTITY, SHIELD_SUBJECT } from '../src/custody/testnet-keystore';
import { DepositShielding, SHIELD_DEFAULTS, SHIELD_SCHEMA, type ShieldChain } from '../src/personal/shielding';
import type { InvocationRequest } from '../src/soroban';
import { FakePersonalChain } from './personal-fixtures';
import { startTwoDatabases, type TwoDatabases } from './live-db';

const point = () => randomBytes(64).toString('hex');
let dbs: TwoDatabases;
let clock = 1_970_000_000;
let seq = 0;

class ShieldFakeChain extends FakePersonalChain implements ShieldChain {
  deposits: Array<{ to: string; units: bigint; hash: string }> = [];
  settled = new Map<string, 'sent' | 'failed' | 'sending'>();
  async prepareDeposit(_source: Keypair, account: string, units: bigint) {
    const hash = randomBytes(32).toString('hex');
    this.deposits.push({ to: account, units, hash });
    return { envelope: `env-${hash}`, hash };
  }
  async settleDeposit(envelope: string) {
    return this.settled.get(envelope.slice(4)) ?? 'sending';
  }
}

class FakeCustody {
  handles = new Map<string, KeyHandle>();
  signed: CustodyOperation[] = [];
  spendable = 100_000_000_000n;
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

async function settledDeposit(uid: string, units: number): Promise<string> {
  const { rows } = await dbs.liveAdmin.query(
    `insert into ops.deposits(uid, origin_asset, deposit_address, amount_in, min_amount_out, quote, status, destination_chain, destination_network, destination_address,
                              destination_tx_hash, requires_shielding, privacy_mode, actual_settled_amount, shielding_status, shielding_next_at)
     values ($1, 'nep141:x', $2, '1', 1, '{}'::jsonb, 'SHIELDING_PENDING', 'stellar', 'stellar-testnet', 'GCUSTODY', $3, true, 'confidential', $4, 'PENDING', now())
     returning id`,
    [uid, `0x${randomBytes(20).toString('hex')}`, randomBytes(32).toString('hex'), units],
  );
  return rows[0].id;
}

const deposit = (id: string) => dbs.liveAdmin.query('select * from ops.deposits where id = $1', [id]).then((r) => r.rows[0]);

function desk(chain: ShieldFakeChain, custody: FakeCustody, relayer: FakeRelayer, funder: Keypair | null = null) {
  return new DepositShielding(dbs.confidential, dbs.bridge, accounts, chain, custody as never, relayer as never, funder, {
    ...SHIELD_DEFAULTS, groupId: 1, allowanceLedgers: 100, now: () => clock, sleep: async () => undefined,
  });
}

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
  await dbs.confidential.query('TRUNCATE shield_credits, shield_batches, shield_topups');
  await dbs.liveAdmin.query("update ops.deposits set status = 'CREDITED' where status = 'SHIELDING_PENDING'");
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
  expect([...relayer.jobs.keys()]).toEqual(['shield-register-0']);
  expect(relayer.jobs.get('shield-register-0')!.caller).toEqual({ kind: 'business', id: SHIELD_SUBJECT, account: handle.account });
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

test('deposits are credited in a padded, shuffled batch with hidden amounts and decoy recipients, once', async () => {
  const chain = new ShieldFakeChain();
  const custody = new FakeCustody(chain);
  const relayer = new FakeRelayer();
  const shield = await shieldAccountReady(chain, custody);
  const ama = await user(chain);
  const kofi = await user(chain);
  const others = [await user(chain), await user(chain), await user(chain)];
  const a = await settledDeposit(ama.uid, 2_883_237);
  const k = await settledDeposit(kofi.uid, 14_423_477);
  const d = desk(chain, custody, relayer);

  const first = await d.run();
  expect(first).toMatchObject({ queued: 2, submitted: false });
  expect((await deposit(a)).shielding_claimed_at).not.toBeNull();
  expect((await deposit(a)).status).toBe('SHIELDING_PENDING');

  clock += 300;
  const second = await d.run();
  expect(second.submitted).toBe(true);
  const batches = (await dbs.confidential.query("SELECT id, lines, real_lines, state FROM shield_batches")).rows;
  expect(batches).toHaveLength(1);
  const lines = batches[0].lines as Array<{ account: string; units: string }>;
  expect(lines).toHaveLength(8);
  expect(batches[0].real_lines).toBe(2);
  const byAccount = new Map(lines.map((l) => [l.account, l.units]));
  expect(byAccount.get(ama.account)).toBe('2883237');
  expect(byAccount.get(kofi.account)).toBe('14423477');
  const decoys = lines.filter((l) => others.some((o) => o.account === l.account));
  expect(decoys.length).toBeGreaterThanOrEqual(1);
  expect(decoys.every((l) => l.units === '0')).toBe(true);
  expect(new Set(lines.filter((l) => l.account !== shield.account).map((l) => l.account)).size).toBe(lines.filter((l) => l.account !== shield.account).length);
  expect(lines.filter((l) => l.units !== '0')).toHaveLength(2);
  const signed = custody.signed.find((o) => o.kind === 'shield_batch')!;
  expect(signed.kind === 'shield_batch' && signed.lines.map((l) => l.account)).toEqual(lines.map((l) => l.account));
  expect([...relayer.jobs.values()].find((j) => j.request.fn === 'confidential_transfer_batch')!.caller).toEqual({ kind: 'business', id: SHIELD_SUBJECT, account: shield.account });

  await d.run();
  expect((await dbs.confidential.query("SELECT count(*)::int AS n FROM shield_batches")).rows[0].n).toBe(1);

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
}, 120_000);

test('a failed relay puts the credit back and a new batch pays it once', async () => {
  const chain = new ShieldFakeChain();
  const custody = new FakeCustody(chain);
  const relayer = new FakeRelayer();
  await shieldAccountReady(chain, custody);
  const efua = await user(chain);
  const id = await settledDeposit(efua.uid, 5_000_000);
  const d = desk(chain, custody, relayer);
  await d.run();
  clock += 300;
  expect((await d.run()).submitted).toBe(true);
  relayer.finish('shield-', 'failed');
  await d.run();
  const after = (await dbs.confidential.query('SELECT state, batch_id FROM shield_credits WHERE deposit_id = $1', [id])).rows[0];
  expect(after.state).toBe('batched');
  const states = (await dbs.confidential.query('SELECT state FROM shield_batches ORDER BY created_at')).rows.map((r) => r.state);
  expect(states).toEqual(['failed', 'submitted']);
  relayer.finish('shield-', 'confirmed');
  await d.run();
  expect((await deposit(id)).status).toBe('CREDITED');
  expect((await dbs.confidential.query("SELECT count(*)::int AS n FROM shield_credits WHERE state = 'confirmed'")).rows[0].n).toBe(1);
}, 120_000);

test('the omnibus float is topped up in round amounts, not per deposit, and never twice at once', async () => {
  const chain = new ShieldFakeChain();
  const custody = new FakeCustody(chain);
  custody.spendable = 0n;
  const relayer = new FakeRelayer();
  const shield = await shieldAccountReady(chain, custody);
  const funder = Keypair.random();
  const yaw = await user(chain);
  await settledDeposit(yaw.uid, 14_423_477);
  const d = desk(chain, custody, relayer, funder);
  await d.run();
  expect(chain.deposits).toHaveLength(1);
  expect(chain.deposits[0]!.to).toBe(shield.account);
  expect(chain.deposits[0]!.units % SHIELD_DEFAULTS.topUpUnits).toBe(0n);
  expect(chain.deposits[0]!.units).toBeGreaterThanOrEqual(SHIELD_DEFAULTS.lowWaterUnits + 14_423_477n);
  clock += 300;
  await d.run();
  expect(chain.deposits).toHaveLength(1);
  expect((await dbs.confidential.query('SELECT count(*)::int AS n FROM shield_batches')).rows[0].n).toBe(0);
  chain.settled.set(chain.deposits[0]!.hash, 'sent');
  custody.receiving = chain.deposits[0]!.units;
  chain.registered.set(shield.account, { ...chain.registered.get(shield.account)!, receiving: point() });
  await d.run();
  expect(chain.deposits).toHaveLength(1);
  expect((await dbs.confidential.query("SELECT state FROM shield_topups")).rows).toEqual([{ state: 'sent' }]);
  expect([...relayer.jobs.keys()].some((k) => k.startsWith('shield-merge-'))).toBe(true);
}, 120_000);
