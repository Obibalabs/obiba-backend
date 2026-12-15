import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Address, Keypair, authorizeInvocation, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import type { Pool } from 'pg';
import { instructionHash } from '../business/payroll';
import type { PersonalChain } from '../personal/chain';
import { P as FR, Q, commit, pointToHex } from '../personal/request-proof';
import type { InvocationRequest } from '../soroban';
import { CustodyRefused, type BatchLineRequest, type CustodyOperation, type CustodyPurpose, type KeyHandle, type ScalarCustody } from './custody';
import { NativeProver, type Param, type Toolchain } from './native';

export const TESTNET_PASSPHRASE = 'Test SDF Network ; September 2015';
export const IDENTITY = '0'.repeat(128);
export const SHIELD_SUBJECT = 'shield';
const K = 8;
const TAG = 'obiba/testnet-custody/v1';
const AUTH_LEDGERS = 200;

export class TestnetCustodyRefused extends CustodyRefused {}
export class OutOfSync extends CustodyRefused {}
export class MergeRequired extends CustodyRefused {}

export function refuseOutsideTestnet(passphrase: string): void {
  if (passphrase !== TESTNET_PASSPHRASE) throw new TestnetCustodyRefused('The testnet key store only works on Stellar testnet');
}

export const TESTNET_CUSTODY_SCHEMA = `
CREATE TABLE IF NOT EXISTS testnet_custody_keys (
  key_ref TEXT PRIMARY KEY,
  purpose TEXT NOT NULL CHECK (purpose = 'business_prover'),
  subject TEXT NOT NULL UNIQUE,
  network TEXT NOT NULL CHECK (network = '${TESTNET_PASSPHRASE}'),
  account TEXT NOT NULL UNIQUE,
  spending_key TEXT NOT NULL,
  viewing_key TEXT NOT NULL,
  sealed TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS custody_deposits (
  event_id TEXT PRIMARY KEY,
  key_ref TEXT NOT NULL,
  units NUMERIC(39, 0) NOT NULL CHECK (units > 0),
  at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS custody_audit (
  id BIGSERIAL PRIMARY KEY,
  key_ref TEXT,
  action TEXT NOT NULL,
  subject TEXT,
  run_id TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('allowed', 'denied', 'failed')),
  reason TEXT,
  at TIMESTAMPTZ NOT NULL
);
`;

export interface TestnetKeyStoreOptions {
  passphrase: string;
  wrapKeyFile: string;
  token: string;
  toolchain: Toolchain;
  chain: PersonalChain;
  rpcPassphrase: () => Promise<string>;
  now: () => number;
}

interface Opening { v: string; r: string }
interface State { spend: Opening; receiving: Opening; pending: { spend: Opening; receivingAdd: Opening } | null }
interface Secret { sk: string; seed: string; vk: string; addrF: string; acctF: string }
interface Row { key_ref: string; purpose: CustodyPurpose; subject: string; account: string; spending_key: string; viewing_key: string; sealed: string; state: string }

const word = (v: bigint) => v.toString(16).padStart(64, '0');
const point = (x: bigint, y: bigint) => word(x) + word(y);
const split = (p: string): [bigint, bigint] => [BigInt(`0x${p.slice(0, 64)}`), BigInt(`0x${p.slice(64)}`)];
const commitHex = (o: { v: bigint; r: bigint }) => {
  const c = commit(o.v, o.r);
  return c ? pointToHex(c) : IDENTITY;
};
const open = (o: Opening) => ({ v: BigInt(o.v), r: BigInt(o.r) });
const keep = (o: { v: bigint; r: bigint }): Opening => ({ v: o.v.toString(), r: o.r.toString() });
const add = (a: Opening, b: Opening): Opening => keep({ v: BigInt(a.v) + BigInt(b.v), r: (BigInt(a.r) + BigInt(b.r)) % Q });

function randomField(): bigint {
  for (;;) {
    const v = BigInt(`0x${randomBytes(32).toString('hex')}`) >> 2n;
    if (v > 0n && v < FR) return v;
  }
}

export function addressLimbs(strkey: string): [bigint, bigint] {
  const le = (part: string) => {
    let x = 0n;
    for (let i = part.length - 1; i >= 0; i--) x = (x << 8n) | BigInt(part.charCodeAt(i));
    return x;
  };
  return [le(strkey.slice(0, 28)), le(strkey.slice(28))];
}

export const fieldOf = (text: string) => BigInt(`0x${createHash('sha256').update(text).digest('hex')}`) % FR;

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const bytes = (h: string | Uint8Array) => xdr.ScVal.scvBytes(typeof h === 'string' ? Buffer.from(h, 'hex') : Buffer.from(h));
const record = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(Object.keys(fields).sort().map((k) => new xdr.ScMapEntry({ key: sym(k), val: fields[k]! })));

export class TestnetKeyStore implements ScalarCustody {
  readonly kind = 'testnet-software' as const;

  private constructor(
    private readonly db: Pool,
    private readonly wrapKey: Buffer,
    private readonly opts: TestnetKeyStoreOptions,
    private readonly prover: NativeProver,
  ) {}

  static async open(db: Pool, opts: TestnetKeyStoreOptions): Promise<TestnetKeyStore> {
    refuseOutsideTestnet(opts.passphrase);
    if ((await opts.rpcPassphrase()) !== TESTNET_PASSPHRASE) throw new TestnetCustodyRefused('The RPC is not Stellar testnet');
    const stat = statSync(opts.wrapKeyFile);
    if ((stat.mode & 0o077) !== 0) throw new TestnetCustodyRefused('The key store wrap key file must be readable by its owner only');
    const wrapKey = Buffer.from(readFileSync(opts.wrapKeyFile, 'utf8').trim(), 'hex');
    if (wrapKey.length !== 32) throw new TestnetCustodyRefused('The key store wrap key must be 32 bytes');
    const prover = new NativeProver(opts.toolchain);
    prover.checkSrs();
    await prover.checkVerificationKey('oz', 'register', 'register');
    await prover.checkVerificationKey('obiba', 'batch_transfer_8', 'batch_transfer_8');
    await prover.checkVerificationKey('oz', 'withdraw', 'withdraw');
    await db.query(TESTNET_CUSTODY_SCHEMA);
    return new TestnetKeyStore(db, wrapKey, opts, prover);
  }

  async generate(purpose: CustodyPurpose, subject: string): Promise<KeyHandle> {
    if (purpose !== 'business_prover') throw new CustodyRefused('Unsupported key purpose');
    const existing = await this.handle(subject);
    if (existing) return existing;
    const sk = randomField();
    const pair = Keypair.random();
    const account = pair.publicKey();
    const [tlo, thi] = addressLimbs(this.opts.token);
    const addrF = (await this.prover.generate('client_keys', [1n, 0n, tlo, thi]))[5]!;
    const [lo, hi] = addressLimbs(account);
    const [yx, yy, vk, px, py, acctF] = await this.prover.generate('client_keys', [sk, addrF, lo, hi]);
    const keyRef = `tk-${randomUUID()}`;
    const secret: Secret = { sk: sk.toString(), seed: Buffer.from(pair.rawSecretKey()).toString('hex'), vk: vk!.toString(), addrF: addrF.toString(), acctF: acctF!.toString() };
    const state: State = { spend: { v: '0', r: '0' }, receiving: { v: '0', r: '0' }, pending: null };
    await this.db.query(
      `INSERT INTO testnet_custody_keys (key_ref, purpose, subject, network, account, spending_key, viewing_key, sealed, state, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, to_timestamp($10))`,
      [keyRef, purpose, subject, TESTNET_PASSPHRASE, account, point(yx!, yy!), point(px!, py!), this.seal(keyRef, 'secret', secret), this.seal(keyRef, 'state', state), this.opts.now()],
    );
    await this.audit(keyRef, 'generate', subject, null, 'allowed', null);
    return { keyRef, purpose, subject, account, spendingKey: point(yx!, yy!), viewingKey: point(px!, py!) };
  }

  async handle(subject: string): Promise<KeyHandle | null> {
    const { rows } = await this.db.query<Row>('SELECT * FROM testnet_custody_keys WHERE subject = $1 AND revoked_at IS NULL', [subject]);
    const r = rows[0];
    return r ? { keyRef: r.key_ref, purpose: r.purpose, subject: r.subject, account: r.account, spendingKey: r.spending_key, viewingKey: r.viewing_key } : null;
  }

  async revoke(keyRef: string): Promise<void> {
    await this.db.query('UPDATE testnet_custody_keys SET revoked_at = to_timestamp($2) WHERE key_ref = $1 AND revoked_at IS NULL', [keyRef, this.opts.now()]);
    await this.audit(keyRef, 'revoke', null, null, 'allowed', null);
  }

  async recordDeposits(keyRef: string, deposits: Array<{ id: string; units: bigint }>): Promise<void> {
    const client = await this.db.connect();
    let subject: string | null = null;
    let units = 0n;
    try {
      await client.query('BEGIN');
      const row = (await client.query<Row>('SELECT * FROM testnet_custody_keys WHERE key_ref = $1 AND revoked_at IS NULL FOR UPDATE', [keyRef])).rows[0];
      if (!row) throw new CustodyRefused('Unknown key');
      subject = row.subject;
      for (const d of deposits) {
        const r = await client.query('INSERT INTO custody_deposits (event_id, key_ref, units, at) VALUES ($1, $2, $3, to_timestamp($4)) ON CONFLICT DO NOTHING', [d.id, keyRef, d.units.toString(), this.opts.now()]);
        if (r.rowCount) units += d.units;
      }
      if (units > 0n) {
        const state = this.unseal<State>(keyRef, 'state', row.state);
        const chain = await this.opts.chain.confidentialAccount(row.account);
        if (!chain) throw new OutOfSync('The treasury is not registered');
        const settled = state.pending && chain.spendable === commitHex(open(state.pending.spend))
          ? { spend: state.pending.spend, receiving: add(state.receiving, state.pending.receivingAdd), pending: null }
          : state;
        const next = this.verified({ ...settled, receiving: add(settled.receiving, { v: units.toString(), r: '0' }) }, chain);
        await client.query('UPDATE testnet_custody_keys SET state = $2 WHERE key_ref = $1', [keyRef, this.seal(keyRef, 'state', next)]);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    if (units > 0n) await this.audit(keyRef, 'deposit', subject, null, 'allowed', null);
  }

  async afterMerge(keyRef: string): Promise<void> {
    const row = await this.row(keyRef);
    const state = this.unseal<State>(keyRef, 'state', row.state);
    const chain = await this.opts.chain.confidentialAccount(row.account);
    const base = state.pending ? { spend: state.pending.spend, receiving: add(state.receiving, state.pending.receivingAdd) } : state;
    const merged = add(base.spend, base.receiving);
    if (!chain || chain.receiving !== IDENTITY || chain.spendable !== commitHex(open(merged))) throw new OutOfSync('The treasury balance is out of sync');
    await this.saveState(keyRef, { spend: merged, receiving: { v: '0', r: '0' }, pending: null });
  }

  async authorize(keyRef: string, op: CustodyOperation): Promise<InvocationRequest> {
    const row = await this.row(keyRef);
    const secret = this.unseal<Secret>(keyRef, 'secret', row.sealed);
    try {
      if (op.kind === 'register') return await this.register(row, secret, op.auditorId, op.latestLedger);
      if (op.kind === 'merge') {
        const request = await this.sign(row, secret, 'merge', [new Address(row.account).toScVal()], op.latestLedger);
        await this.audit(keyRef, 'merge', row.subject, null, 'allowed', null);
        return request;
      }
      if (op.kind === 'public') return await this.publicPayout(row, secret, op);
      if (op.kind === 'shield_batch') return await this.shieldBatch(row, secret, op);
      return await this.batch(row, secret, op);
    } catch (error) {
      const ref = op.kind === 'batch' ? op.authorization.runId : op.kind === 'shield_batch' ? op.batchId : null;
      if (!(error instanceof CustodyRefused)) await this.audit(keyRef, op.kind, row.subject, ref, 'failed', 'operation failed');
      throw error;
    }
  }

  private async register(row: Row, s: Secret, auditorId: number, latestLedger: number): Promise<InvocationRequest> {
    const [yx, yy] = split(row.spending_key);
    const [px, py] = split(row.viewing_key);
    const { proof, publicInputs } = await this.prover.prove('oz', 'register', this.params('oz', 'register', [BigInt(s.sk), yx, yy, px, py, BigInt(s.addrF), BigInt(s.acctF)]));
    await this.prover.verify('register', proof, publicInputs);
    const data = bytes(record({ payload: record({ pvk: bytes(row.viewing_key), y: bytes(row.spending_key) }), proof: bytes(proof) }).toXDR());
    const request = await this.sign(row, s, 'register', [new Address(row.account).toScVal(), xdr.ScVal.scvU32(auditorId), data], latestLedger);
    await this.audit(row.key_ref, 'register', row.subject, null, 'allowed', null);
    return request;
  }

  private async batch(row: Row, s: Secret, op: Extract<CustodyOperation, { kind: 'batch' }>): Promise<InvocationRequest> {
    const { authorization, lines } = op;
    const { rows } = await this.db.query(
      'SELECT r.state, r.business_id, b.treasury_account FROM payroll_runs r JOIN businesses b ON b.id = r.business_id WHERE r.id = $1',
      [authorization.runId],
    );
    const run = rows[0];
    if (!run || run.business_id !== authorization.businessId || row.subject !== authorization.businessId || run.treasury_account !== row.account
        || !['approved', 'executing'].includes(run.state) || lines.length !== K) {
      await this.audit(row.key_ref, 'batch', row.subject, authorization.runId, 'denied', 'payroll run is not approved for this key');
      throw new CustodyRefused('This payroll run is not approved for this key');
    }
    return this.proveBatch(row, s, op.statement, lines, op.senderAuditorKey, op.latestLedger, 'batch', authorization.runId, `batch ${authorization.batch}`);
  }

  private async shieldBatch(row: Row, s: Secret, op: Extract<CustodyOperation, { kind: 'shield_batch' }>): Promise<InvocationRequest> {
    const { rows } = await this.db.query<{ state: string; lines: Array<{ account: string; units: string }> }>('SELECT state, lines FROM shield_batches WHERE id = $1', [op.batchId]);
    const batch = rows[0];
    const same = !!batch && Array.isArray(batch.lines) && batch.lines.length === K && op.lines.length === K
      && batch.lines.every((l, i) => l.account === op.lines[i]!.account && BigInt(l.units) === op.lines[i]!.units);
    if (!batch || batch.state !== 'proving' || row.subject !== SHIELD_SUBJECT || !same) {
      await this.audit(row.key_ref, 'shield_batch', row.subject, op.batchId, 'denied', 'shield batch is not approved for this key');
      throw new CustodyRefused('This shield batch is not approved for this key');
    }
    return this.proveBatch(row, s, op.statement, op.lines, op.senderAuditorKey, op.latestLedger, 'shield_batch', op.batchId, 'shield batch');
  }

  async balance(keyRef: string): Promise<{ spendable: bigint; receiving: bigint }> {
    const row = await this.row(keyRef);
    const state = this.unseal<State>(keyRef, 'state', row.state);
    const spend = state.pending ? state.pending.spend : state.spend;
    return { spendable: BigInt(spend.v), receiving: BigInt(state.receiving.v) };
  }

  private async proveBatch(
    row: Row,
    s: Secret,
    statement: bigint,
    lines: BatchLineRequest[],
    senderAuditorKey: string,
    latestLedger: number,
    action: string,
    reference: string,
    detail: string,
  ): Promise<InvocationRequest> {
    const state = await this.sync(row);
    if (state.receiving.v !== '0' || state.receiving.r !== '0') throw new MergeRequired('The treasury must merge its incoming balance first');
    const spend = open(state.spend);
    const total = lines.reduce((t, l) => t + l.units, 0n);
    if (total > spend.v) {
      await this.audit(row.key_ref, action, row.subject, reference, 'denied', 'treasury balance too low');
      throw new CustodyRefused('The treasury balance is too low for this payroll');
    }
    const rE = randomField();
    const sigma = randomField();
    const [kx, ky] = split(senderAuditorKey);
    const inputs: bigint[] = [BigInt(s.sk), spend.v, spend.r, rE, BigInt(s.addrF), sigma, kx, ky, statement];
    const sigmas: bigint[] = [];
    for (const line of lines) {
      const [vx, vy] = split(line.viewingKey);
      const [ax, ay] = split(line.auditorKey);
      const sigmaI = randomField();
      sigmas.push(sigmaI);
      inputs.push(line.units, vx, vy, ax, ay, sigmaI, randomField(), line.data);
    }
    const out = await this.prover.generate('batch_client_8', inputs);
    const params = layout(out);
    const head = (n: string) => params.get(n) as bigint;
    const many = (n: string) => params.get(n) as bigint[];
    if (point(head('c_spend_x'), head('c_spend_y')) !== commitHex(spend)) throw new OutOfSync('The treasury balance is out of sync');
    if (point(head('y_x'), head('y_y')) !== row.spending_key) throw new OutOfSync('The treasury key does not match');
    lines.forEach((l, i) => {
      if (point(many('pvk_x')[i]!, many('pvk_y')[i]!) !== l.viewingKey) throw new OutOfSync('A recipient key does not match');
    });
    const { proof, publicInputs } = await this.prover.prove('obiba', 'batch_transfer_8', [...params.entries()]);
    await this.prover.verify('batch_transfer_8', proof, publicInputs);
    const [rNew] = await this.prover.generate('spend_r', [[BigInt(s.vk), sigma], ...Array.from({ length: 49 }, () => [0n, 0n])]);
    const next = { v: spend.v - total, r: rNew! };
    if (commitHex(next) !== point(head('c_spend_new_x'), head('c_spend_new_y'))) throw new OutOfSync('The new treasury balance does not open');
    let receivingAdd: Opening = { v: '0', r: '0' };
    for (const [i, line] of lines.entries()) {
      if (line.account !== row.account) continue;
      const [vx, vy] = split(line.viewingKey);
      const [blind] = await this.prover.generate('transfer_blind', [rE, vx, vy, sigmas[i]!]);
      receivingAdd = add(receivingAdd, { v: line.units.toString(), r: blind!.toString() });
    }
    await this.saveState(row.key_ref, { ...state, pending: { spend: keep(next), receivingAdd } });
    const f = (n: string) => bytes(word(head(n)));
    const at = (n: string, i: number) => bytes(word(many(n)[i]!));
    const payload = record({
      b_tilde: f('b_tilde'), b_tilde_aud_s: f('b_tilde_aud_s'), c_spend_new: bytes(point(head('c_spend_new_x'), head('c_spend_new_y'))),
      r_e_point: bytes(point(head('r_e_x'), head('r_e_y'))), r_tilde_aud_s: f('r_tilde_aud_s'), sigma: f('sigma'), statement: f('statement'),
      lines: xdr.ScVal.scvVec(lines.map((_, i) => record({
        c_transfer: bytes(point(many('c_transfer_x')[i]!, many('c_transfer_y')[i]!)), line_tag: at('line_tags', i), r_tilde_aud_r: at('r_tilde_aud_r', i),
        sigma: at('sigmas', i), v_tilde: at('v_tilde', i), v_tilde_aud_r: at('v_tilde_aud_r', i), v_tilde_aud_s: at('v_tilde_aud_s', i),
      }))),
    });
    const data = bytes(record({ payload, proof: bytes(proof) }).toXDR());
    const to = xdr.ScVal.scvVec(lines.map((l) => new Address(l.account).toScVal()));
    const request = await this.sign(row, s, 'confidential_transfer_batch', [new Address(row.account).toScVal(), to, data], latestLedger);
    await this.audit(row.key_ref, action, row.subject, reference, 'allowed', detail);
    return request;
  }

  private async publicPayout(row: Row, secret: Secret, op: Extract<CustodyOperation, { kind: 'public' }>): Promise<InvocationRequest> {
    const run = (await this.db.query('SELECT r.*, b.treasury_account FROM payroll_runs r JOIN businesses b ON b.id = r.business_id WHERE r.id = $1', [op.authorization.runId])).rows[0];
    const items = (await this.db.query('SELECT employee_id, uid, account, units::text AS units, privacy, route, asset, recipient_kind, network FROM payroll_items WHERE run_id = $1 ORDER BY employee_id', [op.authorization.runId])).rows;
    const confidentialBatches = Math.ceil(items.filter((i) => i.route === 'stellar_confidential').length / K);
    const approved = items.filter((i) => i.route === 'stellar_public')[op.authorization.batch - confidentialBatches];
    if (!run || run.business_id !== row.subject || op.authorization.businessId !== row.subject || run.treasury_account !== row.account
      || !['approved', 'executing'].includes(run.state) || !run.public_confirmed || !run.public_approved || !run.decided_by || run.decided_by === run.prepared_by
      || !approved || approved.recipient_kind !== 'external_wallet' || approved.privacy !== 'public' || approved.network !== 'stellar-testnet' || approved.asset !== 'USDC'
      || approved.account !== op.account || BigInt(approved.units) !== op.units
      || instructionHash({ businessId: run.business_id, period: run.period, token: this.opts.token, treasury: row.account, privacy: run.privacy }, items) !== run.instruction_hash) {
      throw new CustodyRefused('This public payout is not approved for this key');
    }
    const state = await this.sync(row);
    if (state.receiving.v !== '0' || state.receiving.r !== '0') throw new MergeRequired('The treasury must merge its incoming balance first');
    const spend = open(state.spend);
    if (op.units <= 0n || op.units > spend.v) throw new CustodyRefused('The treasury balance is too low for this payroll');
    const [auditorX, auditorY] = split(op.senderAuditorKey);
    const sigma = randomField();
    const values = await this.prover.generate('client_withdraw', [BigInt(secret.sk), spend.v, spend.r, op.units, randomField(), auditorX, auditorY, BigInt(secret.addrF), sigma]);
    const params = this.params('oz', 'withdraw', values);
    const value = (name: string) => params.find(([key]) => key === name)![1] as bigint;
    if (point(value('c_spend_x'), value('c_spend_y')) !== commitHex(spend)) throw new OutOfSync('The treasury balance is out of sync');
    const { proof, publicInputs } = await this.prover.prove('oz', 'withdraw', params);
    await this.prover.verify('withdraw', proof, publicInputs);
    const [blind] = await this.prover.generate('spend_r', [[BigInt(secret.vk), sigma], ...Array.from({ length: 49 }, () => [0n, 0n])]);
    const next = { v: spend.v - op.units, r: blind! };
    if (commitHex(next) !== point(value('c_spend_new_x'), value('c_spend_new_y'))) throw new OutOfSync('The new treasury balance does not open');
    await this.saveState(row.key_ref, { ...state, pending: { spend: keep(next), receivingAdd: { v: '0', r: '0' } } });
    const field = (name: string) => bytes(word(value(name)));
    const payload = record({
      c_spend_new: bytes(point(value('c_spend_new_x'), value('c_spend_new_y'))), b_tilde: field('b_tilde'),
      r_e_point: bytes(point(value('r_e_x'), value('r_e_y'))), sigma: field('sigma'),
      b_tilde_aud_s: field('b_tilde_aud_s'), r_tilde_aud_s: field('r_tilde_aud_s'),
    });
    const request = await this.sign(row, secret, 'withdraw', [new Address(row.account).toScVal(), new Address(op.account).toScVal(), nativeToScVal(op.units, { type: 'i128' }), bytes(record({ payload, proof: bytes(proof) }).toXDR())], op.latestLedger);
    await this.audit(row.key_ref, 'public', row.subject, op.authorization.runId, 'allowed', null);
    return request;
  }

  private async sync(row: Row): Promise<State> {
    const state = this.unseal<State>(row.key_ref, 'state', row.state);
    const chain = await this.opts.chain.confidentialAccount(row.account);
    if (!chain) throw new OutOfSync('The treasury is not registered');
    if (state.pending && chain.spendable === commitHex(open(state.pending.spend))) {
      const next: State = { spend: state.pending.spend, receiving: add(state.receiving, state.pending.receivingAdd), pending: null };
      await this.saveState(row.key_ref, next);
      return this.verified(next, chain);
    }
    return this.verified({ ...state, pending: null }, chain);
  }

  private verified(state: State, chain: { spendable: string; receiving: string }): State {
    if (chain.spendable !== commitHex(open(state.spend)) || chain.receiving !== commitHex(open(state.receiving))) throw new OutOfSync('The treasury balance is out of sync');
    return state;
  }

  private params(workspace: 'oz' | 'obiba', circuit: string, values: bigint[]): Param[] {
    const abi = JSON.parse(readFileSync(join(this.opts.toolchain.stellarRoot, 'circuits', workspace, 'target', `circuit_${circuit}.json`), 'utf8')) as { abi: { parameters: Array<{ name: string }> } };
    const names = abi.abi.parameters.map((p) => p.name);
    if (names.length !== values.length) throw new Error('circuit inputs do not match');
    return names.map((n, i) => [n, values[i]!]);
  }

  private async sign(row: Row, s: Secret, fn: string, args: xdr.ScVal[], latestLedger: number): Promise<InvocationRequest> {
    const invocation = new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({ contractAddress: Address.fromString(this.opts.token).toScAddress(), functionName: fn, args }),
      ),
      subInvocations: [],
    });
    const signer = Keypair.fromRawEd25519Seed(Buffer.from(s.seed, 'hex'));
    if (signer.publicKey() !== row.account) throw new CustodyRefused('The key does not match its account');
    const entry = await authorizeInvocation({ signer, validUntilLedgerSeq: latestLedger + AUTH_LEDGERS, invocation, networkPassphrase: TESTNET_PASSPHRASE, publicKey: row.account });
    return { contract: this.opts.token, fn, args: args.map((a) => a.toXDR('base64')), auth: [entry.toXDR('base64')] };
  }

  private async row(keyRef: string): Promise<Row> {
    const { rows } = await this.db.query<Row>('SELECT * FROM testnet_custody_keys WHERE key_ref = $1 AND revoked_at IS NULL', [keyRef]);
    if (!rows[0]) {
      await this.audit(keyRef, 'lookup', null, null, 'denied', 'unknown or revoked key');
      throw new CustodyRefused('Unknown key');
    }
    return rows[0];
  }

  private async saveState(keyRef: string, state: State): Promise<void> {
    await this.db.query('UPDATE testnet_custody_keys SET state = $2 WHERE key_ref = $1', [keyRef, this.seal(keyRef, 'state', state)]);
  }

  private aad(keyRef: string, label: string): Buffer {
    return Buffer.from(`${TAG}|${TESTNET_PASSPHRASE}|${this.opts.token}|${keyRef}|${label}`);
  }

  private seal(keyRef: string, label: string, value: unknown): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.wrapKey, iv);
    cipher.setAAD(this.aad(keyRef, label));
    const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
  }

  private unseal<T>(keyRef: string, label: string, sealed: string): T {
    const raw = Buffer.from(sealed, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', this.wrapKey, raw.subarray(0, 12));
    decipher.setAAD(this.aad(keyRef, label));
    decipher.setAuthTag(raw.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')) as T;
  }

  private async audit(keyRef: string | null, action: string, subject: string | null, runId: string | null, outcome: 'allowed' | 'denied' | 'failed', reason: string | null): Promise<void> {
    await this.db.query(
      'INSERT INTO custody_audit (key_ref, action, subject, run_id, outcome, reason, at) VALUES ($1, $2, $3, $4, $5, $6, to_timestamp($7))',
      [keyRef, action, subject, runId, outcome, reason, this.opts.now()],
    );
  }
}

const PRIVATE = ['sk', 'v', 'r', 'r_e'];
const PRIVATE_LINES = ['amounts', 'salts', 'data'];
const HEAD = ['c_spend_x', 'c_spend_y', 'y_x', 'y_y', 'addr_f', 'k_aud_s_x', 'k_aud_s_y', 'c_spend_new_x', 'c_spend_new_y',
  'r_e_x', 'r_e_y', 'b_tilde', 'sigma', 'b_tilde_aud_s', 'r_tilde_aud_s', 'statement'];
const LINES = ['pvk_x', 'pvk_y', 'k_aud_r_x', 'k_aud_r_y', 'c_transfer_x', 'c_transfer_y', 'v_tilde', 'sigmas',
  'v_tilde_aud_r', 'r_tilde_aud_r', 'v_tilde_aud_s', 'line_tags'];

export function layout(values: bigint[]): Map<string, bigint | bigint[]> {
  const out = new Map<string, bigint | bigint[]>();
  let i = 0;
  for (const n of PRIVATE) out.set(n, values[i++]!);
  for (const n of PRIVATE_LINES) {
    out.set(n, values.slice(i, i + K));
    i += K;
  }
  for (const n of HEAD) out.set(n, values[i++]!);
  for (const n of LINES) {
    out.set(n, values.slice(i, i + K));
    i += K;
  }
  if (i !== values.length) throw new Error('generator output does not match the batch layout');
  return out;
}

export type { BatchLineRequest };

export interface TestnetCustodyConfig {
  wrapKeyFile: string;
  toolchain: Toolchain;
}

export function testnetCustodyConfig(env: NodeJS.ProcessEnv, passphrase: string): TestnetCustodyConfig | null {
  const wrapKeyFile = env.CONFIDENTIAL_TESTNET_CUSTODY_WRAP_KEY_FILE;
  const named = Object.keys(env).filter((k) => k.startsWith('CONFIDENTIAL_TESTNET_CUSTODY_'));
  if (!wrapKeyFile && named.length === 0) return null;
  refuseOutsideTestnet(passphrase);
  const need = (k: string) => {
    const v = env[k];
    if (!v) throw new TestnetCustodyRefused(`${k} is required for the testnet key store`);
    return v;
  };
  return {
    wrapKeyFile: need('CONFIDENTIAL_TESTNET_CUSTODY_WRAP_KEY_FILE'),
    toolchain: { stellarRoot: need('CONFIDENTIAL_TESTNET_CUSTODY_STELLAR_ROOT'), nargo: need('CONFIDENTIAL_TESTNET_CUSTODY_NARGO'), bb: need('CONFIDENTIAL_TESTNET_CUSTODY_BB'), srs: need('CONFIDENTIAL_TESTNET_CUSTODY_SRS') },
  };
}
