import { Inject } from '@nestjs/common';
import { Args, Context, Field, ID, InputType, Mutation, ObjectType, Query, Resolver } from '@nestjs/graphql';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import type { Pool, PoolClient } from 'pg';
import { withUserTx } from '@obiba/db';
import { accountNameProblem, ed25519KeyBytes, newHexId, passkeyFromCose, changeDigest, passkeyApproval, verifyPasskeyApproval, type AccountChange, type PasskeyApproval } from '@obiba/domain';
import { appError } from '../errors';
import { AuditService } from '../infra/audit';
import { GuardianClient } from '../infra/guardian-client';
import { changeNonceOf, type AccountCallV2 } from '@obiba/near';
import { NearChain } from '../infra/near-chain';
import { APP_CONFIG, type AppConfig } from '../config';
import { PG_POOL } from '../infra/tokens';
import { RateLimit, RequireFreshSession } from '../security/decorators';
import { KillSwitch } from '../security/kill-switch';
import { identityOf, type ObibaRequest } from '../security/request';
import { Approvals, USABLE_PASSKEY, parseCeremonyResponse as parseResponse, storedCredential as stored } from '../security/approvals';
import { WebAuthnService, newPrfSalt, newUserHandle } from '../security/webauthn';
import { activeAccount } from './payments.resolver';
import { AccountCall, callView, type CallRow } from './signing.resolver';

const MAX_DEVICES = 5;
const GRANT_MINUTES = 10;
const MAX_LABEL = 80;
const WRAPPED = /^[A-Za-z0-9+/]{64}$/;
const IV = /^[A-Za-z0-9+/]{16}$/;
const GUARDIAN_SIG = /^[A-Za-z0-9+/]{86}==$/;
const NONCE = /^\d{1,20}$/;
const IN_FLIGHT_MINUTES = 30;
const COOLING_OFF_HOURS = 24;
const USABLE = USABLE_PASSKEY;
const PURPOSES = new Set(['enrol', 'remove']);

@ObjectType()
export class PasskeyView {
  @Field(() => ID) id!: string;
  @Field(() => String, { nullable: true }) label!: string | null;
  @Field() backedUp!: boolean;
  @Field() createdAt!: string;
  @Field(() => String, { nullable: true }) lastUsedAt!: string | null;
  @Field(() => String, { nullable: true }) usableAt!: string | null;
}

@ObjectType()
export class PasskeyRegistrationOptions {
  @Field() optionsJson!: string;
  @Field() prfSalt!: string;
}

@ObjectType()
export class PasskeySalt {
  @Field() credentialId!: string;
  @Field() prfSalt!: string;
}

@ObjectType()
export class PasskeySignInOptions {
  @Field() optionsJson!: string;
  @Field(() => [PasskeySalt]) salts!: PasskeySalt[];
}

@ObjectType()
export class PasskeySignInGrant {
  @Field(() => AccountCall) call!: AccountCall;
  @Field() credentialId!: string;
  @Field() devicePublicKey!: string;
  @Field() wrappedKey!: string;
  @Field() iv!: string;
}

@ObjectType()
export class AccountChangeView {
  @Field(() => ID) callId!: string;
  @Field() accountId!: string;
  @Field() changeJson!: string;
  @Field() nonce!: string;
  @Field(() => [String]) approverIds!: string[];
}

@InputType()
export class FinishPasskeyRegistrationInput {
  @Field() responseJson!: string;
  @Field() devicePublicKey!: string;
  @Field() wrappedKey!: string;
  @Field() iv!: string;
  @Field(() => String, { nullable: true }) label?: string | null;
  @Field(() => String, { nullable: true }) approvalJson?: string | null;
}

interface PasskeyRow {
  id: string;
  credential_id: string;
  public_key: string;
  counter: string;
  transports: string[];
  device_public_key: string;
  wrapped_key: string;
  wrap_iv: string;
  prf_salt: string;
  label: string | null;
  backed_up: boolean;
  created_at: Date;
  last_used_at: Date | null;
  usable_at: Date | null;
}

function label(raw: string | null | undefined): string | null {
  const v = (raw ?? '').replace(/[^A-Za-z0-9 .()'-]/g, '').replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL);
  return v === '' ? null : v;
}

function validKey(key: string, field: string): void {
  try {
    ed25519KeyBytes(key);
  } catch {
    throw appError('BAD_INPUT', field);
  }
}

function bearer(req: ObibaRequest): string {
  const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
  if (!token) throw appError('UNAUTHENTICATED');
  return token;
}

async function expireStale(c: PoolClient, uid: string, reason: 'expired' | 'superseded' = 'expired'): Promise<void> {
  const stale = await c.query<{ call_id: string; public_key: string }>(
    `select g.call_id, g.public_key from ops.device_grants g join ops.account_calls a on a.call_id = g.call_id
      where g.uid = $1 and a.status = 'PREPARED' and ($2 = 'superseded' or g.expires_at < now()) for update of a`,
    [uid, reason],
  );
  for (const s of stale.rows) await abandon(c, uid, s.call_id, s.public_key, reason);
}

function approvalBinding(purpose: string, publicKey: string | null): string {
  return `${purpose}:${publicKey ?? ''}`;
}

async function abandon(c: PoolClient, uid: string, callId: string, publicKey: string, reason: string): Promise<void> {
  await c.query("update ops.account_calls set status = 'FAILED', reason = $2, updated_at = now() where call_id = $1 and status = 'PREPARED'", [callId, reason]);
  await c.query("update identity.devices set status = 'revoked' where uid = $1 and public_key = $2 and status = 'pending'", [uid, publicKey]);
  await c.query("update identity.passkeys set status = 'revoked', wrapped_key = null, wrap_iv = null, revoked_at = now() where uid = $1 and device_public_key = $2 and status = 'pending'", [uid, publicKey]);
}

async function requireSavingsReleased(c: PoolClient, publicKey: string): Promise<void> {
  const r = await c.query<{ state: string }>('select starknet.my_passkey_savings_state($1) as state', [publicKey]);
  const state = r.rows[0]?.state;
  if (state === 'HOLDS') throw appError('CONFLICT', 'savings');
  if (state !== 'NONE' && state !== 'EMPTY') throw appError('CONFLICT', 'busy');
  const earn = await c.query<{ held: boolean }>('select ops.my_passkey_opens_private_money($1) as held', [publicKey]);
  if (earn.rows[0]?.held) throw appError('CONFLICT', 'savings');
  const passkey = (await c.query<{ uid: string; public_key: string }>("select uid, public_key from identity.passkeys where device_public_key = $1 and status = 'active'", [publicKey])).rows[0];
  if (!passkey) return;
  const treasury = await c.query<{ held: boolean }>('select ops.holds_treasury_key($1, $2) as held', [passkey.uid, passkeyFromCose(Buffer.from(passkey.public_key, 'base64url'))]);
  if (treasury.rows[0]?.held) throw appError('CONFLICT', 'treasury');
}

async function requireVersion(c: PoolClient, accountId: string, version: 1 | 2): Promise<void> {
  const r = await c.query<{ contract_version: number }>('select contract_version from chain.accounts where account_id = $1', [accountId]);
  if (r.rows[0]?.contract_version !== version) throw appError('SIGNED_OP_MISMATCH');
}

async function lockUser(c: PoolClient, uid: string): Promise<void> {
  await c.query("select pg_advisory_xact_lock(hashtextextended('obiba:device-change:' || $1, 0))", [uid]);
}

async function changeInFlight(c: PoolClient, uid: string): Promise<boolean> {
  const r = await c.query(
    `select 1 from ops.account_calls a join ops.device_grants g on g.call_id = a.call_id
      where a.uid = $1 and a.status = 'SUBMITTED' and a.updated_at > now() - make_interval(mins => $2) for update of a`,
    [uid, IN_FLIGHT_MINUTES],
  );
  return (r.rowCount ?? 0) > 0;
}

async function deviceCount(c: PoolClient, uid: string): Promise<number> {
  const r = await c.query<{ n: string }>("select count(*)::text as n from identity.devices where uid = $1 and status <> 'revoked'", [uid]);
  return Number(r.rows[0]!.n);
}

@Resolver()
export class PasskeysResolver {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly webauthn: WebAuthnService,
    private readonly guardian: GuardianClient,
    private readonly audit: AuditService,
    private readonly approvals: Approvals,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly chain: NearChain,
  ) {}

  @Query(() => [PasskeyView])
  async passkeys(@Context('req') req: ObibaRequest): Promise<PasskeyView[]> {
    const { uid } = identityOf(req);
    const r = await withUserTx(this.pool, uid, (c) =>
      c.query<PasskeyRow>("select id, label, backed_up, created_at, last_used_at, usable_at from identity.passkeys where uid = $1 and status = 'active' order by created_at", [uid]),
    );
    return r.rows.map((p) => ({
      id: p.id,
      label: p.label,
      backedUp: p.backed_up,
      createdAt: new Date(p.created_at).toISOString(),
      lastUsedAt: p.last_used_at ? new Date(p.last_used_at).toISOString() : null,
      usableAt: p.usable_at ? new Date(p.usable_at).toISOString() : null,
    }));
  }

  @Mutation(() => PasskeyRegistrationOptions)
  @RequireFreshSession()
  @RateLimit('passkey_options', 'passkey_options_ip')
  async beginPasskeyRegistration(@Context('req') req: ObibaRequest): Promise<PasskeyRegistrationOptions> {
    const { uid, emailVerified } = identityOf(req);
    if (!emailVerified) throw appError('EMAIL_NOT_VERIFIED');
    const ctx = await withUserTx(this.pool, uid, async (c) => {
      if (!(await this.opensAccount(c, uid))) {
        await activeAccount(c, uid);
        await expireStale(c, uid);
        const active = await c.query("select 1 from identity.devices where uid = $1 and status = 'active' and kind = 'browser'", [uid]);
        if (!active.rowCount) throw appError('FORBIDDEN');
      }
      if ((await deviceCount(c, uid)) >= MAX_DEVICES) throw appError('CONFLICT', 'devices');
      await c.query('insert into identity.webauthn_users(uid, handle) values ($1, $2) on conflict (uid) do nothing', [uid, newUserHandle()]);
      const user = await c.query<{ handle: string; email: string; display_name: string }>(
        'select w.handle, u.email, u.display_name from identity.webauthn_users w join identity.users u on u.uid = w.uid where w.uid = $1',
        [uid],
      );
      const existing = await c.query<PasskeyRow>("select credential_id, public_key, counter, transports from identity.passkeys where uid = $1 and status <> 'revoked'", [uid]);
      return { user: user.rows[0]!, exclude: existing.rows.map(stored) };
    });
    const prfSalt = newPrfSalt();
    const options = await this.webauthn.registrationOptions(uid, { handle: ctx.user.handle, name: ctx.user.email, displayName: ctx.user.display_name }, ctx.exclude, prfSalt);
    return { optionsJson: JSON.stringify(options), prfSalt };
  }

  @Mutation(() => AccountCall)
  @RequireFreshSession()
  @RateLimit('passkey_verify', 'passkey_verify_ip')
  @KillSwitch('provisioning')
  async finishPasskeyRegistration(@Context('req') req: ObibaRequest, @Args('input') input: FinishPasskeyRegistrationInput): Promise<AccountCall> {
    const { uid, emailVerified } = identityOf(req);
    if (!emailVerified) throw appError('EMAIL_NOT_VERIFIED');
    validKey(input.devicePublicKey, 'devicePublicKey');
    if (!WRAPPED.test(input.wrappedKey)) throw appError('BAD_INPUT', 'wrappedKey');
    if (!IV.test(input.iv)) throw appError('BAD_INPUT', 'iv');
    const response = parseResponse<RegistrationResponseJSON>(input.responseJson);
    const idToken = bearer(req);
    const approved = (await this.requireApproval(req, uid, 'enrol', null, input.approvalJson ?? null)) || (await this.firstPasskey(uid));
    const passkey = await this.webauthn.verifyRegistration(uid, response);
    const name = label(input.label);
    const call = await this.store(uid, async (c, accountId) => {
      await c.query("insert into identity.devices(uid, public_key, initial, status, kind, label) values ($1, $2, false, 'pending', 'passkey', $3)", [uid, input.devicePublicKey, name]);
      await c.query(
        `insert into identity.passkeys(uid, credential_id, public_key, counter, transports, aaguid, backed_up, device_public_key, wrapped_key, wrap_iv, prf_salt, label, usable_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, case when $13 then null else now() + make_interval(hours => $14) end)`,
        [uid, passkey.credentialId, passkey.publicKey, passkey.counter, passkey.transports, passkey.aaguid, passkey.backedUp, input.devicePublicKey, input.wrappedKey, input.iv, passkey.prfSalt, name, approved, COOLING_OFF_HOURS],
      );
      return { accountId, publicKey: input.devicePublicKey, kind: 'passkey_enroll', ref: passkey.credentialId };
    });
    return this.cosign(req, uid, call, input.devicePublicKey, idToken, 'passkey.enroll');
  }

  @Mutation(() => Boolean)
  @RequireFreshSession()
  @RateLimit('passkey_verify', 'passkey_verify_ip')
  @KillSwitch('provisioning')
  async openAccountWithPasskey(@Context('req') req: ObibaRequest, @Args('input') input: FinishPasskeyRegistrationInput): Promise<boolean> {
    const { uid, emailVerified } = identityOf(req);
    if (!emailVerified) throw appError('EMAIL_NOT_VERIFIED');
    validKey(input.devicePublicKey, 'devicePublicKey');
    if (!WRAPPED.test(input.wrappedKey)) throw appError('BAD_INPUT', 'wrappedKey');
    if (!IV.test(input.iv)) throw appError('BAD_INPUT', 'iv');
    const passkey = await this.webauthn.verifyRegistration(uid, parseResponse<RegistrationResponseJSON>(input.responseJson));
    try {
      passkeyFromCose(Buffer.from(passkey.publicKey, 'base64url'));
    } catch {
      throw appError('PASSKEY_REJECTED');
    }
    const name = label(input.label);
    try {
      await withUserTx(this.pool, uid, async (c) => {
        await lockUser(c, uid);
        if (!(await this.opensAccount(c, uid))) throw appError('CONFLICT', 'busy');
        await c.query("insert into identity.devices(uid, public_key, initial, status, kind, label) values ($1, $2, false, 'pending', 'passkey', $3)", [uid, input.devicePublicKey, name]);
        await c.query(
          `insert into identity.passkeys(uid, credential_id, public_key, counter, transports, aaguid, backed_up, device_public_key, wrapped_key, wrap_iv, prf_salt, label)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [uid, passkey.credentialId, passkey.publicKey, passkey.counter, passkey.transports, passkey.aaguid, passkey.backedUp, input.devicePublicKey, input.wrappedKey, input.iv, passkey.prfSalt, name],
        );
        await c.query("insert into infra.outbox(topic, payload) values ('account.provision', $1)", [JSON.stringify({ uid })]);
        await this.audit.record({ actor: uid, action: 'passkey.open_account', outcome: 'ALLOWED', requestId: req.requestId }, c);
      });
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw appError('CONFLICT', 'publicKey');
      throw err;
    }
    return true;
  }

  @Mutation(() => AccountChangeView)
  @RequireFreshSession()
  @RateLimit('passkey_verify', 'passkey_verify_ip')
  @KillSwitch('provisioning')
  async addAccountPasskey(@Context('req') req: ObibaRequest, @Args('input') input: FinishPasskeyRegistrationInput): Promise<AccountChangeView> {
    const { uid, emailVerified } = identityOf(req);
    if (!emailVerified) throw appError('EMAIL_NOT_VERIFIED');
    validKey(input.devicePublicKey, 'devicePublicKey');
    if (!WRAPPED.test(input.wrappedKey)) throw appError('BAD_INPUT', 'wrappedKey');
    if (!IV.test(input.iv)) throw appError('BAD_INPUT', 'iv');
    const passkey = await this.webauthn.verifyRegistration(uid, parseResponse<RegistrationResponseJSON>(input.responseJson));
    let key: string;
    try {
      key = passkeyFromCose(Buffer.from(passkey.publicKey, 'base64url'));
    } catch {
      throw appError('PASSKEY_REJECTED');
    }
    const name = label(input.label);
    const change = { change: { type: 'add_passkey', passkey: key } as AccountChange, nonce: await this.changeNonce(uid) };
    const call = await this.store(
      uid,
      async (c, accountId) => {
        await c.query("insert into identity.devices(uid, public_key, initial, status, kind, label) values ($1, $2, false, 'pending', 'passkey', $3)", [uid, input.devicePublicKey, name]);
        await c.query(
          `insert into identity.passkeys(uid, credential_id, public_key, counter, transports, aaguid, backed_up, device_public_key, wrapped_key, wrap_iv, prf_salt, label)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [uid, passkey.credentialId, passkey.publicKey, passkey.counter, passkey.transports, passkey.aaguid, passkey.backedUp, input.devicePublicKey, input.wrappedKey, input.iv, passkey.prfSalt, name],
        );
        return { accountId, publicKey: input.devicePublicKey, kind: 'passkey_enroll', ref: passkey.credentialId };
      },
      'add_device',
      change,
    );
    return this.changeView(uid, call, change);
  }

  @Mutation(() => AccountChangeView)
  @RequireFreshSession()
  @RateLimit('device_remove', 'device_remove_ip')
  async removeAccountPasskey(@Context('req') req: ObibaRequest, @Args('publicKey') publicKey: string): Promise<AccountChangeView> {
    const { uid } = identityOf(req);
    validKey(publicKey, 'publicKey');
    const row = (
      await withUserTx(this.pool, uid, (c) => c.query<{ public_key: string }>("select public_key from identity.passkeys where uid = $1 and device_public_key = $2 and status = 'active'", [uid, publicKey]))
    ).rows[0];
    if (!row) throw appError('NOT_FOUND', 'publicKey');
    const change = { change: { type: 'remove_passkey', passkey: passkeyFromCose(Buffer.from(row.public_key, 'base64url')) } as AccountChange, nonce: await this.changeNonce(uid) };
    const call = await this.store(
      uid,
      async (c, accountId) => {
        await requireSavingsReleased(c, publicKey);
        const active = await c.query<{ n: string }>("select count(*)::text as n from identity.passkeys where uid = $1 and status = 'active'", [uid]);
        if (Number(active.rows[0]!.n) < 2) throw appError('CONFLICT', 'lastDevice');
        return { accountId, publicKey, kind: 'device_remove', ref: 'passkey' };
      },
      'remove_device',
      change,
    );
    return this.changeView(uid, call, change);
  }

  @Mutation(() => AccountChangeView)
  @RequireFreshSession()
  @RateLimit('profile')
  async changeAccountLimit(@Context('req') req: ObibaRequest, @Args('dailyLimit') dailyLimit: string): Promise<AccountChangeView> {
    const { uid } = identityOf(req);
    if (!/^(0|[1-9]\d{0,17})$/.test(dailyLimit)) throw appError('BAD_INPUT', 'dailyLimit');
    const change = { change: { type: 'limits', daily_limit: dailyLimit, max_op_amount: null } as AccountChange, nonce: await this.changeNonce(uid) };
    return this.changeView(uid, await this.prepareChange(uid, change), change);
  }

  @Mutation(() => AccountChangeView)
  @RequireFreshSession()
  @RateLimit('recovery_kit')
  async setAccountRecoveryKey(@Context('req') req: ObibaRequest, @Args('publicKey') publicKey: string): Promise<AccountChangeView> {
    const { uid } = identityOf(req);
    validKey(publicKey, 'publicKey');
    const change = { change: { type: 'set_recovery_key', public_key: publicKey } as AccountChange, nonce: await this.changeNonce(uid) };
    return this.changeView(uid, await this.prepareChange(uid, change), change);
  }

  @Mutation(() => AccountChangeView)
  @RequireFreshSession()
  @RateLimit('recovery_kit')
  async changeRecoveryDesks(@Context('req') req: ObibaRequest): Promise<AccountChangeView> {
    const { uid } = identityOf(req);
    if (!this.config.RECOVERY_DESKS) throw appError('SERVICE_PAUSED');
    const change = { change: { type: 'set_desks', public_keys: this.config.RECOVERY_DESKS.map((d) => d.publicKey) } as AccountChange, nonce: await this.changeNonce(uid) };
    return this.changeView(uid, await this.prepareChange(uid, change), change);
  }

  @Mutation(() => AccountCall)
  @RequireFreshSession()
  @RateLimit('money', 'money_daily')
  async submitAccountChange(@Context('req') req: ObibaRequest, @Args('callId') callId: string, @Args('approvalJson') approvalJson: string): Promise<AccountCall> {
    const { uid } = identityOf(req);
    if (!/^[0-9a-f]{32}$/.test(callId)) throw appError('BAD_INPUT', 'callId');
    const response = parseResponse<AuthenticationResponseJSON>(approvalJson);
    const idToken = bearer(req);
    const { call, passkey } = await withUserTx(this.pool, uid, async (c) => ({
      call: (await c.query<CallRow>("select call_id, account_id, method, args_b64, status from ops.account_calls where call_id = $1 and method = 'change'", [callId])).rows[0],
      passkey: (await c.query<PasskeyRow>(`select id, public_key from identity.passkeys where uid = $1 and credential_id = $2 and ${USABLE}`, [uid, response.id])).rows[0],
    }));
    if (!call) throw appError('NOT_FOUND', 'callId');
    if (call.status !== 'PREPARED') throw appError('CONFLICT', 'callId');
    const deny = async (reason: string, err = appError('PASSKEY_REJECTED')) => {
      await this.audit.record({ actor: uid, action: 'account.change', target: callId, outcome: 'DENIED', requestId: req.requestId, details: { reason: reason.slice(0, 200) } });
      return err;
    };
    if (!passkey) throw await deny('credential');
    const { change, nonce } = JSON.parse(Buffer.from(call.args_b64, 'base64').toString()) as { change: AccountChange; nonce: string };
    const digest = changeDigest(this.config.NEAR_NETWORK, call.account_id, nonce, change);
    const cose = Buffer.from(passkey.public_key, 'base64url');
    let approval: PasskeyApproval;
    try {
      approval = passkeyApproval(cose, response.response);
    } catch {
      throw await deny('assertion');
    }
    if (!verifyPasskeyApproval(cose, approval, this.webauthn.rpId, digest)) throw await deny('assertion');
    let policy;
    try {
      policy = await this.chain.passkeyPolicy(call.account_id);
    } catch {
      throw appError('SERVICE_PAUSED');
    }
    if (changeNonceOf(policy) !== nonce) throw appError('EXPIRED');
    const lowers = change.type === 'limits' && BigInt(change.daily_limit) <= BigInt(policy.daily_limit) && policy.max_op_amount === null;
    let guardian: string | null = null;
    if (!lowers) {
      let result;
      try {
        result = await this.guardian.approveChange(callId, approval, idToken);
      } catch {
        throw appError('SERVICE_PAUSED');
      }
      if (!result.ok) throw await deny(result.reason, appError('FORBIDDEN'));
      if (!GUARDIAN_SIG.test(result.signature)) throw appError('SERVICE_PAUSED');
      guardian = result.signature;
    }
    const signed: AccountCallV2 = { method: 'change', args: { change, approval, ...(guardian ? { proofs: { guardian } } : {}) } };
    return withUserTx(this.pool, uid, async (c) => {
      const u = await c.query<CallRow>(
        "update ops.account_calls set status = 'SUBMITTED', signed_call = $2, updated_at = now() where call_id = $1 and status = 'PREPARED' returning call_id, account_id, method, args_b64, status",
        [callId, JSON.stringify(signed)],
      );
      if (!u.rows[0]) throw appError('CONFLICT', 'callId');
      await c.query('update identity.passkeys set last_used_at = now() where id = $1', [passkey.id]);
      await c.query("insert into infra.outbox(topic, payload) values ('account.call', $1)", [JSON.stringify({ call_id: callId })]);
      await this.audit.record({ actor: uid, action: 'account.change', target: callId, outcome: 'ALLOWED', requestId: req.requestId, details: { type: change.type } }, c);
      return callView(u.rows[0]);
    });
  }

  private prepareChange(uid: string, change: { change: AccountChange; nonce: string }): Promise<CallRow> {
    return withUserTx(this.pool, uid, async (c) => {
      const accountId = await activeAccount(c, uid);
      await requireVersion(c, accountId, 2);
      const r = await c.query<CallRow>(
        "insert into ops.account_calls(call_id, uid, account_id, method, args_b64, status) values ($1, $2, $3, 'change', $4, 'PREPARED') returning call_id, account_id, method, args_b64, status",
        [newHexId(), uid, accountId, Buffer.from(JSON.stringify(change)).toString('base64')],
      );
      return r.rows[0]!;
    });
  }

  private async changeNonce(uid: string): Promise<string> {
    const accountId = await withUserTx(this.pool, uid, async (c) => {
      const id = await activeAccount(c, uid);
      await requireVersion(c, id, 2);
      return id;
    });
    try {
      return changeNonceOf(await this.chain.passkeyPolicy(accountId));
    } catch {
      throw appError('SERVICE_PAUSED');
    }
  }

  private async changeView(uid: string, call: CallRow, change: { change: AccountChange; nonce: string }): Promise<AccountChangeView> {
    const approvers = await this.activePasskeys(uid);
    return { callId: call.call_id, accountId: call.account_id, changeJson: JSON.stringify(change.change), nonce: change.nonce, approverIds: approvers.map((p) => p.credential_id) };
  }

  private async opensAccount(c: PoolClient, uid: string): Promise<boolean> {
    if (this.config.PASSKEY_ACCOUNTS !== 'on') return false;
    const r = await c.query<{ account_name: string | null; account_status: string | null; contract_version: number | null; passkey: boolean; browser: boolean }>(
      `select u.account_name, a.status as account_status, a.contract_version,
              exists (select 1 from identity.passkeys p where p.uid = u.uid and p.status <> 'revoked') as passkey,
              exists (select 1 from identity.devices d where d.uid = u.uid and d.initial and d.status <> 'revoked') as browser
         from identity.users u left join chain.accounts a on a.uid = u.uid
        where u.uid = $1 and u.pilot_allowed`,
      [uid],
    );
    const s = r.rows[0];
    if (!s || s.passkey || !s.browser || !s.account_name) return false;
    if (accountNameProblem(s.account_name, this.config.ACCOUNT_SUFFIX.slice(1)) !== null) return false;
    return s.account_status === null || (s.account_status === 'provisioning' && s.contract_version === 2);
  }

  @Mutation(() => PasskeySignInOptions)
  @RequireFreshSession()
  @RateLimit('passkey_options', 'passkey_options_ip')
  async beginPasskeySignIn(@Context('req') req: ObibaRequest, @Args('newPublicKey') newPublicKey: string): Promise<PasskeySignInOptions> {
    const { uid } = identityOf(req);
    validKey(newPublicKey, 'newPublicKey');
    const rows = await withUserTx(this.pool, uid, async (c) => {
      await activeAccount(c, uid);
      const taken = await c.query('select 1 from identity.devices where public_key = $1', [newPublicKey]);
      if (taken.rowCount) throw appError('CONFLICT', 'newPublicKey');
      return (await c.query<PasskeyRow>(`select credential_id, public_key, counter, transports, prf_salt from identity.passkeys where uid = $1 and status = 'active'`, [uid])).rows;
    });
    if (rows.length === 0) throw appError('NOT_FOUND', 'passkey');
    const options = await this.webauthn.authenticationOptions(uid, rows.map(stored), newPublicKey);
    return { optionsJson: JSON.stringify(options), salts: rows.map((p) => ({ credentialId: p.credential_id, prfSalt: p.prf_salt })) };
  }

  @Mutation(() => PasskeySignInGrant)
  @RequireFreshSession()
  @RateLimit('passkey_verify', 'passkey_verify_ip')
  @KillSwitch('provisioning')
  async finishPasskeySignIn(
    @Context('req') req: ObibaRequest,
    @Args('responseJson') responseJson: string,
    @Args('label', { type: () => String, nullable: true }) rawLabel: string | null,
  ): Promise<PasskeySignInGrant> {
    const { uid } = identityOf(req);
    const idToken = bearer(req);
    const { passkey, counter, newPublicKey } = await this.verifiedSignIn(req, uid, responseJson);
    const call = await this.store(uid, async (c, accountId) => {
      await c.query('update identity.passkeys set counter = $2, last_used_at = now() where id = $1', [passkey.id, counter]);
      await c.query("insert into identity.devices(uid, public_key, initial, status, kind, label) values ($1, $2, false, 'pending', 'browser', $3)", [uid, newPublicKey, label(rawLabel)]);
      return { accountId, publicKey: newPublicKey, kind: 'passkey_signin', ref: passkey.credential_id };
    });
    const signed = await this.cosign(req, uid, call, newPublicKey, idToken, 'passkey.sign_in');
    return { call: signed, credentialId: passkey.credential_id, devicePublicKey: passkey.device_public_key, wrappedKey: passkey.wrapped_key, iv: passkey.wrap_iv };
  }

  private async verifiedSignIn(req: ObibaRequest, uid: string, responseJson: string): Promise<{ passkey: PasskeyRow; counter: number; newPublicKey: string }> {
    const response = parseResponse<AuthenticationResponseJSON>(responseJson);
    const expected = await this.webauthn.consume('signin', uid);
    const newPublicKey = expected.bound;
    if (!newPublicKey) throw appError('EXPIRED');
    const passkey = (
      await withUserTx(this.pool, uid, (c) =>
        c.query<PasskeyRow>(
          `select id, credential_id, public_key, counter, transports, device_public_key, wrapped_key, wrap_iv from identity.passkeys where uid = $1 and credential_id = $2 and status = 'active'`,
          [uid, response.id],
        ),
      )
    ).rows[0];
    if (!passkey) throw appError('PASSKEY_REJECTED');
    let counter: number;
    try {
      counter = await this.webauthn.verifyAuthentication(expected, response, stored(passkey));
    } catch (err) {
      await this.audit.record({ actor: uid, action: 'passkey.sign_in', target: passkey.id, outcome: 'DENIED', requestId: req.requestId, details: { reason: 'assertion' } });
      throw err;
    }
    return { passkey, counter, newPublicKey };
  }

  @Mutation(() => Boolean)
  @RequireFreshSession()
  @RateLimit('passkey_verify', 'passkey_verify_ip')
  @KillSwitch('provisioning')
  async linkBrowser(
    @Context('req') req: ObibaRequest,
    @Args('responseJson') responseJson: string,
    @Args('label', { type: () => String, nullable: true }) rawLabel: string | null,
  ): Promise<boolean> {
    const { uid } = identityOf(req);
    const { passkey, counter, newPublicKey } = await this.verifiedSignIn(req, uid, responseJson);
    await withUserTx(this.pool, uid, async (c) => {
      await lockUser(c, uid);
      await requireVersion(c, await activeAccount(c, uid), 2);
      if ((await deviceCount(c, uid)) >= MAX_DEVICES) throw appError('CONFLICT', 'devices');
      await c.query('update identity.passkeys set counter = $2, last_used_at = now() where id = $1', [passkey.id, counter]);
      await c.query("insert into identity.devices(uid, public_key, initial, status, kind, label) values ($1, $2, false, 'active', 'browser', $3)", [uid, newPublicKey, label(rawLabel)]);
      await this.audit.record({ actor: uid, action: 'passkey.sign_in', target: passkey.id, outcome: 'ALLOWED', requestId: req.requestId }, c);
    });
    return true;
  }

  @Mutation(() => Boolean)
  @RequireFreshSession()
  @RateLimit('device_remove', 'device_remove_ip')
  async unlinkBrowser(@Context('req') req: ObibaRequest, @Args('publicKey') publicKey: string): Promise<boolean> {
    const { uid } = identityOf(req);
    validKey(publicKey, 'publicKey');
    await withUserTx(this.pool, uid, async (c) => {
      await lockUser(c, uid);
      await requireVersion(c, await activeAccount(c, uid), 2);
      const r = await c.query("update identity.devices set status = 'revoked' where uid = $1 and public_key = $2 and kind = 'browser' and status = 'active'", [uid, publicKey]);
      if (!r.rowCount) throw appError('NOT_FOUND', 'publicKey');
      await this.audit.record({ actor: uid, action: 'device.remove', outcome: 'ALLOWED', requestId: req.requestId }, c);
    });
    return true;
  }

  @Mutation(() => PasskeySignInOptions)
  @RequireFreshSession()
  @RateLimit('passkey_approval', 'passkey_options_ip')
  async beginPasskeyApproval(
    @Context('req') req: ObibaRequest,
    @Args('purpose') purpose: string,
    @Args('publicKey', { type: () => String, nullable: true }) publicKey: string | null,
  ): Promise<PasskeySignInOptions> {
    const { uid } = identityOf(req);
    if (!PURPOSES.has(purpose)) throw appError('BAD_INPUT', 'purpose');
    if (purpose === 'remove') validKey(publicKey ?? '', 'publicKey');
    const rows = await this.activePasskeys(uid);
    if (rows.length === 0) throw appError('NOT_FOUND', 'passkey');
    const options = await this.webauthn.authenticationOptions(uid, rows.map(stored), approvalBinding(purpose, purpose === 'remove' ? publicKey : null), 'approve');
    return { optionsJson: JSON.stringify(options), salts: [] };
  }

  @Mutation(() => PasskeySignInOptions)
  @RateLimit('passkey_approval', 'passkey_options_ip')
  async beginPrivateKeyUnlock(@Context('req') req: ObibaRequest): Promise<PasskeySignInOptions> {
    const { uid } = identityOf(req);
    const rows = (
      await withUserTx(this.pool, uid, (c) =>
        c.query<PasskeyRow>(`select credential_id, public_key, counter, transports, prf_salt from identity.passkeys where uid = $1 and status = 'active'`, [uid]),
      )
    ).rows;
    if (rows.length === 0) throw appError('NOT_FOUND', 'passkey');
    const options = await this.webauthn.authenticationOptions(uid, rows.map(stored), 'private_key_unlock', 'approve');
    return { optionsJson: JSON.stringify(options), salts: rows.map((p) => ({ credentialId: p.credential_id, prfSalt: p.prf_salt })) };
  }

  @Mutation(() => AccountCall)
  @RequireFreshSession()
  @RateLimit('device_remove', 'device_remove_ip')
  async prepareRemoveDevice(
    @Context('req') req: ObibaRequest,
    @Args('publicKey') publicKey: string,
    @Args('approvalJson', { type: () => String, nullable: true }) approvalJson: string | null,
  ): Promise<AccountCall> {
    const { uid } = identityOf(req);
    validKey(publicKey, 'publicKey');
    const idToken = bearer(req);
    await withUserTx(this.pool, uid, (c) => requireSavingsReleased(c, publicKey));
    await this.requireApproval(req, uid, 'remove', publicKey, approvalJson);
    const call = await this.store(
      uid,
      async (c, accountId) => {
        const d = await c.query<{ kind: string }>("select kind from identity.devices where uid = $1 and public_key = $2 and status = 'active'", [uid, publicKey]);
        if (!d.rows[0]) throw appError('NOT_FOUND', 'publicKey');
        await requireSavingsReleased(c, publicKey);
        const active = await c.query<{ n: string }>("select count(*)::text as n from identity.devices where uid = $1 and status = 'active'", [uid]);
        if (Number(active.rows[0]!.n) < 2) throw appError('CONFLICT', 'lastDevice');
        return { accountId, publicKey, kind: 'device_remove', ref: d.rows[0].kind };
      },
      'remove_device',
    );
    return this.cosign(req, uid, call, null, idToken, 'device.remove');
  }

  private async activePasskeys(uid: string): Promise<PasskeyRow[]> {
    const r = await withUserTx(this.pool, uid, (c) =>
      c.query<PasskeyRow>(`select id, credential_id, public_key, counter, transports from identity.passkeys where uid = $1 and ${USABLE}`, [uid]),
    );
    return r.rows;
  }

  private async firstPasskey(uid: string): Promise<boolean> {
    const r = await withUserTx(this.pool, uid, (c) =>
      c.query(
        `select 1 from chain.accounts a
          where a.uid = $1 and a.status = 'active'
            and not exists (select 1 from identity.passkeys p where p.uid = $1 and p.activated_at is not null)
            and not exists (select 1 from ops.recoveries r where r.uid = $1 and r.status = 'COMPLETED')`,
        [uid],
      ),
    );
    return (r.rowCount ?? 0) > 0;
  }

  private async requireApproval(req: ObibaRequest, uid: string, purpose: string, publicKey: string | null, approvalJson: string | null): Promise<boolean> {
    return this.approvals.verify(req, uid, approvalBinding(purpose, publicKey), approvalJson, `passkey.approve_${purpose}`);
  }

  private async store(
    uid: string,
    rows: (c: PoolClient, accountId: string) => Promise<{ accountId: string; publicKey: string; kind: string; ref: string }>,
    method: 'add_device' | 'remove_device' = 'add_device',
    change?: { change: AccountChange; nonce: string },
  ): Promise<CallRow> {
    try {
      return await withUserTx(this.pool, uid, async (c) => {
        await lockUser(c, uid);
        const accountId = await activeAccount(c, uid);
        await requireVersion(c, accountId, change ? 2 : 1);
        if (await changeInFlight(c, uid)) throw appError('CONFLICT', 'busy');
        await expireStale(c, uid, 'superseded');
        if (method === 'add_device' && (await deviceCount(c, uid)) >= MAX_DEVICES) throw appError('CONFLICT', 'devices');
        const g = await rows(c, accountId);
        const args = Buffer.from(JSON.stringify(change ? { ...change, public_key: g.publicKey } : { public_key: g.publicKey, guardian_sig: null, guardian_nonce: null })).toString('base64');
        const call = await c.query<CallRow>(
          "insert into ops.account_calls(call_id, uid, account_id, method, args_b64, status) values ($1, $2, $3, $4, $5, 'PREPARED') returning call_id, account_id, method, args_b64, status",
          [newHexId(), uid, g.accountId, change ? 'change' : method, args],
        );
        await c.query(`insert into ops.device_grants(call_id, uid, public_key, kind, ref, expires_at) values ($1, $2, $3, $4, $5, now() + interval '${GRANT_MINUTES} minutes')`, [
          call.rows[0]!.call_id,
          uid,
          g.publicKey,
          g.kind,
          g.ref,
        ]);
        return call.rows[0]!;
      });
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw appError('CONFLICT', 'publicKey');
      throw err;
    }
  }

  private async cosign(req: ObibaRequest, uid: string, call: CallRow, added: string | null, idToken: string, action: string): Promise<AccountCall> {
    const publicKey = (JSON.parse(Buffer.from(call.args_b64, 'base64').toString()) as { public_key: string }).public_key;
    let result;
    try {
      result = await this.guardian.deviceChange(call.call_id, idToken);
    } catch {
      result = { ok: false as const, reason: 'guardian_unavailable' };
    }
    const valid = result.ok && GUARDIAN_SIG.test(result.signature) && NONCE.test(result.guardianNonce);
    if (!result.ok || !valid) {
      const reason = result.ok ? 'guardian_response' : result.reason.slice(0, 200);
      await withUserTx(this.pool, uid, async (c) => {
        if (added) await abandon(c, uid, call.call_id, added, reason);
        else await c.query("update ops.account_calls set status = 'FAILED', reason = $2, updated_at = now() where call_id = $1 and status = 'PREPARED'", [call.call_id, reason]);
        await this.audit.record({ actor: uid, action, target: call.call_id, outcome: 'DENIED', requestId: req.requestId, details: { reason } }, c);
      });
      throw result.ok || reason === 'guardian_unavailable' ? appError('SERVICE_PAUSED') : appError('FORBIDDEN');
    }
    return withUserTx(this.pool, uid, async (c) => {
      const args = Buffer.from(JSON.stringify({ public_key: publicKey, guardian_sig: result.signature, guardian_nonce: result.guardianNonce })).toString('base64');
      const u = await c.query<CallRow>(
        "update ops.account_calls set args_b64 = $2, updated_at = now() where call_id = $1 and status = 'PREPARED' returning call_id, account_id, method, args_b64, status",
        [call.call_id, args],
      );
      if (!u.rows[0]) throw appError('CONFLICT', 'callId');
      await this.audit.record({ actor: uid, action, target: call.call_id, outcome: 'ALLOWED', requestId: req.requestId }, c);
      return callView(u.rows[0]);
    });
  }
}
