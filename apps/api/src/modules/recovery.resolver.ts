import { Inject } from '@nestjs/common';
import { Args, Context, Field, ID, Mutation, ObjectType, Query, Resolver } from '@nestjs/graphql';
import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import type { Pool, PoolClient } from 'pg';
import { withUserTx } from '@obiba/db';
import { ed25519KeyBytes, passkeyApproval, passkeyFromCose, cancelRecoveryDigest, recoveryDigest, recoveryExpiryNs, RECOVERY_APPROVAL_LIFE_MS, verifyPasskeyApproval, type PasskeyApproval, recoveryKitChallenge, recoveryMethodFor, recoveryKitRegistrationMessage, verifyEd25519 } from '@obiba/domain';
import { APP_CONFIG, type AppConfig } from '../config';
import { notifyUser } from '../infra/notify';
import { checkSignedDelegate, type AccountCallV2, type AccountPolicyV2 } from '@obiba/near';
import { appError } from '../errors';
import { AuditService } from '../infra/audit';
import { GuardianClient, type RecoveryResponse } from '../infra/guardian-client';
import { NearChain } from '../infra/near-chain';
import { PG_POOL } from '../infra/tokens';
import { USABLE_PASSKEY, parseCeremonyResponse } from '../security/approvals';
import { RateLimit, RequireFreshSession } from '../security/decorators';
import { RecoveryPasskeys, recoverableAccount } from '../security/recovery-passkey';
import { WebAuthnService } from '../security/webauthn';
import { FinishPasskeyRegistrationInput } from './passkeys.resolver';
import { identityOf, type ObibaRequest } from '../security/request';

const CANCEL_ARGS = Buffer.from('{}');
const CANCEL_MAX_GAS = 150_000_000_000_000n;
const MAX_BLOCK_WINDOW = 600n;
const ACTIVE = ['REQUESTED', 'SIGNED', 'SUBMITTED', 'PENDING_TIMELOCK', 'CANCEL_REQUESTED'];

@ObjectType()
export class RecoveryView {
  @Field(() => ID) recoveryId!: string;
  @Field() status!: string;
  @Field() newPublicKey!: string;
  @Field(() => String, { nullable: true }) executableAt!: string | null;
  @Field(() => String, { nullable: true }) reason!: string | null;
  @Field() createdAt!: string;
}

@ObjectType()
export class RecoveryKitStatus {
  @Field() active!: boolean;
  @Field(() => String, { nullable: true }) publicKey!: string | null;
  @Field(() => String, { nullable: true }) createdAt!: string | null;
}

@ObjectType()
export class RecoveryChallenge {
  @Field() accountId!: string;
  @Field() messageBase64!: string;
}

@ObjectType()
export class RecoveryPasskeyOptions {
  @Field() optionsJson!: string;
  @Field() prfSalt!: string;
  @Field() accountId!: string;
  @Field() nonce!: string;
  @Field() expiresAtNs!: string;
  @Field() recoveryWords!: boolean;
}

@ObjectType()
export class RecoveryCancelRequest {
  @Field() accountId!: string;
  @Field() nonce!: string;
  @Field() newPasskey!: string;
  @Field(() => [String]) approverIds!: string[];
  @Field() needsRecoveryWords!: boolean;
}

const REPEAT_WAIT_MS = 3 * 86_400_000;
const SIG = /^[A-Za-z0-9+/]{86}==$/;

@ObjectType()
export class CancelRecoveryCall {
  @Field() accountId!: string;
  @Field() methodName!: string;
  @Field() argsBase64!: string;
}

interface RecoveryRow {
  id: string;
  status: string;
  new_public_key: string;
  executable_at: Date | null;
  reason: string | null;
  created_at: Date;
}

const COLUMNS = 'id, status, new_public_key, executable_at, reason, created_at';

function toView(r: RecoveryRow): RecoveryView {
  return {
    recoveryId: r.id,
    status: r.status,
    newPublicKey: r.new_public_key,
    executableAt: r.executable_at ? new Date(r.executable_at).toISOString() : null,
    reason: r.reason,
    createdAt: new Date(r.created_at).toISOString(),
  };
}

@Resolver()
export class RecoveryResolver {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly guardian: GuardianClient,
    private readonly chain: NearChain,
    private readonly audit: AuditService,
    private readonly passkeys: RecoveryPasskeys,
    private readonly webauthn: WebAuthnService,
  ) {}

  @Query(() => RecoveryView, { nullable: true })
  async recovery(@Context('req') req: ObibaRequest): Promise<RecoveryView | null> {
    const { uid } = identityOf(req);
    const r = await withUserTx(this.pool, uid, (c) => c.query<RecoveryRow>(`select ${COLUMNS} from ops.recoveries order by created_at desc limit 1`));
    return r.rows[0] ? toView(r.rows[0]) : null;
  }

  @Query(() => RecoveryKitStatus)
  async recoveryKit(@Context('req') req: ObibaRequest): Promise<RecoveryKitStatus> {
    const { uid } = identityOf(req);
    const r = await withUserTx(this.pool, uid, (c) =>
      c.query<{ public_key: string; created_at: Date }>("select public_key, created_at from identity.recovery_kits where uid = $1 and status = 'active'", [uid]),
    );
    const k = r.rows[0];
    return { active: !!k, publicKey: k?.public_key ?? null, createdAt: k ? new Date(k.created_at).toISOString() : null };
  }

  @Mutation(() => RecoveryKitStatus)
  @RequireFreshSession()
  @RateLimit('recovery_kit')
  async registerRecoveryKit(
    @Context('req') req: ObibaRequest,
    @Args('kitPublicKey') kitPublicKey: string,
    @Args('devicePublicKey') devicePublicKey: string,
    @Args('deviceSignature') deviceSignature: string,
  ): Promise<RecoveryKitStatus> {
    const { uid } = identityOf(req);
    for (const [field, key] of [['kitPublicKey', kitPublicKey], ['devicePublicKey', devicePublicKey]] as const) {
      try {
        ed25519KeyBytes(key);
      } catch {
        throw appError('BAD_INPUT', field);
      }
    }
    if (kitPublicKey === devicePublicKey) throw appError('BAD_INPUT', 'kitPublicKey');
    if (!SIG.test(deviceSignature)) throw appError('BAD_INPUT', 'deviceSignature');
    const accountId = await withUserTx(this.pool, uid, async (c) => {
      const d = await c.query("select 1 from identity.devices where uid = $1 and public_key = $2 and status = 'active'", [uid, devicePublicKey]);
      if (!d.rowCount) throw appError('FORBIDDEN', 'devicePublicKey');
      const a = await c.query<{ account_id: string }>("select account_id from chain.accounts where uid = $1 and status in ('active', 'frozen')", [uid]);
      if (!a.rows[0]) throw appError('FORBIDDEN');
      if ((await recoverableAccount(c, uid)).version !== 1) throw appError('SIGNED_OP_MISMATCH');
      return a.rows[0].account_id;
    });
    if (!verifyEd25519(devicePublicKey, recoveryKitRegistrationMessage(this.config.NEAR_NETWORK, accountId, kitPublicKey), Buffer.from(deviceSignature, 'base64'))) {
      await this.audit.record({ actor: uid, action: 'recovery_kit.register', outcome: 'DENIED', requestId: req.requestId, details: { reason: 'device_signature' } });
      throw appError('SIGNED_OP_MISMATCH');
    }
    let onChain: bigint | null;
    try {
      onChain = await this.chain.accessKeyNonce(accountId, devicePublicKey);
    } catch {
      throw appError('SERVICE_PAUSED');
    }
    if (onChain === null) throw appError('FORBIDDEN', 'devicePublicKey');
    try {
      return await withUserTx(this.pool, uid, async (c) => {
        const replaced = await c.query("update identity.recovery_kits set status = 'replaced', replaced_at = now() where uid = $1 and status = 'active' returning id", [uid]);
        const r = await c.query<{ public_key: string; created_at: Date }>(
          "insert into identity.recovery_kits(uid, public_key, registered_by_device, device_signature, status) values ($1, $2, $3, $4, 'active') returning public_key, created_at",
          [uid, kitPublicKey, devicePublicKey, deviceSignature],
        );
        const kind = replaced.rowCount ? 'RECOVERY_KIT_REPLACED' : 'RECOVERY_KIT_CREATED';
        await notifyUser(c, uid, kind, r.rows[0]!.public_key.slice(-16), true);
        await this.audit.record({ actor: uid, action: 'recovery_kit.register', target: kitPublicKey, outcome: 'ALLOWED', requestId: req.requestId, details: { replaced: !!replaced.rowCount } }, c);
        return { active: true, publicKey: r.rows[0]!.public_key, createdAt: new Date(r.rows[0]!.created_at).toISOString() };
      });
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw appError('CONFLICT', 'kitPublicKey');
      throw err;
    }
  }

  @Query(() => RecoveryChallenge)
  @RateLimit('lookup')
  async recoveryChallenge(@Context('req') req: ObibaRequest, @Args('newPublicKey') newPublicKey: string): Promise<RecoveryChallenge> {
    const { uid } = identityOf(req);
    try {
      ed25519KeyBytes(newPublicKey);
    } catch {
      throw appError('BAD_INPUT', 'newPublicKey');
    }
    const a = await withUserTx(this.pool, uid, (c) => c.query<{ account_id: string }>("select account_id from chain.accounts where uid = $1 and status in ('active', 'frozen')", [uid]));
    const accountId = a.rows[0]?.account_id;
    if (!accountId) throw appError('FORBIDDEN');
    let nonce: string | undefined;
    try {
      nonce = (await this.chain.policy(accountId)).guardian_nonce;
    } catch {
      throw appError('SERVICE_PAUSED');
    }
    if (!nonce || !/^\d{1,20}$/.test(String(nonce))) throw appError('SERVICE_PAUSED');
    return { accountId, messageBase64: Buffer.from(recoveryKitChallenge(this.config.NEAR_NETWORK, accountId, newPublicKey, String(nonce))).toString('base64') };
  }

  @Mutation(() => RecoveryView)
  @RequireFreshSession()
  @RateLimit('recovery_start')
  async startRecovery(
    @Context('req') req: ObibaRequest,
    @Args('newPublicKey') newPublicKey: string,
    @Args('kitSignature', { type: () => String, nullable: true }) kitSignature: string | null,
  ): Promise<RecoveryView> {
    const identity = identityOf(req);
    const uid = identity.uid;
    try {
      ed25519KeyBytes(newPublicKey);
    } catch {
      throw appError('BAD_INPUT', 'newPublicKey');
    }
    if (kitSignature != null && !SIG.test(kitSignature)) throw appError('BAD_INPUT', 'kitSignature');
    const smsAge = req.smsGrantedAt == null ? -1 : Math.floor(Date.now() / 1000) - req.smsGrantedAt;
    const smsFresh = smsAge >= 0 && smsAge <= this.config.STEP_UP_MAX_AGE_SECONDS;
    const method = kitSignature != null ? 'KIT' : recoveryMethodFor(identity.secondFactor) ?? (smsFresh ? 'SMS' : null);
    if (!method) throw appError('STEP_UP_REQUIRED');
    const idToken = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (!idToken) throw appError('UNAUTHENTICATED');
    const created = await withUserTx(this.pool, uid, async (c) => {
      const a = await c.query<{ account_id: string; status: string }>('select account_id, status from chain.accounts where uid = $1', [uid]);
      const account = a.rows[0];
      if (!account || !['active', 'frozen'].includes(account.status)) throw appError('FORBIDDEN');
      if ((await recoverableAccount(c, uid)).version !== 1) throw appError('SIGNED_OP_MISMATCH');
      const busy = await c.query('select 1 from ops.recoveries where status = any($1) for update', [ACTIVE]);
      if (busy.rowCount) throw appError('CONFLICT');
      try {
        await c.query("insert into identity.devices(uid, public_key, initial, status) values ($1, $2, false, 'pending')", [uid, newPublicKey]);
      } catch (err) {
        if ((err as { code?: string }).code === '23505') throw appError('CONFLICT', 'newPublicKey');
        throw err;
      }
      const r = await c.query<RecoveryRow>(
        `insert into ops.recoveries(uid, account_id, new_public_key, status, method, kit_signature) values ($1, $2, $3, 'REQUESTED', $4, $5) returning ${COLUMNS}`,
        [uid, account.account_id, newPublicKey, method, kitSignature ?? null],
      );
      await this.audit.record({ actor: uid, action: 'recovery.request', target: r.rows[0]!.id, outcome: 'ALLOWED', requestId: req.requestId }, c);
      return r.rows[0]!;
    });
    return this.askGuardian(req, uid, created, newPublicKey, idToken, kitSignature ?? null);
  }

  private async askGuardian(req: ObibaRequest, uid: string, created: RecoveryRow, newPublicKey: string, idToken: string, kitSignature: string | null): Promise<RecoveryView> {
    let result: RecoveryResponse;
    try {
      result = await this.guardian.recovery(created.id, idToken, kitSignature);
    } catch {
      result = { ok: false, reason: 'guardian_unavailable' };
    }
    return withUserTx(this.pool, uid, async (c) => {
      if (!result.ok) {
        const r = await c.query<RecoveryRow>(
          `update ops.recoveries set status = 'FAILED', reason = $2, updated_at = now() where id = $1 and status = 'REQUESTED' returning ${COLUMNS}`,
          [created.id, result.reason.slice(0, 200)],
        );
        await this.passkeys.discard(c, uid, newPublicKey);
        await notifyUser(c, uid, 'RECOVERY_FAILED', created.id, true);
        await this.audit.record({ actor: uid, action: 'recovery.cosign', target: created.id, outcome: 'DENIED', requestId: req.requestId, details: { reason: result.reason.slice(0, 200) } }, c);
        return toView(r.rows[0] ?? created);
      }
      if (!/^\d{1,20}$/.test(result.guardianNonce) || !/^[A-Za-z0-9+/]{86}==$/.test(result.signature)) throw appError('SERVICE_PAUSED');
      const r = await c.query<RecoveryRow>(
        `update ops.recoveries set status = 'SIGNED', guardian_sig = $2, guardian_nonce = $3, updated_at = now() where id = $1 and status = 'REQUESTED' returning ${COLUMNS}`,
        [created.id, result.signature, result.guardianNonce],
      );
      if (!r.rows[0]) throw appError('CONFLICT');
      await c.query("insert into infra.outbox(topic, payload) values ('recovery.submit', $1)", [JSON.stringify({ recovery_id: created.id })]);
      await notifyUser(c, uid, 'RECOVERY_REQUESTED', created.id, true);
      await this.audit.record({ actor: uid, action: 'recovery.cosign', target: created.id, outcome: 'ALLOWED', requestId: req.requestId }, c);
      return toView(r.rows[0]);
    });
  }

  @Query(() => CancelRecoveryCall)
  async cancelRecoveryCall(@Context('req') req: ObibaRequest): Promise<CancelRecoveryCall> {
    const { uid } = identityOf(req);
    const a = await withUserTx(this.pool, uid, (c) => c.query<{ account_id: string }>('select account_id from chain.accounts where uid = $1', [uid]));
    if (!a.rows[0]) throw appError('FORBIDDEN');
    return { accountId: a.rows[0].account_id, methodName: 'cancel_recovery', argsBase64: CANCEL_ARGS.toString('base64') };
  }

  @Mutation(() => RecoveryView)
  @RateLimit('money')
  async cancelRecovery(@Context('req') req: ObibaRequest, @Args('signedDelegate') signedDelegate: string): Promise<RecoveryView> {
    const { uid } = identityOf(req);
    if (typeof signedDelegate !== 'string' || signedDelegate.length > 12_000) throw appError('BAD_INPUT', 'signedDelegate');
    let height: bigint;
    try {
      height = await this.chain.finalBlockHeight();
    } catch {
      throw appError('SERVICE_PAUSED');
    }
    return withUserTx(this.pool, uid, async (c) => {
      const r = await c.query<RecoveryRow & { account_id: string }>(
        `select ${COLUMNS}, account_id from ops.recoveries where status in ('SUBMITTED', 'PENDING_TIMELOCK') for update`,
      );
      const rec = r.rows[0];
      if (!rec) throw appError('NOT_FOUND');
      const devices = await c.query<{ public_key: string }>("select public_key from identity.devices where uid = $1 and status = 'active'", [uid]);
      const check = checkSignedDelegate(signedDelegate, {
        account: rec.account_id,
        methodName: 'cancel_recovery',
        args: CANCEL_ARGS,
        devicePublicKeys: devices.rows.map((d) => d.public_key),
        maxGas: CANCEL_MAX_GAS,
        currentBlockHeight: height,
        maxBlockHeightWindow: MAX_BLOCK_WINDOW,
      });
      if (!check.ok) {
        await this.audit.record({ actor: uid, action: 'recovery.cancel', target: rec.id, outcome: 'DENIED', requestId: req.requestId, details: { reason: check.reason } }, c);
        throw appError('SIGNED_OP_MISMATCH');
      }
      const u = await c.query<RecoveryRow>(
        `update ops.recoveries set status = 'CANCEL_REQUESTED', cancel_delegate = $2, updated_at = now() where id = $1 returning ${COLUMNS}`,
        [rec.id, signedDelegate],
      );
      await c.query("insert into infra.outbox(topic, payload) values ('recovery.cancel', $1)", [JSON.stringify({ recovery_id: rec.id })]);
      await this.audit.record({ actor: uid, action: 'recovery.cancel', target: rec.id, outcome: 'ALLOWED', requestId: req.requestId }, c);
      return toView(u.rows[0]!);
    });
  }

  private async policyOf(accountId: string): Promise<AccountPolicyV2> {
    try {
      return await this.chain.passkeyPolicy(accountId);
    } catch {
      throw appError('SERVICE_PAUSED');
    }
  }

  @Mutation(() => RecoveryPasskeyOptions)
  @RequireFreshSession()
  @RateLimit('passkey_options', 'passkey_options_ip')
  async beginRecoveryPasskey(@Context('req') req: ObibaRequest): Promise<RecoveryPasskeyOptions> {
    const { uid, emailVerified } = identityOf(req);
    if (!emailVerified) throw appError('EMAIL_NOT_VERIFIED');
    const { accountId, version } = await withUserTx(this.pool, uid, (c) => recoverableAccount(c, uid));
    if (version !== 2) throw appError('SIGNED_OP_MISMATCH');
    const policy = await this.policyOf(accountId);
    if (policy.recovery_at_ns !== null) throw appError('CONFLICT');
    const options = await withUserTx(this.pool, uid, (c) => this.passkeys.options(c, uid));
    return { ...options, accountId, nonce: policy.nonce, expiresAtNs: recoveryExpiryNs(Date.now()), recoveryWords: policy.recovery_key !== null };
  }

  @Mutation(() => RecoveryView)
  @RequireFreshSession()
  @RateLimit('recovery_start')
  async startAccountRecovery(
    @Context('req') req: ObibaRequest,
    @Args('input') input: FinishPasskeyRegistrationInput,
    @Args('nonce') nonce: string,
    @Args('kitSignature') kitSignature: string,
    @Args('expiresAtNs') expiresAtNs: string,
  ): Promise<RecoveryView> {
    const { uid, emailVerified } = identityOf(req);
    if (!emailVerified) throw appError('EMAIL_NOT_VERIFIED');
    if (!SIG.test(kitSignature)) throw appError('BAD_INPUT', 'kitSignature');
    if (!/^\d{1,20}$/.test(expiresAtNs)) throw appError('BAD_INPUT', 'expiresAtNs');
    const left = Number(BigInt(expiresAtNs) / 1_000_000n) - Date.now();
    if (left <= 0 || left > RECOVERY_APPROVAL_LIFE_MS) throw appError('EXPIRED');
    if (!/^\d{1,20}$/.test(nonce)) throw appError('BAD_INPUT', 'nonce');
    const idToken = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (!idToken) throw appError('UNAUTHENTICATED');
    const { accountId, version } = await withUserTx(this.pool, uid, (c) => recoverableAccount(c, uid));
    if (version !== 2) throw appError('SIGNED_OP_MISMATCH');
    const passkey = await this.passkeys.verify(uid, input);
    const policy = await this.policyOf(accountId);
    if (policy.recovery_at_ns !== null) throw appError('CONFLICT');
    if (policy.nonce !== nonce) throw appError('EXPIRED');
    const digest = recoveryDigest(this.config.NEAR_NETWORK, accountId, nonce, passkey.key, expiresAtNs);
    if (policy.recovery_key === null || !verifyEd25519(policy.recovery_key, digest, Buffer.from(kitSignature, 'base64'))) {
      await this.audit.record({ actor: uid, action: 'recovery.request', outcome: 'DENIED', requestId: req.requestId, details: { reason: 'recovery_words' } });
      throw appError('BAD_INPUT', 'kitSignature');
    }
    const created = await withUserTx(this.pool, uid, async (c) => {
      const busy = await c.query('select 1 from ops.recoveries where status = any($1) for update', [ACTIVE]);
      if (busy.rowCount) throw appError('CONFLICT');
      await this.passkeys.save(c, uid, passkey, true);
      const r = await c.query<RecoveryRow>(
        `insert into ops.recoveries(uid, account_id, new_public_key, status, method, kit_signature, approval_expires_ns) values ($1, $2, $3, 'REQUESTED', 'KIT', $4, $5) returning ${COLUMNS}`,
        [uid, accountId, input.devicePublicKey, kitSignature, expiresAtNs],
      );
      await this.audit.record({ actor: uid, action: 'recovery.request', target: r.rows[0]!.id, outcome: 'ALLOWED', requestId: req.requestId }, c);
      return r.rows[0]!;
    }).catch((err: unknown) => {
      if ((err as { code?: string }).code === '23505') throw appError('CONFLICT');
      throw err;
    });
    return this.askGuardian(req, uid, created, input.devicePublicKey, idToken, kitSignature);
  }

  private async waiting(c: PoolClient, uid: string): Promise<{ id: string; accountId: string; newPasskey: string; repeat: boolean }> {
    const r = await c.query<{ id: string; account_id: string; public_key: string; executable_at: Date; created_at: Date }>(
      `select r.id, r.account_id, p.public_key, r.executable_at, r.created_at
         from ops.recoveries r join chain.accounts a on a.account_id = r.account_id and a.contract_version = 2
         join identity.passkeys p on p.uid = r.uid and p.device_public_key = r.new_public_key
        where r.uid = $1 and r.status = 'PENDING_TIMELOCK'`,
      [uid],
    );
    const row = r.rows[0];
    if (!row) throw appError('NOT_FOUND');
    return {
      id: row.id,
      accountId: row.account_id,
      newPasskey: passkeyFromCose(Buffer.from(row.public_key, 'base64url')),
      repeat: new Date(row.executable_at).getTime() - new Date(row.created_at).getTime() > REPEAT_WAIT_MS,
    };
  }

  @Mutation(() => RecoveryCancelRequest)
  @RateLimit('passkey_options', 'passkey_options_ip')
  async beginCancelRecovery(@Context('req') req: ObibaRequest): Promise<RecoveryCancelRequest> {
    const { uid } = identityOf(req);
    const { rec, approverIds } = await withUserTx(this.pool, uid, async (c) => ({
      rec: await this.waiting(c, uid),
      approverIds: (await c.query<{ credential_id: string }>(`select credential_id from identity.passkeys where uid = $1 and ${USABLE_PASSKEY}`, [uid])).rows.map((p) => p.credential_id),
    }));
    return { accountId: rec.accountId, nonce: (await this.policyOf(rec.accountId)).nonce, newPasskey: rec.newPasskey, approverIds, needsRecoveryWords: rec.repeat };
  }

  @Mutation(() => RecoveryView)
  @RateLimit('recovery_cancel')
  async cancelAccountRecovery(
    @Context('req') req: ObibaRequest,
    @Args('approvalJson') approvalJson: string,
    @Args('kitSignature', { type: () => String, nullable: true }) kitSignature: string | null,
  ): Promise<RecoveryView> {
    const { uid } = identityOf(req);
    if (kitSignature != null && !SIG.test(kitSignature)) throw appError('BAD_INPUT', 'kitSignature');
    const response = parseCeremonyResponse<AuthenticationResponseJSON>(approvalJson);
    const { rec, passkey } = await withUserTx(this.pool, uid, async (c) => ({
      rec: await this.waiting(c, uid),
      passkey: (await c.query<{ public_key: string }>(`select public_key from identity.passkeys where uid = $1 and credential_id = $2 and ${USABLE_PASSKEY}`, [uid, response.id])).rows[0],
    }));
    const policy = await this.policyOf(rec.accountId);
    if (policy.recovery_at_ns === null) throw appError('CONFLICT');
    const digest = cancelRecoveryDigest(this.config.NEAR_NETWORK, rec.accountId, policy.nonce, rec.newPasskey);
    const cose = Buffer.from(passkey?.public_key ?? '', 'base64url');
    let approval: PasskeyApproval | null;
    try {
      approval = passkeyApproval(cose, response.response);
    } catch {
      approval = null;
    }
    if (!approval || !verifyPasskeyApproval(cose, approval, this.webauthn.rpId, digest)) {
      await this.audit.record({ actor: uid, action: 'recovery.cancel', target: rec.id, outcome: 'DENIED', requestId: req.requestId, details: { reason: 'assertion' } });
      throw appError('PASSKEY_REJECTED');
    }
    if (rec.repeat && kitSignature == null) throw appError('BAD_INPUT', 'kitSignature');
    if (kitSignature != null && (policy.recovery_key === null || !verifyEd25519(policy.recovery_key, digest, Buffer.from(kitSignature, 'base64')))) throw appError('BAD_INPUT', 'kitSignature');
    const call: AccountCallV2 = { method: 'cancel_recovery', args: { approval, ...(kitSignature != null ? { proofs: { recovery_key: kitSignature } } : {}) } };
    return withUserTx(this.pool, uid, async (c) => {
      const u = await c.query<RecoveryRow>(
        `update ops.recoveries set status = 'CANCEL_REQUESTED', cancel_call = $2, updated_at = now() where id = $1 and status = 'PENDING_TIMELOCK' returning ${COLUMNS}`,
        [rec.id, JSON.stringify(call)],
      );
      if (!u.rows[0]) throw appError('CONFLICT');
      await c.query("insert into infra.outbox(topic, payload) values ('recovery.cancel', $1)", [JSON.stringify({ recovery_id: rec.id })]);
      await this.audit.record({ actor: uid, action: 'recovery.cancel', target: rec.id, outcome: 'ALLOWED', requestId: req.requestId }, c);
      return toView(u.rows[0]);
    });
  }
}
