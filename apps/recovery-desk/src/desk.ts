import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withTx } from '@obiba/db';
import {
  approvalByKey,
  attestationDigest,
  contactHash,
  isSealedBox,
  openBox,
  openWith,
  passkeyPoint,
  cancelRecoveryDigest,
  RECOVERY_APPROVAL_LIFE_MS,
  treasuryRecoveryDigest,
  recoveryDigest,
  recoveryExpiryNs,
  requestCode,
  sameRequestCode,
  staffDecisionDigest,
  SUPPORT_CHECKS,
  releaseDigest,
  sealBox,
  sealWith,
  shareCommitment,
  statementHash,
  validRelease,
  validStatement,
  vaultReady,
  deskSetHash,
  decisionProblem,
  DECISION_LIFE_MS,
  verifyApprovalByKey,
  type PasskeyApproval,
  type SealedBox,
  type VaultAttestation,
  type VaultContact,
  type Desk,
  type PasskeyResponse,
  type RecoveryStaff,
  type StaffDecision,
  type StaffHosts,
  type SignedDecision,
  type VaultRelease,
  type VaultStatement,
} from '@obiba/domain';
import type { AccountPolicyV2 } from '@obiba/near';
import type { DeskChain } from './chain';
import { councilDigest, type StarkSignature } from '@obiba/starknet-service';
import { brokenAt, record } from './log';
import type { DeskKeys, Keyring } from './keys';
import type { MailSender } from './sender';

export type Refusal =
  | 'bad_request'
  | 'not_found'
  | 'not_ready'
  | 'not_approved'
  | 'account_changed'
  | 'too_many'
  | 'blocked'
  | 'same_person'
  | 'wrong_code'
  | 'log_mismatch'
  | 'unavailable';

const MAX_KEPT = 20;
const MAX_WRONG_CODES = 5;
const SESSION_MS = 15 * 60_000;
const OPEN_MS = 5 * 60_000;

export class Refused extends Error {
  constructor(readonly reason: Refusal) {
    super(reason);
  }
}

export interface EnrolmentProof {
  approval?: PasskeyApproval;
  release?: VaultRelease;
}

interface Row {
  account: string;
  statement: VaultStatement;
  statement_hash: string;
  sealed_share: { iv: string; ct: string };
  sealed_contact: { iv: string; ct: string };
  passkeys: string[];
  confirmed_at: Date | null;
}

interface CaseRow {
  id: string;
  account: string;
  new_key: string;
  opened_nonce: string;
  status: 'OPEN' | 'APPROVED' | 'STOPPED';
  stop_hash: Buffer;
  notified_at: Date | null;
  approved_by: string | null;
  approval: SignedDecision | null;
  signature: DeskSignature | null;
  support: SignedDecision | null;
  clearance: SignedDecision | null;
  wrong_codes: number;
  cleared_by: string[];
  created_at: Date;
}

export interface DeskSignature {
  desk: string;
  nonce: string;
  signature: string;
}

export interface StaffView {
  token: string;
  staff: string;
  desk: Desk;
  step: 'approve' | 'clear' | 'none';
  status: CaseRow['status'];
  name: string;
  email: string;
  phone: string | null;
  account: string;
  newDevice: string;
  openedAt: string;
  supportBy: string | null;
  checks: string[];
}

export interface CaseView {
  status: CaseRow['status'];
  nonce: string;
  moved: boolean;
  ready: boolean;
  approval: SignedDecision | null;
  signature: DeskSignature | null;
  clearance: SignedDecision | null;
}

const UUID = /^[0-9a-f-]{36}$/;

export interface DeskOptions {
  desk: Desk;
  network: string;
  staff: readonly RecoveryStaff[];
  hosts: StaffHosts;
  stopUrl: string;
  savings: { chainId: string; council: string } | null;
  treasury?: string | null;
  now?: () => number;
}

export class RecoveryDeskService {
  private readonly now: () => number;

  constructor(
    private readonly pool: Pool,
    private readonly ring: Keyring,
    private readonly chain: DeskChain,
    private readonly sender: MailSender,
    private readonly opts: DeskOptions,
  ) {
    this.now = opts.now ?? Date.now;
  }

  identity() {
    const k = this.ring.current;
    return { desk: this.opts.desk, network: this.opts.network, publicKey: k.publicKey, boxKey: k.boxPublic, starkKey: k.starkPublic };
  }

  private async read(account: string): Promise<AccountPolicyV2 | null> {
    try {
      return await this.chain.policy(account);
    } catch {
      throw new Refused('unavailable');
    }
  }

  private async row(account: string): Promise<Row | null> {
    return (await this.pool.query<Row>('select * from enrolments where account = $1', [account])).rows[0] ?? null;
  }

  private async version(account: string, pick: { hash?: string; vaultId?: string }): Promise<Row | null> {
    const row = await this.row(account);
    if (!row || (pick.hash ?? row.statement_hash) !== row.statement_hash || (pick.vaultId ?? row.statement.vaultId) !== row.statement.vaultId) {
      const kept = (await this.pool.query<Row>("select statement, statement_hash, sealed_share, sealed_contact from kept where account = $1 and (statement_hash = $2 or statement->>'vaultId' = $3)", [account, pick.hash ?? null, pick.vaultId ?? null])).rows[0];
      return row && kept ? { ...row, ...kept } : null;
    }
    return row;
  }

  private write<T>(work: (c: PoolClient) => Promise<T>): Promise<T> {
    return withTx(this.pool, work);
  }

  private note(c: PoolClient, kind: string, account: string, detail: Record<string, string> = {}): Promise<void> {
    return record(c, this.ring.current, this.now(), kind, account, detail);
  }

  private event(account: string, kind: string): Promise<void> {
    return this.write((c) => this.note(c, kind, account));
  }

  private role(s: VaultStatement): number {
    return s.desks.findIndex((k) => this.ring.find(k) !== null);
  }

  private keysOf(s: VaultStatement): DeskKeys {
    const keys = this.ring.find(s.desks[this.role(s)]);
    if (!keys) throw new Refused('not_ready');
    return keys;
  }

  private async matching(row: Row, policy: AccountPolicyV2): Promise<Row | null> {
    if (policy.desks === deskSetHash(row.statement.desks)) return row;
    const kept = (await this.pool.query<Row>('select statement, statement_hash, sealed_share, sealed_contact from kept where account = $1 order by created_at desc', [row.account])).rows;
    const held = kept.find((k) => deskSetHash(k.statement.desks) === policy.desks);
    return held ? { ...row, ...held } : null;
  }

  private opened(s: VaultStatement, box: SealedBox): { share: Buffer; contact: VaultContact } {
    const at = this.role(s);
    try {
      const plain = JSON.parse(openBox(this.keysOf(s).boxSecret, box, `${statementHash(s)}|${at}`).toString()) as { share: string; contact: VaultContact };
      const share = Buffer.from(plain.share, 'base64');
      const { name, email, phone, salt } = plain.contact;
      if (share.length !== 33 || shareCommitment(s.vaultId, String(at), share) !== s.shares[at]) throw new Error('share');
      if (typeof name !== 'string' || name.trim().length === 0 || name.length > 120) throw new Error('contact');
      if (!/^[^@\s]{1,64}@[^@\s]{3,190}$/.test(email) || (phone !== null && !/^\+\d{7,15}$/.test(phone)) || contactHash(s.vaultId, { name, email, phone, salt }) !== s.contactHash) throw new Error('contact');
      return { share, contact: { name, email, phone, salt } };
    } catch {
      throw new Refused('bad_request');
    }
  }

  private allowed(s: VaultStatement, policy: AccountPolicyV2, proof: EnrolmentProof): boolean {
    const hash = statementHash(s);
    if (!proof.approval || !policy.passkeys.includes(proof.approval.key)) return false;
    if (!proof.release) return verifyApprovalByKey(proof.approval, policy.rp_id, Buffer.from(hash, 'hex'));
    const r = proof.release;
    return r.next === hash && r.account === s.account && r.network === s.network && validRelease(r, this.now()) && verifyApprovalByKey(proof.approval, policy.rp_id, releaseDigest(r));
  }

  async enrol(s: VaultStatement, box: SealedBox, proof: EnrolmentProof = {}): Promise<{ desk: string }> {
    if (!validStatement(s) || s.network !== this.opts.network || this.role(s) < 0 || !isSealedBox(box)) throw new Refused('bad_request');
    const hash = statementHash(s);
    const known = await this.row(s.account);
    const keys = this.keysOf(s);
    const receipt = { desk: keys.publicKey };
    if (known && (await this.version(s.account, { hash }))) return receipt;
    const { share, contact } = this.opened(s, box);
    const policy = await this.read(s.account);
    if (policy) {
      const rotating = s.desks[this.role(s)] === this.ring.current.publicKey && known !== null && proof.release !== undefined && (await this.matching(known, policy)) !== null;
      if ((policy.desks !== deskSetHash(s.desks) && !rotating) || !policy.passkeys.includes(s.passkey) || policy.recovery_at_ns !== null) throw new Refused('account_changed');
      if (!this.allowed(s, policy, proof)) throw new Refused('not_approved');
    } else if (known?.confirmed_at) {
      throw new Refused('unavailable');
    }
    const at = `${s.account}|${hash}`;
    await this.write(async (c) => {
      const open = (await c.query<{ n: number }>('select count(*)::int as n from kept where account = $1', [s.account])).rows[0]!.n;
      if (open >= MAX_KEPT) throw new Refused('too_many');
      if (known?.confirmed_at)
        await c.query('insert into kept(account, statement_hash, statement, sealed_share, sealed_contact) select account, statement_hash, statement, sealed_share, sealed_contact from enrolments where account = $1 on conflict do nothing', [s.account]);
      const saved = await c.query(
        `insert into enrolments(account, statement, statement_hash, sealed_share, sealed_contact, passkeys, confirmed_at) values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (account) do update set statement = excluded.statement, statement_hash = excluded.statement_hash, sealed_share = excluded.sealed_share,
           sealed_contact = excluded.sealed_contact, passkeys = excluded.passkeys, confirmed_at = excluded.confirmed_at, updated_at = now()
         where enrolments.statement_hash is not distinct from $8`,
        [
          s.account,
          JSON.stringify(s),
          hash,
          JSON.stringify(sealWith(keys.storageKey, share, `share|${at}`)),
          JSON.stringify(sealWith(keys.storageKey, Buffer.from(JSON.stringify(contact)), `contact|${at}`)),
          [...new Set([...(known?.passkeys ?? []), ...(policy?.passkeys ?? []), s.passkey])],
          policy ? new Date(this.now()) : null,
          known?.statement_hash ?? null,
        ],
      );
      if (!saved.rowCount) throw new Refused('account_changed');
      await this.note(c, 'enrolled', s.account);
    });
    return receipt;
  }

  async settle(account: string, attestations: VaultAttestation[]): Promise<{ settled: true }> {
    const row = await this.row(account);
    if (!row || !Array.isArray(attestations) || attestations.length > 4 || !vaultReady(row.statement, attestations, this.now())) throw new Refused('not_ready');
    await this.write(async (c) => {
      const gone = await c.query('delete from kept where account = $1', [account]);
      if (gone.rowCount) await this.note(c, 'settled', account);
    });
    return { settled: true };
  }

  private share(row: Row): Buffer {
    const share = openWith(this.keysOf(row.statement).storageKey, row.sealed_share, `share|${row.account}|${row.statement_hash}`);
    if (shareCommitment(row.statement.vaultId, String(this.role(row.statement)), share) !== row.statement.shares[this.role(row.statement)]) throw new Refused('not_ready');
    return share;
  }

  private contact(row: Row): VaultContact {
    return JSON.parse(openWith(this.keysOf(row.statement).storageKey, row.sealed_contact, `contact|${row.account}|${row.statement_hash}`).toString()) as VaultContact;
  }

  async attest(account: string, hash?: string): Promise<VaultAttestation & { statementHash: string }> {
    const row = await this.version(account, { hash });
    if (!row) throw new Refused('not_found');
    const policy = await this.read(account);
    if (!policy || policy.desks !== deskSetHash(row.statement.desks) || policy.recovery_at_ns !== null) throw new Refused('not_ready');
    if (!row.confirmed_at && !policy.passkeys.includes(row.statement.passkey)) throw new Refused('not_ready');
    this.share(row);
    this.contact(row);
    await this.pool.query(
      'update enrolments set confirmed_at = coalesce(confirmed_at, to_timestamp($2 / 1000.0)), passkeys = (select array_agg(distinct k) from unnest(passkeys || $3::text[]) k) where account = $1',
      [account, this.now(), policy.passkeys],
    );
    const at = this.now();
    const keys = this.keysOf(row.statement);
    return { statementHash: row.statement_hash, desk: keys.publicKey, at, signature: keys.sign(attestationDigest(row.statement_hash, keys.publicKey, at)) };
  }

  private async live(account: string): Promise<{ row: Row; policy: AccountPolicyV2 }> {
    const known = await this.row(account);
    if (!known) throw new Refused('not_found');
    const policy = await this.read(account);
    const row = policy && (await this.matching(known, policy));
    if (!policy || !row) throw new Refused('account_changed');
    return { row, policy };
  }

  private async case(id: string): Promise<CaseRow> {
    if (!UUID.test(id)) throw new Refused('bad_request');
    const r = (await this.pool.query<CaseRow>('select * from cases where id = $1', [id])).rows[0];
    if (!r) throw new Refused('not_found');
    return r;
  }

  private async tellStaff(subject: string, caseId: string): Promise<void> {
    const to = this.opts.staff.filter((s) => s.desk === this.opts.desk);
    await Promise.all(to.map((s) => this.sender.send(s.email, { subject, text: `Recovery request ${caseId} is waiting for the ${this.opts.desk} team.\n\nhttps://${this.opts.hosts[this.opts.desk]}/staff#${caseId}` }).catch(() => undefined)));
  }

  private async tellCustomer(r: CaseRow, row: Row): Promise<void> {
    if (this.opts.desk !== 'security' || r.notified_at) return;
    const link = randomBytes(24).toString('base64url');
    await this.pool.query('update cases set stop_hash = $2 where id = $1', [r.id, this.ring.current.linkHash(r.id, link)]);
    try {
      await this.sender.send(this.contact(row).email, {
        subject: 'Someone asked to restore your Obiba account',
        text: `We received a request to move your Obiba account to a new device.\n\nIf this was you, there is nothing to do. We finish within 24 hours.\n\nIf this was not you, stop it now:\n${this.opts.stopUrl}#${r.id}.${link}`,
      });
    } catch {
      throw new Refused('unavailable');
    }
    await this.write(async (c) => {
      await c.query('update cases set notified_at = to_timestamp($2 / 1000.0), updated_at = now() where id = $1', [r.id, this.now()]);
      await this.note(c, 'customer_told', r.account, { case: r.id });
    });
  }

  async open(input: { caseId: string; account: string; newKey: string }): Promise<CaseView> {
    if (!UUID.test(input.caseId)) throw new Refused('bad_request');
    const { row, policy } = await this.live(input.account);
    const known = (await this.pool.query<CaseRow>('select * from cases where id = $1', [input.caseId])).rows[0];
    if (known && (known.account !== input.account || known.new_key !== input.newKey)) throw new Refused('bad_request');
    if (!known) {
      if (policy.recovery_at_ns !== null || policy.passkeys.includes(input.newKey)) throw new Refused('account_changed');
      if (!row.confirmed_at) await this.attest(input.account);
      await this.write(async (c) => {
        await c.query("insert into cases(id, account, new_key, opened_nonce, status, stop_hash, created_at) values ($1, $2, $3, $4, 'OPEN', $5, to_timestamp($6 / 1000.0))", [
          input.caseId, input.account, input.newKey, policy.nonce, randomBytes(32), this.now(),
        ]);
        await this.note(c, 'case_opened', input.account, { case: input.caseId, new_key: input.newKey });
      });
      if (this.opts.desk === 'support') await this.tellStaff('New account recovery request', input.caseId);
    }
    await this.tellCustomer(await this.case(input.caseId), row);
    return this.view(input.caseId);
  }

  async view(id: string): Promise<CaseView> {
    const r = await this.case(id);
    const { policy } = await this.live(r.account);
    return { status: r.status, nonce: policy.nonce, moved: policy.nonce !== r.opened_nonce, ready: this.opts.desk !== 'security' || r.notified_at !== null, approval: r.approval, signature: r.signature, clearance: r.clearance };
  }

  async remind(id: string): Promise<void> {
    const r = await this.case(id);
    if (r.status === 'OPEN') await this.tellStaff('Account recovery request is late', r.id);
  }

  private async approve(id: string, own: SignedDecision): Promise<void> {
    const r = await this.case(id);
    if (r.status === 'STOPPED') throw new Refused('blocked');
    if (this.opts.desk === 'security' && !r.notified_at) throw new Refused('not_ready');
    const { row, policy } = await this.live(r.account);
    if (policy.nonce !== r.opened_nonce || policy.recovery_at_ns !== null || policy.passkeys.includes(r.new_key)) throw new Refused('account_changed');
    const expected = { network: this.opts.network, caseId: r.id, account: r.account, nonce: policy.nonce, newKey: r.new_key, decision: 'approve' as const };
    const check = (d: SignedDecision, desk: Desk, maxAge?: number) => decisionProblem(d, { ...expected, desk }, this.opts.staff, this.opts.hosts, this.now(), maxAge);
    if (check(own, this.opts.desk) !== null) throw new Refused('not_approved');
    if (this.opts.desk === 'security' && (!r.support || check(r.support, 'support', DECISION_LIFE_MS) !== null)) throw new Refused('not_approved');
    if (r.cleared_by.includes(own.decision.staff)) throw new Refused('same_person');
    const supported = this.opts.desk === 'support' ? own : r.support!;
    const keys = this.keysOf(row.statement);
    const digest = recoveryDigest(this.opts.network, r.account, policy.nonce, r.new_key, recoveryExpiryNs(supported.decision.issuedAt));
    const signature: DeskSignature = { desk: keys.publicKey, nonce: policy.nonce, signature: keys.sign(digest) };
    await this.write(async (c) => {
      const moved = await c.query("update cases set status = 'APPROVED', approved_by = $2, approval = $3, signature = $4, updated_at = now() where id = $1 and status in ('OPEN', 'APPROVED')", [r.id, own.decision.staff, JSON.stringify(own), JSON.stringify(signature)]);
      if (!moved.rowCount) throw new Refused('blocked');
      await this.note(c, 'approved', r.account, { case: r.id, staff: own.decision.staff, nonce: policy.nonce, new_key: r.new_key });
    });
  }

  async supported(id: string, support: SignedDecision): Promise<void> {
    const r = await this.case(id);
    if (this.opts.desk !== 'security' || r.status !== 'OPEN') throw new Refused('not_ready');
    const { policy } = await this.live(r.account);
    const expected = { network: this.opts.network, caseId: r.id, account: r.account, nonce: policy.nonce, newKey: r.new_key, desk: 'support' as const, decision: 'approve' as const };
    if (decisionProblem(support, expected, this.opts.staff, this.opts.hosts, this.now(), DECISION_LIFE_MS) !== null) throw new Refused('not_approved');
    const saved = await this.pool.query("update cases set support = $2, updated_at = now() where id = $1 and status = 'OPEN' and (support is null or (support->'decision'->>'issuedAt')::numeric < $3)", [r.id, JSON.stringify(support), support.decision.issuedAt]);
    if (saved.rowCount) await this.tellStaff('Account recovery needs your approval', r.id);
  }

  openChallenge(id: string): { challenge: string; issuedAt: number; host: string } {
    if (!UUID.test(id)) throw new Refused('bad_request');
    const issuedAt = this.now();
    return { challenge: this.openDigest(id, issuedAt).toString('base64url'), issuedAt, host: this.opts.hosts[this.opts.desk] };
  }

  private openDigest(id: string, issuedAt: number): Buffer {
    return createHash('sha256').update(JSON.stringify(['obiba-desk-open/v1', this.opts.network, this.opts.desk, id, issuedAt])).digest();
  }

  private member(response: PasskeyResponse, digest: Buffer): RecoveryStaff {
    const found = this.opts.staff.find((s) => {
      if (s.desk !== this.opts.desk) return false;
      try {
        return verifyApprovalByKey(approvalByKey(s.key, response), this.opts.hosts[this.opts.desk], digest);
      } catch {
        return false;
      }
    });
    if (!found) throw new Refused('not_approved');
    return found;
  }

  private token(id: string, staff: string): string {
    const body = Buffer.from(JSON.stringify([id, staff, this.now() + SESSION_MS])).toString('base64url');
    return `${body}.${this.ring.current.sessionTag(body).toString('base64url')}`;
  }

  private session(token: string): { id: string; staff: RecoveryStaff } {
    const [body, tag] = token.split('.');
    const given = Buffer.from(tag ?? '', 'base64url');
    const want = this.ring.current.sessionTag(body ?? '');
    if (!body || given.length !== want.length || !timingSafeEqual(given, want)) throw new Refused('not_approved');
    const [id, email, until] = JSON.parse(Buffer.from(body, 'base64url').toString()) as [string, string, number];
    const staff = this.opts.staff.find((s) => s.email === email && s.desk === this.opts.desk);
    if (!staff || until < this.now()) throw new Refused('not_approved');
    return { id, staff };
  }

  private step(r: CaseRow): StaffView['step'] {
    if (r.status === 'STOPPED') return this.opts.desk === 'security' && !r.clearance ? 'clear' : 'none';
    if (r.status !== 'OPEN') return 'none';
    return this.opts.desk === 'support' || (r.support !== null && r.notified_at !== null) ? 'approve' : 'none';
  }

  async openForStaff(id: string, issuedAt: number, response: PasskeyResponse): Promise<StaffView> {
    if (!UUID.test(id) || !Number.isSafeInteger(issuedAt) || issuedAt > this.now() + 60_000 || this.now() - issuedAt > OPEN_MS) throw new Refused('bad_request');
    const staff = this.member(response, this.openDigest(id, issuedAt));
    const r = await this.case(id);
    const { row } = await this.live(r.account);
    const contact = this.contact(row);
    await this.write((c) => this.note(c, 'viewed', r.account, { case: r.id, staff: staff.email }));
    return {
      token: this.token(r.id, staff.email), staff: staff.email, desk: this.opts.desk, step: this.step(r), status: r.status, name: contact.name, email: contact.email, phone: contact.phone, account: r.account,
      newDevice: r.new_key, openedAt: r.created_at.toISOString(), supportBy: r.support?.decision.staff ?? null, checks: this.opts.desk === 'support' ? [...SUPPORT_CHECKS] : [],
    };
  }

  async prepareDecision(token: string, typed: string): Promise<{ decision: StaffDecision; challenge: string; host: string }> {
    const { id, staff } = this.session(token);
    const r = await this.case(id);
    const step = this.step(r);
    if (step === 'none') throw new Refused(r.status === 'STOPPED' ? 'blocked' : 'not_ready');
    const code = requestCode(this.opts.network, r.account, r.new_key);
    if (this.opts.desk === 'support') {
      const tries = await this.pool.query<{ wrong_codes: number }>('update cases set wrong_codes = wrong_codes + 1 where id = $1 and wrong_codes < $2 returning wrong_codes', [r.id, MAX_WRONG_CODES]);
      if (!tries.rowCount) throw new Refused('blocked');
      if (!sameRequestCode(typed, code)) {
        await this.write((c) => this.note(c, 'wrong_code', r.account, { case: r.id, staff: staff.email }));
        if (tries.rows[0]!.wrong_codes >= MAX_WRONG_CODES) await this.stopCase(r.id);
        throw new Refused('wrong_code');
      }
      await this.pool.query('update cases set wrong_codes = 0 where id = $1', [r.id]);
    }
    const { policy } = await this.live(r.account);
    const decision: StaffDecision = {
      network: this.opts.network, caseId: r.id, account: r.account, nonce: policy.nonce, newKey: r.new_key, code, desk: this.opts.desk, staff: staff.email, decision: step,
      checks: this.opts.desk === 'support' ? [...SUPPORT_CHECKS] : [], issuedAt: this.now(),
    };
    return { decision, challenge: staffDecisionDigest(decision).toString('base64url'), host: this.opts.hosts[this.opts.desk] };
  }

  async decide(token: string, decision: StaffDecision, response: PasskeyResponse): Promise<void> {
    const { id, staff } = this.session(token);
    if (decision.caseId !== id || decision.staff !== staff.email) throw new Refused('not_approved');
    let own: SignedDecision;
    try {
      own = { decision, approval: approvalByKey(staff.key, response) };
    } catch {
      throw new Refused('not_approved');
    }
    if (decision.decision === 'clear') await this.clear(id, own);
    else await this.approve(id, own);
  }

  async stopCase(id: string, by: 'customer' | 'console' = 'console'): Promise<void> {
    const r = await this.case(id);
    if (r.status === 'STOPPED') return;
    await this.write(async (c) => {
      await c.query("update cases set status = 'STOPPED', approved_by = null, approval = null, signature = null, support = null, clearance = null, updated_at = now() where id = $1", [r.id]);
      await this.note(c, 'stopped', r.account, { case: r.id, by });
    });
  }

  async stop(token: string): Promise<void> {
    const [id, secret] = token.split('.');
    const r = await this.case(id ?? '');
    if (!secret || !this.ring.opensLink(r.id, secret, r.stop_hash)) throw new Refused('not_found');
    await this.stopCase(r.id, 'customer');
  }

  async clear(id: string, signed: SignedDecision): Promise<void> {
    const r = await this.case(id);
    if (r.status === 'OPEN' && r.clearance?.approval.signature === signed.approval.signature) return;
    if (r.status !== 'STOPPED') throw new Refused('not_ready');
    const { policy } = await this.live(r.account);
    if (policy.recovery_at_ns !== null || policy.passkeys.includes(r.new_key)) throw new Refused('account_changed');
    const expected = { network: this.opts.network, caseId: r.id, account: r.account, nonce: policy.nonce, newKey: r.new_key, desk: 'security' as const, decision: 'clear' as const };
    if (decisionProblem(signed, expected, this.opts.staff, this.opts.hosts, this.now(), this.opts.desk === 'security' ? undefined : DECISION_LIFE_MS) !== null) throw new Refused('not_approved');
    await this.write(async (c) => {
      const moved = await c.query("update cases set status = 'OPEN', opened_nonce = $2, approved_by = null, cleared_by = array_append(cleared_by, $3), clearance = $4, wrong_codes = 0, updated_at = now() where id = $1 and status = 'STOPPED'", [r.id, policy.nonce, signed.decision.staff, JSON.stringify(signed)]);
      if (!moved.rowCount) throw new Refused('not_ready');
      await this.note(c, 'cleared', r.account, { case: r.id, staff: signed.decision.staff });
    });
  }

  async cancel(id: string): Promise<{ desk: string; nonce: string; signature: string }> {
    const r = await this.case(id);
    const { row, policy } = await this.live(r.account);
    if (r.status !== 'STOPPED' || policy.recovery_at_ns === null || policy.recovery_passkey !== r.new_key) throw new Refused('not_ready');
    await this.write((c) => this.note(c, 'cancel_signed', r.account, { case: r.id }));
    const keys = this.keysOf(row.statement);
    return { desk: keys.publicKey, nonce: policy.nonce, signature: keys.sign(cancelRecoveryDigest(this.opts.network, r.account, policy.nonce, r.new_key)) };
  }

  async anchor(seq: string, hash: string): Promise<void> {
    if (!/^[1-9]\d{0,17}$/.test(seq) || !/^[0-9a-f]{64}$/.test(hash)) throw new Refused('bad_request');
    await this.write(async (c) => {
      const added = await c.query('insert into heads(seq, hash) values ($1, $2) on conflict do nothing', [seq, hash]);
      if (added.rowCount) return;
      const same = await c.query('select 1 from heads where seq = $1 and hash = $2', [seq, hash]);
      if (!same.rowCount) throw new Refused('log_mismatch');
    });
  }

  async heads(): Promise<Array<{ seq: string; hash: string }>> {
    return (await this.pool.query<{ seq: string; hash: string }>('select seq::text, hash from heads order by heads.seq desc limit 500')).rows;
  }

  async audit(): Promise<{ ok: boolean; brokenAt: string | null }> {
    const at = await brokenAt(this.pool, this.ring.publicKeys);
    return { ok: at === null, brokenAt: at };
  }

  async savings(input: { account: string; newKey: string; savings: string }): Promise<{ digest: string; desk: string; signature: StarkSignature }> {
    const cfg = this.opts.savings;
    if (!cfg) throw new Refused('unavailable');
    const { row, policy } = await this.live(input.account);
    if (!row.confirmed_at) throw new Refused('not_found');
    const waiting = policy.recovery_at_ns !== null && policy.recovery_passkey === input.newKey;
    const restored = policy.recovery_at_ns === null && policy.passkeys.length === 1 && policy.passkeys[0] === input.newKey;
    if (!waiting && !restored) throw new Refused('not_approved');
    let current;
    try {
      current = await this.chain.savings(cfg.council, input.savings);
    } catch {
      throw new Refused('unavailable');
    }
    const owners = [...row.passkeys, ...(waiting ? policy.passkeys : [])].map((k) => passkeyPoint(k));
    const same = (b: Buffer, n: bigint) => BigInt(`0x${b.toString('hex')}`) === n;
    if (BigInt(current.guardian) !== BigInt(cfg.council) || !owners.some((o) => same(o.x, current.passkeyX) && same(o.y, current.passkeyY))) throw new Refused('not_approved');
    if (current.waiting) throw new Refused('account_changed');
    const to = passkeyPoint(input.newKey);
    const digest = councilDigest({ ...cfg, action: 'BEGIN', account: input.savings, x: BigInt(`0x${to.x.toString('hex')}`), y: BigInt(`0x${to.y.toString('hex')}`), nonce: current.nonce });
    await this.event(input.account, 'savings_signed');
    const keys = this.keysOf(row.statement);
    return { digest, desk: keys.starkPublic, signature: keys.signStark(digest) };
  }

  async treasury(input: { account: string; newKey: string; oldKey: string; business: string; expiresAtNs: string }): Promise<{ desk: string; nonce: string; signature: string }> {
    const contract = this.opts.treasury;
    if (!contract) throw new Refused('unavailable');
    if (!/^[0-9a-f]{32}$/.test(input.business) || !/^\d{1,20}$/.test(input.expiresAtNs)) throw new Refused('bad_request');
    const left = Number(BigInt(input.expiresAtNs) / 1_000_000n) - this.now();
    if (left <= 0 || left > RECOVERY_APPROVAL_LIFE_MS) throw new Refused('bad_request');
    const { row, policy } = await this.live(input.account);
    if (!row.confirmed_at) throw new Refused('not_found');
    if (policy.recovery_at_ns !== null || policy.passkeys.length !== 1 || policy.passkeys[0] !== input.newKey || input.oldKey === input.newKey || !row.passkeys.includes(input.oldKey)) throw new Refused('not_approved');
    let live;
    try {
      live = await this.chain.business(contract, input.business);
    } catch {
      throw new Refused('unavailable');
    }
    if (live.recovery_at_ns !== null || live.members.some((m) => m.key === input.newKey) || !live.members.some((m) => m.key === input.oldKey)) throw new Refused('account_changed');
    await this.event(input.account, 'treasury_signed');
    const keys = this.keysOf(row.statement);
    return { desk: keys.publicKey, nonce: live.nonce, signature: keys.sign(treasuryRecoveryDigest(this.opts.network, contract, input.business, live.nonce, input.oldKey, input.newKey, input.expiresAtNs)) };
  }

  async release(r: VaultRelease, approval: PasskeyApproval): Promise<{ role: number; box: SealedBox }> {
    if (r.network !== this.opts.network || !validRelease(r, this.now())) throw new Refused('bad_request');
    const row = await this.version(r.account, { vaultId: r.vaultId });
    if (!row) throw new Refused('not_found');
    const policy = await this.read(r.account);
    if (!policy || policy.recovery_at_ns !== null || !policy.passkeys.includes(approval.key)) throw new Refused('not_approved');
    const digest = releaseDigest(r);
    if (!verifyApprovalByKey(approval, policy.rp_id, digest)) throw new Refused('not_approved');
    const role = this.role(row.statement);
    const box = sealBox(r.releasePub, this.share(row), `${digest.toString('hex')}|${role}`);
    await this.event(r.account, 'released');
    if (this.opts.desk === 'security') await this.sender
      .send(this.contact(row).email, { subject: 'Your Obiba backup was opened', text: 'Your account backup was opened on a device that uses your passkey. If this was not you, contact Obiba support now.' })
      .catch(() => undefined);
    return { role, box };
  }
}
