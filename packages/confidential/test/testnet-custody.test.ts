import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Address, Keypair, xdr } from '@stellar/stellar-sdk';
import type { Pool } from 'pg';
import { instructionHash } from '../src/business/payroll';
import { CustodyRefused } from '../src/custody/custody';
import { CustodyBatchProver } from '../src/custody/batch-prover';
import { TreasurySetup } from '../src/custody/treasury';
import { SHIELD_SUBJECT, TESTNET_PASSPHRASE, TestnetCustodyRefused, TestnetKeyStore, fieldOf, refuseOutsideTestnet, testnetCustodyConfig, type TestnetKeyStoreOptions } from '../src/custody/testnet-keystore';
import { SHIELD_SCHEMA } from '../src/personal/shielding';
import { H, commit, mul, pointToHex } from '../src/personal/request-proof';
import { FakePersonalChain, TOKEN } from './personal-fixtures';
import { startTwoDatabases, type TwoDatabases } from './live-db';

const MAINNET = 'Public Global Stellar Network ; September 2015';
const LOCAL = 'Standalone Network ; February 2017';
const env = (name: string) => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} must point at the proving toolchain for this suite`);
  return v;
};
const TOOLCHAIN = { stellarRoot: env('OBIBA_STELLAR_ROOT'), nargo: env('NARGO'), bb: env('BB'), srs: env('SRS') };

function wrapKeyFile(mode = 0o600): string {
  const file = join(mkdtempSync(join(tmpdir(), 'obiba-wrap-')), 'wrap.key');
  writeFileSync(file, randomBytes(32).toString('hex'));
  chmodSync(file, mode);
  return file;
}

const silentPool = () => {
  const calls: string[] = [];
  return { pool: { query: async (sql: string) => { calls.push(sql); return { rows: [] }; } } as unknown as Pool, calls };
};

const options = (over: Partial<TestnetKeyStoreOptions> = {}): TestnetKeyStoreOptions => ({
  passphrase: TESTNET_PASSPHRASE, wrapKeyFile: wrapKeyFile(), token: TOKEN, toolchain: TOOLCHAIN, chain: new FakePersonalChain(),
  rpcPassphrase: async () => TESTNET_PASSPHRASE, now: () => Math.floor(Date.now() / 1000), ...over,
});

describe('the testnet payroll key store never runs outside testnet', () => {
  const original = process.env.NODE_ENV;
  afterEach(() => {
    process.env.NODE_ENV = original;
  });

  test('a production-mode server off testnet cannot initialize it, and nothing is read or written before the refusal', async () => {
    process.env.NODE_ENV = 'production';
    for (const passphrase of [MAINNET, LOCAL]) {
      const { pool, calls } = silentPool();
      let rpcAsked = false;
      await expect(TestnetKeyStore.open(pool, options({ passphrase, rpcPassphrase: async () => { rpcAsked = true; return TESTNET_PASSPHRASE; } }))).rejects.toBeInstanceOf(TestnetCustodyRefused);
      expect(calls).toEqual([]);
      expect(rpcAsked).toBe(false);
    }
  });

  test('only the Stellar testnet passphrase is accepted, and the RPC must agree', async () => {
    for (const passphrase of [MAINNET, LOCAL, `${TESTNET_PASSPHRASE} `]) {
      const { pool, calls } = silentPool();
      await expect(TestnetKeyStore.open(pool, options({ passphrase }))).rejects.toThrow('only works on Stellar testnet');
      expect(calls).toEqual([]);
    }
    const { pool, calls } = silentPool();
    await expect(TestnetKeyStore.open(pool, options({ rpcPassphrase: async () => MAINNET }))).rejects.toThrow('The RPC is not Stellar testnet');
    expect(calls).toEqual([]);
  });

  test('a wrap key readable by others is refused', async () => {
    const { pool, calls } = silentPool();
    await expect(TestnetKeyStore.open(pool, options({ wrapKeyFile: wrapKeyFile(0o644) }))).rejects.toThrow('readable by its owner only');
    expect(calls).toEqual([]);
  });

  test('the service configuration refuses any testnet key store setting off testnet, in any server mode', () => {
    const custodyEnv = {
      CONFIDENTIAL_TESTNET_CUSTODY_WRAP_KEY_FILE: '/x/wrap.key', CONFIDENTIAL_TESTNET_CUSTODY_STELLAR_ROOT: '/x', CONFIDENTIAL_TESTNET_CUSTODY_NARGO: '/x/nargo',
      CONFIDENTIAL_TESTNET_CUSTODY_BB: '/x/bb', CONFIDENTIAL_TESTNET_CUSTODY_SRS: '/x/srs',
    };
    expect(() => testnetCustodyConfig({ NODE_ENV: 'production', ...custodyEnv }, MAINNET)).toThrow(TestnetCustodyRefused);
    expect(() => testnetCustodyConfig({ NODE_ENV: 'production', CONFIDENTIAL_TESTNET_CUSTODY_BB: '/x/bb' }, MAINNET)).toThrow(TestnetCustodyRefused);
    expect(() => testnetCustodyConfig({ NODE_ENV: 'development', ...custodyEnv }, MAINNET)).toThrow(TestnetCustodyRefused);
    expect(() => testnetCustodyConfig({ NODE_ENV: 'production', ...custodyEnv }, LOCAL)).toThrow(TestnetCustodyRefused);
    expect(() => testnetCustodyConfig({ NODE_ENV: 'development', CONFIDENTIAL_TESTNET_CUSTODY_WRAP_KEY_FILE: '/x/wrap.key' }, TESTNET_PASSPHRASE)).toThrow('is required');
    expect(testnetCustodyConfig({ NODE_ENV: 'production' }, MAINNET)).toBeNull();
    expect(testnetCustodyConfig({ NODE_ENV: 'development', ...custodyEnv }, TESTNET_PASSPHRASE)).toMatchObject({ wrapKeyFile: '/x/wrap.key' });
    expect(testnetCustodyConfig({ NODE_ENV: 'production', ...custodyEnv }, TESTNET_PASSPHRASE)).toMatchObject({ wrapKeyFile: '/x/wrap.key' });
    expect(() => refuseOutsideTestnet(MAINNET)).toThrow('only works on Stellar testnet');
  });
});

describe('the testnet payroll key store with the real proving toolchain', () => {
  let dbs: TwoDatabases;
  let store: TestnetKeyStore;
  const chain = new FakePersonalChain();
  const point = () => pointToHex(mul(H, BigInt(`0x${randomBytes(31).toString('hex')}`))!);
  const businessId = randomUUID();
  const runId = randomUUID();
  const wrap = wrapKeyFile();

  beforeAll(async () => {
    dbs = await startTwoDatabases();
    store = await TestnetKeyStore.open(dbs.confidential, options({ chain, wrapKeyFile: wrap }));
  }, 600_000);

  afterAll(async () => {
    await dbs?.stop();
  });

  test('keys are generated inside the store: callers get public keys only, and nothing secret is stored in the clear', async () => {
    const handle = await store.generate('business_prover', businessId);
    expect(handle).toMatchObject({ purpose: 'business_prover', subject: businessId });
    expect(Object.keys(handle).sort()).toEqual(['account', 'keyRef', 'purpose', 'spendingKey', 'subject', 'viewingKey']);
    await expect(store.generate('business_prover', businessId)).resolves.toEqual(handle);
    const row = (await dbs.confidential.query('SELECT * FROM testnet_custody_keys WHERE key_ref = $1', [handle.keyRef])).rows[0];
    expect(row.network).toBe(TESTNET_PASSPHRASE);
    expect(JSON.stringify(row)).not.toMatch(/"sk"|"seed"/);
    expect(() => JSON.parse(Buffer.from(row.sealed, 'base64').toString('utf8'))).toThrow();
    const audit = (await dbs.confidential.query('SELECT action, outcome, reason FROM custody_audit WHERE key_ref = $1', [handle.keyRef])).rows;
    expect(audit).toEqual([{ action: 'generate', outcome: 'allowed', reason: null }]);
  }, 300_000);

  test('sealed key material cannot be used under another key reference or another wrap key', async () => {
    const handle = (await store.handle(businessId))!;
    const other = randomUUID();
    const copy = await store.generate('business_prover', other);
    await dbs.confidential.query('UPDATE testnet_custody_keys SET sealed = (SELECT sealed FROM testnet_custody_keys WHERE key_ref = $1) WHERE key_ref = $2', [handle.keyRef, copy.keyRef]);
    await expect(store.authorize(copy.keyRef, { kind: 'merge', latestLedger: 5_000 })).rejects.toThrow();
    const stranger = await TestnetKeyStore.open(dbs.confidential, options({ chain }));
    await expect(stranger.authorize(handle.keyRef, { kind: 'merge', latestLedger: 5_000 })).rejects.toThrow();
  }, 300_000);

  test('payroll signing is refused unless the run is approved for this key, and every refusal is audited', async () => {
    const handle = (await store.handle(businessId))!;
    await dbs.confidential.query("INSERT INTO businesses (id, name, created_by, created_at, treasury_account, privacy_mode) VALUES ($1, 'Custody Co', 'uid-owner', now(), $2, 'confidential')", [businessId, handle.account]);
    await dbs.confidential.query(
      "INSERT INTO payroll_runs (id, business_id, period, state, instruction_hash, payees, prepared_by, prepared_at, privacy) VALUES ($1, $2, '2026-12', 'pending_approval', $3, 1, 'uid-maker', now(), 'confidential')",
      [runId, businessId, 'a'.repeat(64)],
    );
    const line = { account: Keypair.random().publicKey(), viewingKey: point(), auditorKey: point(), units: 1n, data: 1n };
    const op = { kind: 'batch' as const, authorization: { businessId, runId, batch: 0 }, statement: 1n, lines: Array(8).fill(line), senderAuditorKey: point(), latestLedger: 5_000 };
    await expect(store.authorize(handle.keyRef, op)).rejects.toBeInstanceOf(CustodyRefused);
    await expect(store.authorize(handle.keyRef, { ...op, authorization: { businessId: randomUUID(), runId, batch: 0 } })).rejects.toBeInstanceOf(CustodyRefused);
    const denied = (await dbs.confidential.query("SELECT run_id, reason FROM custody_audit WHERE key_ref = $1 AND outcome = 'denied'", [handle.keyRef])).rows;
    expect(denied).toEqual([
      { run_id: runId, reason: 'payroll run is not approved for this key' },
      { run_id: runId, reason: 'payroll run is not approved for this key' },
    ]);
    await expect(store.authorize('tk-unknown', { kind: 'merge', latestLedger: 5_000 })).rejects.toThrow('Unknown key');
  }, 300_000);

  test('an approved run gets a real batch proof that the pinned on-chain batch key verifies, paying the recipient and padding back to the treasury', async () => {
    const handle = (await store.handle(businessId))!;
    const auditorId = 2001;
    chain.auditors.set(auditorId, { point: point(), account: handle.account });
    chain.registered.set(handle.account, { spendingKey: handle.spendingKey, viewingKey: handle.viewingKey, spendable: '0'.repeat(128), receiving: '0'.repeat(128), auditorId });
    const deposited = pointToHex(commit(50_000_000n, 0n)!);
    await expect(store.recordDeposits(handle.keyRef, [{ id: 'dep-1', units: 50_000_000n }])).rejects.toThrow('out of sync');
    chain.registered.set(handle.account, { ...chain.registered.get(handle.account)!, receiving: deposited });
    await store.recordDeposits(handle.keyRef, [{ id: 'dep-1', units: 50_000_000n }]);
    await store.recordDeposits(handle.keyRef, [{ id: 'dep-1', units: 50_000_000n }]);
    expect((await dbs.confidential.query('SELECT event_id, units FROM custody_deposits WHERE key_ref = $1', [handle.keyRef])).rows).toEqual([{ event_id: 'dep-1', units: '50000000' }]);
    const merges: string[] = [];
    const relayer = {
      async submit(operationId: string) { merges.push(operationId); chain.registered.set(handle.account, { ...chain.registered.get(handle.account)!, spendable: deposited, receiving: '0'.repeat(128) }); return { operationId } as never; },
      async job() { return { state: 'confirmed' } as never; },
    };
    const ama = Keypair.random().publicKey();
    chain.auditors.set(3001, { point: point(), account: ama });
    chain.registered.set(ama, { spendingKey: point(), viewingKey: point(), spendable: '0'.repeat(128), receiving: '0'.repeat(128), auditorId: 3001 });
    await dbs.confidential.query("UPDATE payroll_runs SET state = 'approved' WHERE id = $1", [runId]);
    const prover = new CustodyBatchProver(store, chain, relayer as never, { pollMs: 1, timeoutMs: 5_000 });
    const request = await prover.prove({ businessId, runId, batch: 0, treasury: handle.account, recipients: [ama], units: [20_000_000n] });
    expect(merges).toHaveLength(1);
    expect(request).toMatchObject({ contract: TOKEN, fn: 'confidential_transfer_batch' });
    const vec = (v: xdr.ScVal): xdr.ScVal[] => (v.type === 'scvVec' ? v.vec ?? [] : []);
    const raw = (v: xdr.ScVal): Buffer => (v.type === 'scvBytes' ? Buffer.from(v.bytes.value) : Buffer.alloc(0));
    const field = (m: xdr.ScVal, k: string): xdr.ScVal => (m.type === 'scvMap' ? (m.map ?? []).find((e) => e.key.type === 'scvSymbol' && e.key.sym.toString() === k)!.val : m);
    const to = vec(xdr.ScVal.fromXDR(request.args[1]!, 'base64')).map((v) => Address.fromScVal(v).toString());
    expect(to).toEqual([ama, ...Array(7).fill(handle.account)]);
    const data = xdr.ScVal.fromXDR(raw(xdr.ScVal.fromXDR(request.args[2]!, 'base64')));
    expect(raw(field(data, 'proof')).length).toBeGreaterThan(1_000);
    const payload = field(data, 'payload');
    expect(vec(field(payload, 'lines'))).toHaveLength(8);
    expect(payload.toXDR('hex')).not.toContain((20_000_000n).toString(16).padStart(64, '0'));
    const audit = (await dbs.confidential.query("SELECT action, run_id FROM custody_audit WHERE key_ref = $1 AND outcome = 'allowed' ORDER BY id", [handle.keyRef])).rows;
    expect(audit).toEqual([{ action: 'generate', run_id: null }, { action: 'deposit', run_id: null }, { action: 'merge', run_id: null }, { action: 'batch', run_id: runId }]);
    const sealedState = (await dbs.confidential.query('SELECT state FROM testnet_custody_keys WHERE key_ref = $1', [handle.keyRef])).rows[0].state as string;
    expect(sealedState).not.toContain('30000000');
  }, 600_000);

  test('a new business gets its treasury without anyone connecting it, and deposits into it are tracked once', async () => {
    const business = randomUUID();
    await dbs.confidential.query("INSERT INTO businesses (id, name, created_by, created_at, privacy_mode) VALUES ($1, 'Auto Co', 'uid-owner', now(), 'confidential')", [business]);
    const auditorPoint = point();
    await dbs.confidential.query('INSERT INTO auditor_key_pool (auditor_id, point) VALUES (4001, $1)', [auditorPoint]);
    const jobs = new Map<string, { state: string; caller: unknown; fn: string }>();
    const relayer = {
      async submit(operationId: string, request: { fn: string }, caller: unknown) { jobs.set(operationId, { state: 'submitted', caller, fn: request.fn }); return { operationId } as never; },
      async job(operationId: string) { return jobs.get(operationId) as never; },
    };
    const setup = new TreasurySetup(dbs.confidential, store, chain, relayer as never, { groupId: 7, allowanceLedgers: 100, maxAttempts: 2, now: () => Math.floor(Date.now() / 1000) });
    expect(await setup.provision()).toBe(0);
    const handle = (await store.handle(business))!;
    expect(chain.calls).toEqual(expect.arrayContaining([`create:${handle.account}`, 'bind:4001', 'allow:4001:7']));
    expect([...jobs.entries()].map(([id, j]) => [id, j.fn, j.caller])).toEqual([[`treasury-register-${business}-0`, 'register', { kind: 'business', id: business, account: handle.account }]]);
    await setup.provision();
    expect(jobs.size).toBe(1);
    jobs.get(`treasury-register-${business}-0`)!.state = 'failed';
    await setup.provision();
    expect([...jobs.keys()]).toEqual([`treasury-register-${business}-0`, `treasury-register-${business}-1`]);
    jobs.get(`treasury-register-${business}-1`)!.state = 'failed';
    expect(await setup.provision()).toBe(0);
    expect(jobs.size).toBe(2);
    expect((await dbs.confidential.query('SELECT treasury_account FROM businesses WHERE id = $1', [business])).rows[0].treasury_account).toBeNull();
    chain.registered.set(handle.account, { spendingKey: handle.spendingKey, viewingKey: handle.viewingKey, spendable: '0'.repeat(128), receiving: '0'.repeat(128), auditorId: 4001 });
    expect(await setup.provision()).toBe(1);
    expect((await dbs.confidential.query('SELECT treasury_account FROM businesses WHERE id = $1', [business])).rows[0].treasury_account).toBe(handle.account);
    expect((await dbs.confidential.query("SELECT uid FROM auditor_key_pool WHERE auditor_id = 4001")).rows[0].uid).toBe(`business:${business}`);
    const amount = (units: bigint) => xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('amount'), val: xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: units })) })]).toXDR('base64');
    const topic = (v: xdr.ScVal) => v.toXDR('base64');
    const deposit = (id: string, ledger: number, to: string, units: bigint) => dbs.confidential.query(
      "INSERT INTO chain_events (id, stream, ledger, contract, topics, value, tx_hash, closed_at, source) VALUES ($1, 's', $2, $3, $4, $5, $6, 1, 'primary')",
      [id, ledger, TOKEN, JSON.stringify([topic(xdr.ScVal.scvSymbol('deposit')), topic(new Address(Keypair.random().publicKey()).toScVal()), topic(new Address(to).toScVal())]), amount(units), 'd'.repeat(64)],
    );
    await deposit('auto-dep-1', 90, handle.account, 7_000_000n);
    await deposit('auto-dep-2', 91, Keypair.random().publicKey(), 9_000_000n);
    chain.registered.set(handle.account, { ...chain.registered.get(handle.account)!, receiving: pointToHex(commit(7_000_000n, 0n)!) });
    expect(await setup.recordDeposits()).toBe(1);
    expect(await setup.recordDeposits()).toBe(0);
    expect((await dbs.confidential.query('SELECT event_id, units FROM custody_deposits WHERE key_ref = $1', [handle.keyRef])).rows).toEqual([{ event_id: 'auto-dep-1', units: '7000000' }]);
  }, 600_000);
  test('an explicitly approved external payout gets a real withdrawal proof and binds its destination and amount', async () => {
    const subject = randomUUID();
    const publicRun = randomUUID();
    const employee = randomUUID();
    const destination = Keypair.random().publicKey();
    const handle = await store.generate('business_prover', subject);
    const auditorId = 9001;
    const auditorKey = point();
    chain.auditors.set(auditorId, { point: auditorKey, account: handle.account });
    chain.registered.set(handle.account, { spendingKey: handle.spendingKey, viewingKey: handle.viewingKey, spendable: '0'.repeat(128), receiving: '0'.repeat(128), auditorId });
    const deposited = pointToHex(commit(50_000_000n, 0n)!);
    chain.registered.set(handle.account, { ...chain.registered.get(handle.account)!, receiving: deposited });
    await store.recordDeposits(handle.keyRef, [{ id: 'external-deposit', units: 50_000_000n }]);
    chain.registered.set(handle.account, { ...chain.registered.get(handle.account)!, receiving: '0'.repeat(128), spendable: deposited });
    await store.afterMerge(handle.keyRef);
    await dbs.confidential.query("INSERT INTO businesses (id, name, privacy_mode, treasury_account, created_by, created_at) VALUES ($1, 'External test', 'confidential', $2, 'maker', now())", [subject, handle.account]);
    await dbs.confidential.query("INSERT INTO employees (id, business_id, name, contact_kind, contact, state, recipient_kind, wallet, network, asset, created_by, created_at) VALUES ($1, $2, 'External recipient', 'wallet', $3, 'linked', 'external_wallet', $3, 'stellar-testnet', 'USDC', 'maker', now())", [employee, subject, destination]);
    const item = { employee_id: employee, uid: null, account: destination, units: '20000000', privacy: 'public' as const, route: 'stellar_public', asset: 'USDC', recipient_kind: 'external_wallet', network: 'stellar-testnet' };
    const hash = instructionHash({ businessId: subject, period: '2030-01', token: TOKEN, treasury: handle.account, privacy: 'confidential' }, [item]);
    await dbs.confidential.query("INSERT INTO payroll_runs (id, business_id, period, state, instruction_hash, payees, prepared_by, prepared_at, decided_by, privacy, public_confirmed, public_approved) VALUES ($1, $2, '2030-01', 'approved', $3, 1, 'maker', now(), 'checker', 'confidential', true, true)", [publicRun, subject, hash]);
    await dbs.confidential.query("INSERT INTO payroll_items (run_id, employee_id, uid, account, units, state, privacy, route, recipient_kind, asset, verified_at) VALUES ($1, $2, NULL, $3, 20000000, 'pending', 'public', 'stellar_public', 'external_wallet', 'USDC', now())", [publicRun, employee, destination]);
    const operation = { kind: 'public' as const, authorization: { businessId: subject, runId: publicRun, batch: 0 }, account: destination, units: 20_000_000n, senderAuditorKey: auditorKey, latestLedger: 5000 };
    await expect(store.authorize(handle.keyRef, { ...operation, account: Keypair.random().publicKey() })).rejects.toThrow('not approved');
    await expect(store.authorize(handle.keyRef, { ...operation, units: 1n })).rejects.toThrow('not approved');
    const request = await store.authorize(handle.keyRef, operation);
    expect(request.fn).toBe('withdraw');
    expect(Address.fromScVal(xdr.ScVal.fromXDR(request.args[1]!, 'base64')).toString()).toBe(destination);
    const amount = xdr.ScVal.fromXDR(request.args[2]!, 'base64');
    expect(amount.type).toBe('scvI128');
    expect(request.auth).toHaveLength(1);
  }, 600_000);


  test('a shield batch gets a real proof only for its exact approved lines, from the shield key, and hides every amount', async () => {
    await dbs.confidential.query(SHIELD_SCHEMA);
    const handle = await store.generate('business_prover', SHIELD_SUBJECT);
    const auditorId = 5001;
    chain.auditors.set(auditorId, { point: point(), account: handle.account });
    const deposited = pointToHex(commit(30_000_000n, 0n)!);
    chain.registered.set(handle.account, { spendingKey: handle.spendingKey, viewingKey: handle.viewingKey, spendable: '0'.repeat(128), receiving: deposited, auditorId });
    await store.recordDeposits(handle.keyRef, [{ id: 'shield-dep-1', units: 30_000_000n }]);
    expect((await store.authorize(handle.keyRef, { kind: 'merge', latestLedger: 5_000 })).fn).toBe('merge');
    chain.registered.set(handle.account, { ...chain.registered.get(handle.account)!, spendable: deposited, receiving: '0'.repeat(128) });
    await store.afterMerge(handle.keyRef);
    expect(await store.balance(handle.keyRef)).toEqual({ spendable: 30_000_000n, receiving: 0n });
    let next = 5100;
    const person = (units: bigint) => {
      const account = Keypair.random().publicKey();
      const auditorKey = point();
      next += 1;
      chain.auditors.set(next, { point: auditorKey, account });
      return { account, viewingKey: point(), auditorKey, units };
    };
    const self = { account: handle.account, viewingKey: handle.viewingKey, auditorKey: chain.auditors.get(auditorId)!.point, units: 0n };
    const lines = [person(0n), self, person(2_883_237n), person(0n), self, person(14_423_477n), self, person(0n)];
    const batchId = randomBytes(12).toString('hex');
    await dbs.confidential.query("INSERT INTO shield_batches (id, state, lines, real_lines, created_at) VALUES ($1, 'proving', $2, 2, now())", [
      batchId, JSON.stringify(lines.map((l) => ({ account: l.account, units: l.units.toString() }))),
    ]);
    const op = {
      kind: 'shield_batch' as const, batchId, statement: fieldOf(`shield:${batchId}`),
      lines: lines.map((l, i) => ({ ...l, data: fieldOf(`shield:${batchId}:${i}`) })), senderAuditorKey: self.auditorKey, latestLedger: 5_000,
    };
    await expect(store.authorize(handle.keyRef, { ...op, lines: op.lines.map((l, i) => (i === 2 ? { ...l, units: l.units + 1n } : l)) })).rejects.toBeInstanceOf(CustodyRefused);
    await expect(store.authorize(handle.keyRef, { ...op, lines: [op.lines[1]!, op.lines[0]!, ...op.lines.slice(2)] })).rejects.toBeInstanceOf(CustodyRefused);
    const other = await store.generate('business_prover', randomUUID());
    await expect(store.authorize(other.keyRef, op)).rejects.toBeInstanceOf(CustodyRefused);

    const request = await store.authorize(handle.keyRef, op);
    expect(request).toMatchObject({ contract: TOKEN, fn: 'confidential_transfer_batch' });
    const vec = (v: xdr.ScVal): xdr.ScVal[] => (v.type === 'scvVec' ? v.vec ?? [] : []);
    const raw = (v: xdr.ScVal): Buffer => (v.type === 'scvBytes' ? Buffer.from(v.bytes.value) : Buffer.alloc(0));
    const field = (m: xdr.ScVal, k: string): xdr.ScVal => (m.type === 'scvMap' ? (m.map ?? []).find((e) => e.key.type === 'scvSymbol' && e.key.sym.toString() === k)!.val : m);
    expect(Address.fromScVal(xdr.ScVal.fromXDR(request.args[0]!, 'base64')).toString()).toBe(handle.account);
    expect(vec(xdr.ScVal.fromXDR(request.args[1]!, 'base64')).map((v) => Address.fromScVal(v).toString())).toEqual(lines.map((l) => l.account));
    const data = xdr.ScVal.fromXDR(raw(xdr.ScVal.fromXDR(request.args[2]!, 'base64')));
    expect(raw(field(data, 'proof')).length).toBeGreaterThan(1_000);
    const payload = field(data, 'payload').toXDR('hex');
    for (const units of [2_883_237n, 14_423_477n, 17_306_714n, 30_000_000n - 17_306_714n]) expect(payload).not.toContain(units.toString(16).padStart(64, '0'));
    expect(await store.balance(handle.keyRef)).toEqual({ spendable: 30_000_000n - 17_306_714n, receiving: 0n });

    await dbs.confidential.query("UPDATE shield_batches SET state = 'submitted' WHERE id = $1", [batchId]);
    await expect(store.authorize(handle.keyRef, op)).rejects.toBeInstanceOf(CustodyRefused);
    const denied = (await dbs.confidential.query("SELECT key_ref, run_id, reason FROM custody_audit WHERE action = 'shield_batch' AND outcome = 'denied' ORDER BY id")).rows;
    expect(denied).toEqual([
      { key_ref: handle.keyRef, run_id: batchId, reason: 'shield batch is not approved for this key' },
      { key_ref: handle.keyRef, run_id: batchId, reason: 'shield batch is not approved for this key' },
      { key_ref: other.keyRef, run_id: batchId, reason: 'shield batch is not approved for this key' },
      { key_ref: handle.keyRef, run_id: batchId, reason: 'shield batch is not approved for this key' },
    ]);
    const allowed = (await dbs.confidential.query("SELECT run_id, reason FROM custody_audit WHERE key_ref = $1 AND action = 'shield_batch' AND outcome = 'allowed'", [handle.keyRef])).rows;
    expect(allowed).toEqual([{ run_id: batchId, reason: 'shield batch' }]);
  }, 600_000);
});
