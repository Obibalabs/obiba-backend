import { createHash, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto';
import {
  CIRCLE_SEPOLIA_USDC, normalizeHex, passkeyPoint, splitU256, STARKNET_SEPOLIA_CHAIN_ID, StarknetPasskeyRotations, Strk20SubmissionRejected,
  strk20InvokeDigest, type RpcStarknetClient, type Strk20Invoke,
} from '@obiba/starknet-service';
import { withUserTx } from '@obiba/db';
import { KeyPair } from 'near-api-js';
import { startDb, type Harness } from '../../../packages/db/test/harness';
import { PasskeysResolver } from '../src/modules/passkeys.resolver';
import { SavingsPasskeyResolver } from '../src/modules/savings-passkey.resolver';
import { WebAuthnService } from '../src/security/webauthn';
import { SoftAuthenticator } from './webauthn-authenticator';

const ORIGIN = 'https://app.obiba.test';
const RP = 'app.obiba.test';
const rpHash = BigInt('0x' + createHash('sha256').update(RP).digest('hex'));
const asset = normalizeHex(CIRCLE_SEPOLIA_USDC.address);
const VALID = '0x56414c4944';
const LOW = (1n << 128n) - 1n;
const ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const wrap = () => ({ wrappedKey: randomBytes(48).toString('base64'), wrapIv: randomBytes(12).toString('base64') });
const b64url = (n: number) => randomBytes(n).toString('base64url').slice(0, n);

let db: Harness;
let seq = 0;

class Chain {
  nonce = 5n;
  gas = 0n;
  readonly transfers: string[] = [];
  readonly submitted: string[] = [];
  drop = false;
  constructor(public bound: { x: string; y: string }) {}

  valid(digest: string, sig: string[]): boolean {
    const n = sig.map(BigInt);
    if (n[0] !== 2n) return false;
    const r = n[1]! + (n[2]! << 128n);
    const s = n[3]! + (n[4]! << 128n);
    if (s > ORDER / 2n) return false;
    const len = Number(n[7]);
    const auth = Buffer.from(n.slice(8, 8 + len).map(Number));
    const client = Buffer.from(n.slice(9 + len).map(Number));
    if ((auth[32]! & 5) !== 5 || BigInt('0x' + auth.subarray(0, 32).toString('hex')) !== rpHash) return false;
    const data = JSON.parse(client.toString()) as { type: string; challenge: string };
    if (data.type !== 'webauthn.get' || data.challenge !== Buffer.from(digest.slice(2).padStart(64, '0'), 'hex').toString('base64url')) return false;
    const coordinate = (v: string) => Buffer.from(v.slice(2).padStart(64, '0'), 'hex').toString('base64url');
    const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: coordinate(this.bound.x), y: coordinate(this.bound.y) }, format: 'jwk' });
    const raw = Buffer.from(r.toString(16).padStart(64, '0') + s.toString(16).padStart(64, '0'), 'hex');
    return verify('sha256', Buffer.concat([auth, createHash('sha256').update(client).digest()]), { key, dsaEncoding: 'ieee-p1363' }, raw);
  }

  async callContract(_address: string, entrypoint: string, calldata: string[]): Promise<string[]> {
    if (entrypoint === 'get_passkey_rp_id_hash') return splitU256(rpHash);
    if (entrypoint === 'balance_of') return splitU256(this.gas);
    if (entrypoint === 'get_passkey') return ['0x1', ...splitU256(BigInt(this.bound.x)), ...splitU256(BigInt(this.bound.y))];
    if (entrypoint === 'is_valid_signature') return [this.valid(calldata[0]!, calldata.slice(2)) ? VALID : '0x0'];
    throw new Error('Unexpected call ' + entrypoint);
  }
  callContractAt(address: string, entrypoint: string, calldata: string[]) { return this.callContract(address, entrypoint, calldata); }
  async getNonceAt() { return '0x' + this.nonce.toString(16); }
  async getGasPrices() { return { l1_gas: 10n ** 14n, l1_data_gas: 10n ** 5n, l2_gas: 4n * 10n ** 9n }; }
  async getBlockNumber() { return 9; }
  async getBlockHashAt() { return '0x99'; }
  async getTransactionReceipt() { return null; }
  async submitRelayedCalls(input: { calls: Array<{ entrypoint: string; calldata: string[] }> }) {
    this.transfers.push(input.calls[0]!.calldata[1]!);
    this.gas += BigInt(input.calls[0]!.calldata[1]!);
    return { txHash: '0xf1' };
  }
  async submitSignedInvoke(tx: Strk20Invoke) {
    const digest = strk20InvokeDigest(tx);
    if (BigInt(tx.nonce) !== this.nonce || !this.valid(digest, tx.signature)) throw new Strk20SubmissionRejected('refused');
    this.submitted.push(digest);
    if (this.drop) return digest;
    const [x0, x1, y0, y1] = tx.calldata.slice(4).map(BigInt);
    this.bound = { x: normalizeHex('0x' + (x0! + (x1! << 128n)).toString(16)), y: normalizeHex('0x' + (y0! + (y1! << 128n)).toString(16)) };
    this.nonce += 1n;
    return digest;
  }
}

const cose = (a: SoftAuthenticator) => (a as unknown as { cose: Buffer }).cose.toString('base64url');

async function addPasskey(uid: string, status = 'active', usable: string | null = null) {
  seq += 1;
  const auth = new SoftAuthenticator(ORIGIN, RP);
  const device = KeyPair.fromRandom('ed25519').getPublicKey().toString();
  const live = status !== 'revoked';
  const id = randomUUID();
  await db.admin.query("insert into identity.devices(uid, public_key, status, kind) values ($1, $2, $3, 'passkey')", [uid, device, status]);
  await db.admin.query(
    `insert into identity.passkeys(id, uid, credential_id, public_key, device_public_key, wrapped_key, wrap_iv, prf_salt, status, usable_at, revoked_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, case when $9 = 'revoked' then now() end)`,
    [id, uid, auth.id, cose(auth), device, live ? randomBytes(48).toString('base64') : null, live ? randomBytes(12).toString('base64') : null, b64url(43), status, usable],
  );
  return { id, auth, device, point: passkeyPoint(cose(auth))! };
}

async function seed(units = 1_000_000) {
  seq += 1;
  const uid = `uid-move-${String(seq).padStart(4, '0')}`;
  await db.admin.query("insert into identity.users(uid, display_name, email) values ($1, 'Ama', $1 || '@example.com')", [uid]);
  await db.admin.query("insert into chain.accounts(account_id, uid, status) values ('u-' || left(md5($1), 10) || '.obibajk.near', $1, 'active')", [uid]);
  const old = await addPasskey(uid);
  const accountId = randomUUID();
  const address = '0x' + (0x7000 + seq).toString(16);
  await db.admin.query(
    `insert into starknet.accounts(id, owner_uid, account_class, smart_account_address, stark_public_key, asset_contract, gateway_contract, ledger_contract,
       passkey_enabled, passkey_x, passkey_y, gateway_admitted, can_receive, status, public_balance_units)
     values ($1, $2, 'PERSONAL', $3, '0x0', $4, '0x66', '0x67', true, $5, $6, true, true, 'ACTIVE', $7)`,
    [accountId, uid, address, asset, old.point.x, old.point.y, units],
  );
  await db.admin.query(
    `insert into starknet.account_provisioning(owner_uid, chain_id, asset_contract, passkey_id, deployment_address, account_id, next_attempt_at)
     values ($1, $2, $3, $4, $5, $6, now())`, [uid, STARKNET_SEPOLIA_CHAIN_ID, asset, old.id, address, accountId]);
  const backup = wrap();
  await db.admin.query("insert into starknet.savings_key_backups(account_id, passkey_id, tongo_x, tongo_y, wrapped_key, wrap_iv) values ($1, $2, '0x1', '0x2', $3, $4)",
    [accountId, old.id, backup.wrappedKey, backup.wrapIv]);
  await db.admin.query(
    "insert into starknet.strk20_viewing_keys(account_address, account_id, owner_uid, kek_id, sealed) values ($1, $2, $3, '0123456789abcdef', decode(repeat('00', 60), 'hex'))",
    [address, accountId, uid]);
  const chain = new Chain(old.point);
  const enabled = { config: { chainId: STARKNET_SEPOLIA_CHAIN_ID }, chain };
  const moves = new SavingsPasskeyResolver({ enabled: true, requireEnabled: () => enabled } as never, db.as.app, new WebAuthnService({ APP_ORIGIN: ORIGIN } as never, null as never));
  const worker = new StarknetPasskeyRotations(db.as.worker, chain as unknown as RpcStarknetClient);
  return { uid, accountId, old, backup, chain, moves, worker };
}
type Seeded = Awaited<ReturnType<typeof seed>>;

const req = (uid: string) => ({ headers: { authorization: 'Bearer x' }, identity: { uid, authTime: Math.floor(Date.now() / 1000) } }) as never;
const outcome = (run: Promise<unknown>) => run.then(() => null, (e: { extensions?: { code?: string; field?: string }; message?: string }) =>
  e.extensions ? [e.extensions.code, e.extensions.field].filter(Boolean).join(':') : e.message);
const challenge = (digest: string) => Buffer.from(digest.slice(2).padStart(64, '0'), 'hex').toString('base64url');

function felts(responseJson: string): string[] {
  const { response } = JSON.parse(responseJson) as { response: Record<'authenticatorData' | 'clientDataJSON' | 'signature', string> };
  const auth = Buffer.from(response.authenticatorData, 'base64url');
  const client = Buffer.from(response.clientDataJSON, 'base64url');
  const der = Buffer.from(response.signature, 'base64url');
  const rLen = der[3]!;
  const r = BigInt('0x' + der.subarray(4, 4 + rLen).toString('hex'));
  const high = BigInt('0x' + der.subarray(6 + rLen).toString('hex'));
  const s = high > ORDER / 2n ? ORDER - high : high;
  return [2n, r & LOW, r >> 128n, s & LOW, s >> 128n, client.indexOf('"type"'), client.indexOf('"challenge"'), auth.length, ...auth, client.length, ...client]
    .map((v) => '0x' + v.toString(16));
}

async function authorize(a: Seeded, signer: SoftAuthenticator, target: SoftAuthenticator, digest: string, over: { wrapped?: ReturnType<typeof wrap> | null } = {}) {
  const wrapped = over.wrapped === undefined ? wrap() : over.wrapped;
  return { wrapped, run: a.moves.authorizeSavingsPasskeyMove(req(a.uid), {
    digest, signature: felts(signer.assert({ challenge: challenge(digest) })), responseJson: target.assert({ challenge: challenge(digest) }), ...(wrapped ?? {}),
  }) };
}
const state = async (uid: string, device: string) =>
  (await withUserTx(db.as.app, uid, (c) => c.query<{ s: string }>('select starknet.my_passkey_savings_state($1) as s', [device]))).rows[0]!.s;
const savingsPasskey = async (a: Seeded) =>
  (await withUserTx(db.as.app, a.uid, (c) => c.query<{ credential_id: string; wrapped_key: string }>('select * from starknet.savings_passkey($1)', [a.accountId]))).rows;

function removal(uid: string, device: string) {
  const guardian = { deviceChange: jest.fn(async () => ({ ok: true, signature: 'G'.repeat(86) + '==', guardianNonce: '7' })) };
  const approvals = { verify: jest.fn(async () => true) };
  const resolver = new PasskeysResolver(db.as.app, null as never, guardian as never, { record: async () => undefined } as never, approvals as never, { PASSKEY_ACCOUNTS: 'off' } as never, {} as never);
  return { run: () => resolver.prepareRemoveDevice(req(uid), device, null), guardian, approvals };
}

beforeAll(async () => { db = await startDb(); });
afterEach(async () => { await db.admin.query('delete from starknet.passkey_rotations'); });
afterAll(async () => { await db?.stop(); });

describe('removing the passkey that controls Savings', () => {
  it('is refused while money is inside, before any approval is used or the guardian is asked', async () => {
    const a = await seed();
    await addPasskey(a.uid);
    const r = removal(a.uid, a.old.device);
    expect(await outcome(r.run())).toBe('CONFLICT:savings');
    expect(r.approvals.verify).not.toHaveBeenCalled();
    expect(r.guardian.deviceChange).not.toHaveBeenCalled();
    expect(await savingsPasskey(a)).toHaveLength(1);
  });

  it.each([
    ['a private balance', "insert into starknet.strk20_notes(note_id, account_id, nullifier, amount_units, created_block, verified_block, verified_block_hash) values ('0x' || $2, $1, '0x' || $2, 5, 1, 1, '0x1')"],
    ['a deposit on its way', "insert into starknet.deposit_tracking(account_id, tx_hash, sender, mode, amount_units, status) select $1, '0x' || $2, '0x1', 'PUBLIC_ONLY', 5, 'PENDING'"],
    ['a balance nobody can read any more', 'update starknet.strk20_viewing_keys set revoked_at = now() where account_id = $1 and $2::text is not null'],
  ])('is refused for %s', async (_name, sql) => {
    const a = await seed(0);
    expect(await state(a.uid, a.old.device)).toBe('EMPTY');
    await db.admin.query(sql, [a.accountId, String(seq + 10)]);
    expect(await state(a.uid, a.old.device)).toBe('HOLDS');
  });

  it('is allowed when Savings is empty, and never blocks another passkey or another user', async () => {
    const a = await seed(0);
    const other = await addPasskey(a.uid);
    expect(await outcome(removal(a.uid, a.old.device).run())).toBeNull();
    const b = await seed();
    const spare = await addPasskey(b.uid);
    expect(await state(b.uid, spare.device)).toBe('NONE');
    expect(await state(a.uid, b.old.device)).toBe('NONE');
    expect(await state(a.uid, other.device)).toBe('NONE');
  });
});

describe('moving Savings to another passkey', () => {
  it('gives a new passkey nothing by itself', async () => {
    const a = await seed();
    const added = await addPasskey(a.uid);
    expect(await savingsPasskey(a)).toEqual([expect.objectContaining({ credential_id: a.old.auth.id })]);
    const { digest } = await a.moves.prepareSavingsPasskeyMove(req(a.uid), added.device);
    expect(await outcome((await authorize(a, added.auth, added.auth, digest)).run)).toBe('PASSKEY_REJECTED');
    await a.worker.run();
    expect(a.chain.bound).toEqual(a.old.point);
    expect(a.chain.transfers).toEqual([]);
    expect(await savingsPasskey(a)).toEqual([expect.objectContaining({ credential_id: a.old.auth.id, wrapped_key: a.backup.wrappedKey })]);
  });

  it('moves everything once the old passkey signs, then the old one is worthless and removable', async () => {
    const a = await seed();
    const next = await addPasskey(a.uid);
    await db.admin.query("insert into starknet.strk20_approvals(digest, user_id, challenge, expires_at) values ($1, $2, '{}', now() + interval '5 minutes')", ['0xa' + seq, a.uid]);
    const { digest } = await a.moves.prepareSavingsPasskeyMove(req(a.uid), next.device);
    const { run, wrapped } = await authorize(a, a.old.auth, next.auth, digest);
    expect(await run).toBe(true);
    expect(await state(a.uid, a.old.device)).toBe('MOVING');
    expect(await state(a.uid, next.device)).toBe('MOVING');
    expect(await outcome(removal(a.uid, next.device).run())).toBe('CONFLICT:busy');
    expect(await savingsPasskey(a)).toEqual([expect.objectContaining({ credential_id: a.old.auth.id })]);

    await a.worker.run();
    expect(a.chain.transfers).toHaveLength(1);
    await a.worker.run();
    expect(a.chain.bound).toEqual(next.point);
    expect((await a.worker.run()).moved).toBe(1);
    expect(await a.moves.savingsPasskeyMoveState(req(a.uid), digest)).toBe('COMPLETE');
    expect(await savingsPasskey(a)).toEqual([expect.objectContaining({ credential_id: next.auth.id, wrapped_key: wrapped!.wrappedKey })]);

    const stored = await db.admin.query("select to_jsonb(b)::text || coalesce((select string_agg(to_jsonb(r)::text, '') from starknet.passkey_rotations r where r.account_id = b.account_id), '') as t from starknet.savings_key_backups b where b.account_id = $1", [a.accountId]);
    expect(stored.rows[0].t).not.toContain(a.backup.wrappedKey);
    expect((await db.admin.query('select state from starknet.strk20_approvals where user_id = $1', [a.uid])).rows).toEqual([{ state: 'SUPERSEDED' }]);
    const probe = '0x1234';
    expect(a.chain.valid(probe, felts(a.old.auth.assert({ challenge: challenge(probe) })))).toBe(false);
    expect(a.chain.valid(probe, felts(next.auth.assert({ challenge: challenge(probe) })))).toBe(true);
    expect(await state(a.uid, a.old.device)).toBe('NONE');
    expect(await state(a.uid, next.device)).toBe('HOLDS');
    expect(await outcome(removal(a.uid, a.old.device).run())).toBeNull();
  });

  it('refuses a missing key copy, a different new passkey, a replay, another user and a removed target', async () => {
    const a = await seed();
    const next = await addPasskey(a.uid);
    const third = await addPasskey(a.uid);
    const gone = await addPasskey(a.uid, 'revoked');
    const b = await seed();
    expect(await outcome(a.moves.prepareSavingsPasskeyMove(req(a.uid), gone.device))).toBe('NOT_FOUND:passkey');
    expect(await outcome(a.moves.prepareSavingsPasskeyMove(req(a.uid), a.old.device))).toBe('NOT_FOUND:passkey');
    expect(await outcome(a.moves.prepareSavingsPasskeyMove(req(a.uid), b.old.device))).toBe('NOT_FOUND:passkey');
    await db.admin.query('update identity.passkeys set public_key = $2 where id = $1', [third.id, Buffer.from('a4010103272006215820' + '11'.repeat(32), 'hex').toString('base64url')]);
    expect(await outcome(a.moves.prepareSavingsPasskeyMove(req(a.uid), third.device))).toBe('BAD_INPUT:passkey');
    await db.admin.query('update identity.passkeys set public_key = $2 where id = $1', [third.id, cose(third.auth)]);
    const { digest } = await a.moves.prepareSavingsPasskeyMove(req(a.uid), next.device);
    expect(await outcome((await authorize(a, a.old.auth, next.auth, digest, { wrapped: null })).run)).toBe('BAD_INPUT:wrappedKey');
    expect(await outcome((await authorize(a, a.old.auth, third.auth, digest)).run)).toBe('PASSKEY_REJECTED');
    expect(await outcome((await authorize({ ...a, uid: b.uid }, a.old.auth, next.auth, digest)).run)).toBe('EXPIRED');
    expect(await outcome((await authorize(a, a.old.auth, next.auth, digest)).run)).toBeNull();
    expect(await outcome((await authorize(a, a.old.auth, next.auth, digest)).run)).toBe('EXPIRED');
    expect(await outcome(a.moves.prepareSavingsPasskeyMove(req(a.uid), third.device))).toBe('CONFLICT:busy');
  });

  it('changes nothing when the account moved on first, and can be tried again', async () => {
    const a = await seed();
    const next = await addPasskey(a.uid);
    const first = await a.moves.prepareSavingsPasskeyMove(req(a.uid), next.device);
    await (await authorize(a, a.old.auth, next.auth, first.digest)).run;
    a.chain.nonce += 1n;
    expect((await a.worker.run()).failed).toBe(1);
    expect(await a.moves.savingsPasskeyMoveState(req(a.uid), first.digest)).toBe('FAILED');
    expect(await savingsPasskey(a)).toEqual([expect.objectContaining({ credential_id: a.old.auth.id, wrapped_key: a.backup.wrappedKey })]);
    const again = await a.moves.prepareSavingsPasskeyMove(req(a.uid), next.device);
    await (await authorize(a, a.old.auth, next.auth, again.digest)).run;
    for (let i = 0; i < 3; i++) await a.worker.run();
    expect(a.chain.bound).toEqual(next.point);
    expect(await savingsPasskey(a)).toEqual([expect.objectContaining({ credential_id: next.auth.id })]);
  });

  it('keeps waiting and resends when the network drops the change', async () => {
    const a = await seed();
    const next = await addPasskey(a.uid);
    const { digest } = await a.moves.prepareSavingsPasskeyMove(req(a.uid), next.device);
    await (await authorize(a, a.old.auth, next.auth, digest)).run;
    a.chain.drop = true;
    for (let i = 0; i < 3; i++) await a.worker.run();
    expect(a.chain.submitted.length).toBeGreaterThan(1);
    expect(await state(a.uid, a.old.device)).toBe('MOVING');
    a.chain.drop = false;
    await a.worker.run();
    expect((await a.worker.run()).moved).toBe(1);
    expect(a.chain.transfers).toHaveLength(1);
  });

  it('waits for payments already on their way', async () => {
    const a = await seed();
    const next = await addPasskey(a.uid);
    await db.admin.query(
      `insert into starknet.strk20_operations(id, account_id, request_key, direction, amount_units, max_gas_fee, max_pool_fee, reservation_expires_at)
       values (gen_random_uuid(), $1, gen_random_uuid(), 'WITHDRAW', 5, 1, 1, now() + interval '5 minutes')`, [a.accountId]);
    expect(await outcome(a.moves.prepareSavingsPasskeyMove(req(a.uid), next.device))).toBe('CONFLICT:busy');
  });

  it('keeps sending on hold when the new passkey is still on hold', async () => {
    const a = await seed();
    const next = await addPasskey(a.uid, 'active', new Date(Date.now() + 80_000_000).toISOString());
    const { digest } = await a.moves.prepareSavingsPasskeyMove(req(a.uid), next.device);
    await (await authorize(a, a.old.auth, next.auth, digest)).run;
    for (let i = 0; i < 3; i++) await a.worker.run();
    const held = await withUserTx(db.as.app, a.uid, (c) => c.query('select starknet.savings_spending_held($1) as held', [a.accountId]));
    expect(held.rows).toEqual([{ held: true }]);
  });
});

describe('after account recovery removed every passkey', () => {
  it('keeps the money recoverable, but only with the old passkey', async () => {
    const a = await seed();
    await db.admin.query("update identity.passkeys set status = 'revoked', wrapped_key = null, wrap_iv = null, revoked_at = now() where uid = $1", [a.uid]);
    await db.admin.query("update identity.devices set status = 'revoked' where uid = $1", [a.uid]);
    const fresh = await addPasskey(a.uid);
    expect(await savingsPasskey(a)).toHaveLength(0);
    const source = await a.moves.savingsPasskey(req(a.uid));
    expect(source).toMatchObject({ credentialId: a.old.auth.id, wrappedKey: a.backup.wrappedKey, holds: true, busy: false });
    const { digest } = await a.moves.prepareSavingsPasskeyMove(req(a.uid), fresh.device);
    expect(await outcome((await authorize(a, fresh.auth, fresh.auth, digest)).run)).toBe('PASSKEY_REJECTED');
    expect(await outcome((await authorize(a, a.old.auth, fresh.auth, digest)).run)).toBeNull();
    for (let i = 0; i < 3; i++) await a.worker.run();
    expect(await savingsPasskey(a)).toEqual([expect.objectContaining({ credential_id: fresh.auth.id })]);
  });
});

it('keeps the tables and worker steps away from the app role', async () => {
  const { rows } = await db.admin.query(
    `select has_table_privilege('obiba_app', 'starknet.passkey_rotations', 'SELECT') or has_table_privilege('obiba_app', 'starknet.passkey_rotations', 'UPDATE') as t,
            has_function_privilege('obiba_app', 'starknet.settle_passkey_rotation(uuid, boolean)', 'EXECUTE') as f,
            has_function_privilege('obiba_app', 'starknet.passkey_savings_state(text, text)', 'EXECUTE') as s`);
  expect(rows).toEqual([{ t: false, f: false, s: false }]);
});
