import type { Pool } from 'pg';
import { withTx } from '@obiba/db';
import { councilDigest, heldByCouncil, readCouncilAccount, type CouncilAction, type RpcStarknetClient, type StarkSignature } from '@obiba/starknet-service';
import type { RecoveryKeys } from './recovery-keys';
import { DESKS, deskSetHash, GUARDIAN_ROLE, isSealedBox, openBox, passkeyPoint, releaseDigest, sealBox, shareCommitment, statementHash, validRelease, validStatement, verifyApprovalByKey, type SealedBox, type VaultRelease, type VaultStatement, SUPPORT_COSIGN_LOCK_DAYS, SUPPORT_CREDENTIAL_QUIET_DAYS, changeDigest, passkeyFromCose, paymentDigest, cancelRecoveryDigest, recoveryDigest, RECOVERY_APPROVAL_LIFE_MS, type AccountChange, verifyPasskeyApproval, type OpV2, type PasskeyApproval, type SignedInvoiceV2, deviceOpPreimage, guardianPreimage, isSecondFactor, supportChecksPassed, recoveryKitChallenge, recoveryKitRegistrationMessage, sha256, usdUnits, verifyEd25519, type Op, type TokenSpec } from '@obiba/domain';
import { changeNonceOf, type AccountPolicyV2, type NearRpc, type Signer } from '@obiba/near';

export interface GuardianIdentity {
  uid: string;
  emailVerified: boolean;
  authTime: number;
  secondFactor: string | null;
}

export interface UserTokenVerifier {
  verify(idToken: string): Promise<GuardianIdentity>;
  credentialsChangedAt(uid: string): Promise<Date | null>;
}

export interface GuardianPolicy {
  networkId: string;
  tokens: TokenSpec[];
  stepUpMaxAgeSeconds: number;
  newPasskeyCapUsd: bigint;
  passkeyAccounts?: { rpId: string; payContract: string; desks?: readonly string[] } | null;
  recovery?: { keys: RecoveryKeys; savings: { chain: Pick<RpcStarknetClient, 'callContract'>; chainId: string; council: string } | null } | null;
}

export type CosignResult = { ok: true; signature: string } | { ok: false; reason: string };
export type VaultResult = { ok: true; role: string; box: SealedBox } | { ok: false; reason: string };
export type SavingsResult = { ok: true; digest: string; signature: StarkSignature } | { ok: false; reason: string };
export type RecoveryResult = { ok: true; signature: string; guardianNonce: string } | { ok: false; reason: string };

const RECOVERY_COOLDOWN = '7 days';
const MAX_RECOVERIES_PER_COOLDOWN = 3;

interface ChainPolicy {
  guardian: string;
  guardian_nonce: string;
  devices: string[];
  recovery: unknown;
  frozen_until_ns?: string;
}

const MAX_DEVICES = 5;
const MAX_DEVICE_ADDS_PER_DAY = 3;
const DEVICE_CHANGE_MAX_AGE_SECONDS = 300;
const ED25519_KEY = /^ed25519:[1-9A-HJ-NP-Za-km-z]{43,44}$/;
const GRANT_KINDS: Record<string, readonly string[]> = {
  add_device: ['passkey_enroll', 'passkey_signin', 'device_link'],
  remove_device: ['device_remove'],
};

interface OpRow {
  uid: string;
  account_id: string;
  status: string;
  canonical: { op: Op };
}

export class Guardian {
  private readonly decimals: Map<string, number>;

  constructor(
    private readonly pool: Pool,
    private readonly rpc: NearRpc,
    private readonly signer: Signer,
    private readonly users: UserTokenVerifier,
    private readonly policy: GuardianPolicy,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.decimals = new Map(policy.tokens.map((t) => [t.token, t.decimals]));
  }

  async cosign(opId: string, deviceSignatureB64: string, idToken: string): Promise<CosignResult> {
    if (!/^[0-9a-f]{32}$/.test(opId)) return { ok: false, reason: 'bad_request' };
    const op = (await this.pool.query<OpRow>('select uid, account_id, status, canonical from ops.prepared_ops where op_id = $1', [opId])).rows[0];
    if (!op) return this.refuse(opId, null, 0n, 'unknown_op');
    const rules: Record<string, boolean> = {};
    const o = op.canonical.op;
    const decimals = this.decimals.get(o.token);
    const usd = decimals === undefined ? 0n : usdUnits(BigInt(o.amount), decimals);

    let identity: GuardianIdentity;
    try {
      identity = await this.users.verify(idToken);
    } catch {
      return this.refuse(opId, op.uid, usd, 'identity_invalid');
    }
    const age = Math.floor(this.now() / 1000) - identity.authTime;
    rules.identity_matches = identity.uid === op.uid;
    rules.email_verified = identity.emailVerified;
    rules.fresh_sign_in = age >= 0 && age <= this.policy.stepUpMaxAgeSeconds;
    rules.op_pending = op.status === 'PREPARED';
    rules.op_not_expired = BigInt(o.expires_at_ns) > BigInt(this.now()) * 1_000_000n + 60_000_000_000n;
    rules.known_token = decimals !== undefined;
    rules.no_recent_support_recovery = await this.noRecentSupportRecovery(op.uid);

    const devices = await this.pool.query<{ public_key: string }>("select public_key from identity.devices where uid = $1 and status = 'active'", [op.uid]);
    const digest = sha256(deviceOpPreimage(this.policy.networkId, op.account_id, o));
    const sig = Buffer.from(deviceSignatureB64, 'base64');
    const signer = devices.rows.find((d) => verifyEd25519(d.public_key, digest, sig));
    rules.device_signature = signer !== undefined;
    if (signer) {
      const onChain = await this.rpc.viewAccessKey(op.account_id, signer.public_key).catch(() => null);
      const perm = onChain?.permission;
      rules.device_key_on_chain = typeof perm === 'object' && perm !== null && 'FunctionCall' in perm && perm.FunctionCall.receiver_id === op.account_id;
    } else {
      rules.device_key_on_chain = false;
    }
    const held = signer !== undefined && (await this.heldByNewPasskey(op.uid, signer.public_key));
    if (held) rules.new_passkey = true;

    const failed = Object.entries(rules).filter(([, v]) => !v).map(([k]) => k);
    if (failed.length > 0) return this.refuse(opId, op.uid, usd, failed.join(','), rules);

    const preimage = guardianPreimage(this.policy.networkId, op.account_id, { purpose: 'ExecuteOp', payload: o });
    return this.signPayment(opId, op.uid, usd, held, rules, sha256(preimage));
  }

  async approvePayment(opId: string, approval: PasskeyApproval, idToken: string): Promise<CosignResult> {
    if (!/^[0-9a-f]{32}$/.test(opId)) return { ok: false, reason: 'bad_request' };
    const op = (
      await this.pool.query<{ uid: string; account_id: string; status: string; canonical: { op: OpV2; invoice?: SignedInvoiceV2 | null }; contract_version: number }>(
        'select p.uid, p.account_id, p.status, p.canonical, a.contract_version from ops.prepared_ops p join chain.accounts a on a.account_id = p.account_id where p.op_id = $1',
        [opId],
      )
    ).rows[0];
    if (!op) return this.refuse(opId, null, 0n, 'unknown_op');
    const accounts = this.policy.passkeyAccounts;
    const o = op.canonical.op;
    const decimals = this.decimals.get(o.token);
    const usd = decimals === undefined ? 0n : usdUnits(BigInt(o.amount), decimals);
    if (!accounts || op.contract_version !== 2) return this.refuse(opId, op.uid, usd, 'account_version');
    let identity: GuardianIdentity;
    try {
      identity = await this.users.verify(idToken);
    } catch {
      return this.refuse(opId, op.uid, usd, 'identity_invalid');
    }
    const digest = paymentDigest(this.policy.networkId, op.account_id, accounts.payContract, o, op.canonical.invoice?.invoice ?? null);
    const passkeys = await this.pool.query<{ public_key: string; held: boolean }>(
      "select public_key, coalesce(usable_at > now(), false) as held from identity.passkeys where uid = $1 and status = 'active'",
      [op.uid],
    );
    const passkey = passkeys.rows.find((p) => verifyPasskeyApproval(Buffer.from(p.public_key, 'base64url'), approval, accounts.rpId, digest));
    const chain = await this.rpc.view<AccountPolicyV2>(op.account_id, 'get_policy', {}).catch(() => null);
    const age = Math.floor(this.now() / 1000) - identity.authTime;
    const rules: Record<string, boolean> = {
      identity_matches: identity.uid === op.uid,
      email_verified: identity.emailVerified,
      fresh_sign_in: age >= 0 && age <= this.policy.stepUpMaxAgeSeconds,
      op_pending: op.status === 'PREPARED',
      op_not_expired: BigInt(o.expires_at_ns) > BigInt(this.now()) * 1_000_000n + 60_000_000_000n,
      known_token: decimals !== undefined,
      no_recent_support_recovery: await this.noRecentSupportRecovery(op.uid),
      passkey_approval: passkey !== undefined,
      passkey_on_chain: passkey !== undefined && chain !== null && chain.passkeys.includes(passkeyFromCose(Buffer.from(passkey.public_key, 'base64url'))),
      no_recovery_on_chain: chain !== null && chain.recovery_at_ns === null,
      guardian_on_chain: chain !== null && chain.guardian === (await this.signer.publicKey()),
    };
    const held = passkey?.held === true;
    if (held) rules.new_passkey = true;
    const failed = Object.entries(rules).filter(([, v]) => !v).map(([k]) => k);
    if (failed.length > 0) return this.refuse(opId, op.uid, usd, failed.join(','), rules);
    return this.signPayment(opId, op.uid, usd, held, rules, digest);
  }

  private async signPayment(opId: string, uid: string, usd: bigint, held: boolean, rules: Record<string, boolean>, digest: Uint8Array): Promise<CosignResult> {
    const signature = await withTx(this.pool, async (c) => {
      if (held) {
        await c.query('select pg_advisory_xact_lock(hashtext($1))', [`new_passkey:${uid}`]);
        const spent = await c.query<{ usd: string }>(
          "select coalesce(sum(usd), 0)::text as usd from ops.guardian_decisions where uid = $1 and outcome = 'SIGNED' and rules ? 'new_passkey' and decided_at > now() - interval '24 hours'",
          [uid],
        );
        if (BigInt(spent.rows[0]!.usd) + usd > this.policy.newPasskeyCapUsd) return null;
      }
      const sig = Buffer.from(await this.signer.sign(digest)).toString('base64');
      await c.query("insert into ops.guardian_decisions(op_id, uid, usd, outcome, rules) values ($1, $2, $3, 'SIGNED', $4)", [opId, uid, usd.toString(), JSON.stringify(rules)]);
      return sig;
    });
    if (signature === null) return this.refuse(opId, uid, usd, 'new_passkey_cap', rules);
    return { ok: true, signature };
  }

  private async heldByNewPasskey(uid: string, publicKey: string): Promise<boolean> {
    const r = await this.pool.query(
      `select 1 from identity.passkeys p
        where p.uid = $1 and p.status <> 'revoked' and p.usable_at > now()
          and (p.device_public_key = $2 or exists (select 1 from ops.device_grants g where g.uid = $1 and g.public_key = $2 and g.kind = 'passkey_signin' and g.ref = p.credential_id))`,
      [uid, publicKey],
    );
    return (r.rowCount ?? 0) > 0;
  }

  async recovery(recoveryId: string, idToken: string, kitSignature: string | null = null): Promise<RecoveryResult> {
    if (!/^[0-9a-f-]{36}$/.test(recoveryId)) return { ok: false, reason: 'bad_request' };
    const ref = `recovery:${recoveryId}`;
    const rec = (
      await this.pool.query<{ uid: string; account_id: string; new_public_key: string; status: string; method: string; kit_signature: string | null; contract_version: number }>(
        'select r.uid, r.account_id, r.new_public_key, r.status, r.method, r.kit_signature, a.contract_version from ops.recoveries r join chain.accounts a on a.account_id = r.account_id where r.id = $1',
        [recoveryId],
      )
    ).rows[0];
    if (!rec) return this.refuse(ref, null, 0n, 'unknown_recovery');
    const rules: Record<string, boolean> = {};
    let identity: GuardianIdentity;
    try {
      identity = await this.users.verify(idToken);
    } catch {
      return this.refuse(ref, rec.uid, 0n, 'identity_invalid');
    }
    const age = Math.floor(this.now() / 1000) - identity.authTime;
    rules.identity_matches = identity.uid === rec.uid;
    rules.email_verified = identity.emailVerified;
    const freshSignIn = age >= 0 && age <= this.policy.stepUpMaxAgeSeconds;
    const useKit = rec.method === 'KIT';
    if (useKit) {
      rules.fresh_sign_in = freshSignIn;
      rules.kit_signature_matches_request = kitSignature !== null && kitSignature === rec.kit_signature;
    } else {
      rules.fresh_second_factor = isSecondFactor(identity.secondFactor) && freshSignIn;
    }
    rules.recovery_pending = rec.status === 'REQUESTED';
    const user = await this.pool.query<{ status: string }>('select status from identity.users where uid = $1', [rec.uid]);
    rules.user_active = user.rows[0]?.status === 'active';
    if (rec.contract_version === 2) {
      rules.kit_method = useKit;
      return this.signPasskeyRecovery(ref, rec, rules, kitSignature, true);
    }
    const device = await this.pool.query("select 1 from identity.devices where uid = $1 and public_key = $2 and status = 'pending'", [rec.uid, rec.new_public_key]);
    rules.new_device_registered = (device.rowCount ?? 0) > 0;
    const recent = await this.pool.query<{ n: string }>(
      "select count(*)::text as n from ops.guardian_decisions where uid = $1 and outcome = 'SIGNED' and op_id like 'recovery:%' and decided_at > now() - $2::interval",
      [rec.uid, RECOVERY_COOLDOWN],
    );
    rules.within_recovery_cooldown = recent.rows[0]!.n === '0';
    let chain: ChainPolicy | null = null;
    try {
      chain = await this.rpc.view<ChainPolicy>(rec.account_id, 'get_policy', {});
    } catch {
      chain = null;
    }
    rules.chain_readable = chain !== null;
    rules.no_recovery_on_chain = chain !== null && chain.recovery === null;
    rules.key_is_new = chain !== null && !chain.devices.includes(rec.new_public_key) && chain.guardian !== rec.new_public_key;
    rules.nonce_valid = chain !== null && /^\d{1,20}$/.test(String(chain.guardian_nonce));
    if (useKit) {
      const kit = (
        await this.pool.query<{ public_key: string; registered_by_device: string; device_signature: string }>(
          "select public_key, registered_by_device, device_signature from identity.recovery_kits where uid = $1 and status = 'active'",
          [rec.uid],
        )
      ).rows[0];
      rules.kit_active = kit !== undefined;
      rules.kit_registered_by_on_chain_device =
        kit !== undefined &&
        chain !== null &&
        chain.devices.includes(kit.registered_by_device) &&
        verifyEd25519(kit.registered_by_device, recoveryKitRegistrationMessage(this.policy.networkId, rec.account_id, kit.public_key), Buffer.from(kit.device_signature, 'base64'));
      rules.kit_proof_valid =
        kit !== undefined &&
        chain !== null &&
        rules.nonce_valid === true &&
        rec.kit_signature !== null &&
        verifyEd25519(kit.public_key, recoveryKitChallenge(this.policy.networkId, rec.account_id, rec.new_public_key, String(chain.guardian_nonce)), Buffer.from(rec.kit_signature, 'base64'));
    }
    const failed = Object.entries(rules).filter(([, v]) => !v).map(([k]) => k);
    if (failed.length > 0 || !chain) return this.refuse(ref, rec.uid, 0n, failed.join(',') || 'chain', rules);
    const guardianNonce = String(chain.guardian_nonce);
    const preimage = guardianPreimage(this.policy.networkId, rec.account_id, {
      purpose: 'BeginRecovery',
      payload: { public_key: rec.new_public_key, guardian_nonce: guardianNonce },
    });
    const signature = Buffer.from(await this.signer.sign(sha256(preimage))).toString('base64');
    await this.pool.query("insert into ops.guardian_decisions(op_id, uid, usd, outcome, rules) values ($1, $2, 0, 'SIGNED', $3)", [ref, rec.uid, JSON.stringify(rules)]);
    return { ok: true, signature, guardianNonce };
  }

  async deviceChange(callId: string, idToken: string): Promise<RecoveryResult> {
    if (!/^[0-9a-f]{32}$/.test(callId)) return { ok: false, reason: 'bad_request' };
    const ref = `device:${callId}`;
    const call = (
      await this.pool.query<{ uid: string; account_id: string; method: string; args_b64: string; status: string }>(
        'select uid, account_id, method, args_b64, status from ops.account_calls where call_id = $1',
        [callId],
      )
    ).rows[0];
    if (!call) return this.refuse(ref, null, 0n, 'unknown_call');
    let args: { public_key?: unknown; guardian_sig?: unknown };
    try {
      args = JSON.parse(Buffer.from(call.args_b64, 'base64').toString()) as typeof args;
    } catch {
      return this.refuse(ref, call.uid, 0n, 'bad_args');
    }
    const publicKey = typeof args.public_key === 'string' && ED25519_KEY.test(args.public_key) ? args.public_key : null;
    const adding = call.method === 'add_device';
    const rules: Record<string, boolean> = {};
    let identity: GuardianIdentity;
    try {
      identity = await this.users.verify(idToken);
    } catch {
      return this.refuse(ref, call.uid, 0n, 'identity_invalid');
    }
    const age = Math.floor(this.now() / 1000) - identity.authTime;
    rules.identity_matches = identity.uid === call.uid;
    rules.email_verified = identity.emailVerified;
    rules.fresh_session = age >= 0 && age <= DEVICE_CHANGE_MAX_AGE_SECONDS;
    rules.call_pending = call.status === 'PREPARED' && (call.method === 'add_device' || call.method === 'remove_device') && args.guardian_sig === null;
    rules.key_valid = publicKey !== null;
    const grant = (
      await this.pool.query<{ uid: string; public_key: string; kind: string; expires_at: Date }>('select uid, public_key, kind, expires_at from ops.device_grants where call_id = $1', [callId])
    ).rows[0];
    rules.grant_matches =
      grant !== undefined && grant.uid === call.uid && grant.public_key === publicKey && (GRANT_KINDS[call.method] ?? []).includes(grant.kind) && new Date(grant.expires_at).getTime() > this.now();
    const signed = await this.pool.query("select 1 from ops.guardian_decisions where op_id = $1 and outcome = 'SIGNED'", [ref]);
    rules.not_already_signed = (signed.rowCount ?? 0) === 0;
    if (adding) {
      rules.no_recent_support_recovery = await this.noRecentSupportRecovery(call.uid);
      const recent = await this.pool.query<{ n: string }>(
        "select count(*)::text as n from ops.guardian_decisions d join ops.account_calls c on d.op_id = 'device:' || c.call_id where d.uid = $1 and d.outcome = 'SIGNED' and c.method = 'add_device' and c.status in ('SUBMITTED', 'SETTLED') and d.decided_at > now() - interval '24 hours'",
        [call.uid],
      );
      rules.within_daily_adds = Number(recent.rows[0]!.n) < MAX_DEVICE_ADDS_PER_DAY;
    } else {
      const savings = await this.pool.query<{ state: string }>('select starknet.passkey_savings_state($1, $2) as state', [call.uid, publicKey]);
      rules.savings_released = savings.rows[0]?.state === 'NONE' || savings.rows[0]?.state === 'EMPTY';
    }
    let chain: ChainPolicy | null = null;
    try {
      chain = await this.rpc.view<ChainPolicy>(call.account_id, 'get_policy', {});
    } catch {
      chain = null;
    }
    rules.chain_readable = chain !== null;
    rules.not_frozen = chain !== null && BigInt(chain.frozen_until_ns ?? '0') <= BigInt(this.now()) * 1_000_000n;
    rules.not_guardian_key = chain !== null && publicKey !== chain.guardian;
    if (adding) {
      rules.not_already_device = chain !== null && publicKey !== null && !chain.devices.includes(publicKey);
      rules.room_for_device = chain !== null && chain.devices.length < MAX_DEVICES;
    } else {
      rules.is_device = chain !== null && publicKey !== null && chain.devices.includes(publicKey);
      rules.not_last_device = chain !== null && chain.devices.length > 1;
    }
    const failed = Object.entries(rules).filter(([, v]) => !v).map(([k]) => k);
    if (failed.length > 0 || !chain || publicKey === null) return this.refuse(ref, call.uid, 0n, failed.join(',') || 'chain', rules);
    const guardianNonce = String(chain.guardian_nonce);
    const preimage = guardianPreimage(this.policy.networkId, call.account_id, { purpose: adding ? 'AddDevice' : 'RemoveDevice', payload: { public_key: publicKey, guardian_nonce: guardianNonce } });
    const signature = Buffer.from(await this.signer.sign(sha256(preimage))).toString('base64');
    await this.pool.query("insert into ops.guardian_decisions(op_id, uid, usd, outcome, rules) values ($1, $2, 0, 'SIGNED', $3)", [ref, call.uid, JSON.stringify({ ...rules, kind: grant?.kind })]);
    return { ok: true, signature, guardianNonce };
  }

  async approveChange(callId: string, approval: PasskeyApproval, idToken: string): Promise<CosignResult> {
    if (!/^[0-9a-f]{32}$/.test(callId)) return { ok: false, reason: 'bad_request' };
    const ref = `device:${callId}`;
    const call = (
      await this.pool.query<{ uid: string; account_id: string; method: string; args_b64: string; status: string; contract_version: number }>(
        'select k.uid, k.account_id, k.method, k.args_b64, k.status, a.contract_version from ops.account_calls k join chain.accounts a on a.account_id = k.account_id where k.call_id = $1',
        [callId],
      )
    ).rows[0];
    if (!call) return this.refuse(ref, null, 0n, 'unknown_call');
    const accounts = this.policy.passkeyAccounts;
    if (!accounts || call.contract_version !== 2 || call.method !== 'change') return this.refuse(ref, call.uid, 0n, 'account_version');
    let identity: GuardianIdentity;
    try {
      identity = await this.users.verify(idToken);
    } catch {
      return this.refuse(ref, call.uid, 0n, 'identity_invalid');
    }
    const chain = await this.rpc.view<AccountPolicyV2>(call.account_id, 'get_policy', {}).catch(() => null);
    let change: AccountChange;
    let digest: Uint8Array;
    try {
      ({ change } = JSON.parse(Buffer.from(call.args_b64, 'base64').toString()) as { change: AccountChange });
      digest = changeDigest(this.policy.networkId, call.account_id, chain ? changeNonceOf(chain) : '0', change);
    } catch {
      return this.refuse(ref, call.uid, 0n, 'bad_args');
    }
    const passkeys = (
      await this.pool.query<{ public_key: string; device_public_key: string; status: string; usable: boolean }>(
        "select public_key, device_public_key, status, coalesce(usable_at <= now(), true) as usable from identity.passkeys where uid = $1 and status in ('active', 'pending')",
        [call.uid],
      )
    ).rows.map((p) => ({ ...p, cose: Buffer.from(p.public_key, 'base64url') }));
    const approver = passkeys.find((p) => p.status === 'active' && p.usable && verifyPasskeyApproval(p.cose, approval, accounts.rpId, digest));
    const signed = await this.pool.query("select 1 from ops.guardian_decisions where op_id = $1 and outcome = 'SIGNED'", [ref]);
    const age = Math.floor(this.now() / 1000) - identity.authTime;
    const rules: Record<string, boolean> = {
      identity_matches: identity.uid === call.uid,
      email_verified: identity.emailVerified,
      fresh_session: age >= 0 && age <= DEVICE_CHANGE_MAX_AGE_SECONDS,
      call_pending: call.status === 'PREPARED',
      not_already_signed: (signed.rowCount ?? 0) === 0,
      passkey_approval: approver !== undefined,
      passkey_on_chain: approver !== undefined && chain !== null && chain.passkeys.includes(approval.key),
      no_recovery_on_chain: chain !== null && chain.recovery_at_ns === null,
      guardian_on_chain: chain !== null && chain.guardian === (await this.signer.publicKey()),
      not_frozen: chain !== null && BigInt(chain.frozen_until_ns) <= BigInt(this.now()) * 1_000_000n,
      no_recent_support_recovery: await this.noRecentSupportRecovery(call.uid),
    };
    if (change.type === 'add_passkey' || change.type === 'remove_passkey') {
      const target = passkeys.find((p) => passkeyFromCose(p.cose) === change.passkey);
      const adding = change.type === 'add_passkey';
      const grant = (
        await this.pool.query<{ public_key: string; kind: string; live: boolean }>('select public_key, kind, expires_at > now() as live from ops.device_grants where call_id = $1 and uid = $2', [callId, call.uid])
      ).rows[0];
      rules.known_passkey = target !== undefined && target.status === (adding ? 'pending' : 'active');
      rules.grant_matches = grant !== undefined && grant.live && grant.public_key === target?.device_public_key && grant.kind === (adding ? 'passkey_enroll' : 'device_remove');
      if (adding) {
        const recent = await this.pool.query<{ n: string }>(
          "select count(*)::text as n from ops.guardian_decisions d join ops.account_calls c on d.op_id = 'device:' || c.call_id join ops.device_grants g on g.call_id = c.call_id where d.uid = $1 and d.outcome = 'SIGNED' and g.kind = 'passkey_enroll' and c.status in ('SUBMITTED', 'SETTLED') and d.decided_at > now() - interval '24 hours'",
          [call.uid],
        );
        rules.within_daily_adds = Number(recent.rows[0]!.n) < MAX_DEVICE_ADDS_PER_DAY;
      } else {
        const savings = await this.pool.query<{ state: string }>('select starknet.passkey_savings_state($1, $2) as state', [call.uid, target?.device_public_key ?? null]);
        rules.savings_released = savings.rows[0]?.state === 'NONE' || savings.rows[0]?.state === 'EMPTY';
        rules.not_last_passkey = chain !== null && chain.passkeys.length > 1;
        const treasury = await this.pool.query<{ held: boolean }>('select ops.holds_treasury_key($1, $2) as held', [call.uid, change.passkey]);
        rules.treasury_released = treasury.rows[0]?.held === false;
      }
    } else {
      const desks = accounts?.desks ?? [];
      const toOurDesks = change.type === 'set_desks' && desks.length > 0 && JSON.stringify(change.public_keys) === JSON.stringify(desks);
      rules.known_change = toOurDesks || change.type === 'limits' || (change.type === 'set_recovery_key' && change.public_key !== null);
    }
    const failed = Object.entries(rules).filter(([, v]) => !v).map(([k]) => k);
    if (failed.length > 0) return this.refuse(ref, call.uid, 0n, failed.join(','), rules);
    const signature = Buffer.from(await this.signer.sign(digest)).toString('base64');
    await this.pool.query("insert into ops.guardian_decisions(op_id, uid, usd, outcome, rules) values ($1, $2, 0, 'SIGNED', $3)", [ref, call.uid, JSON.stringify({ ...rules, kind: change.type })]);
    return { ok: true, signature };
  }

  private async noRecentSupportRecovery(uid: string): Promise<boolean> {
    const r = await this.pool.query(
      "select 1 from ops.recoveries where uid = $1 and method = 'SUPPORT' and status = 'COMPLETED' and updated_at > now() - make_interval(days => $2)",
      [uid, SUPPORT_COSIGN_LOCK_DAYS],
    );
    return (r.rowCount ?? 0) === 0;
  }

  private async signPasskeyRecovery(
    ref: string,
    rec: { uid: string; account_id: string; new_public_key: string },
    rules: Record<string, boolean>,
    recoveryKeySignature: string | null,
    needsRecoveryKey: boolean,
    supportCase: string | null = null,
  ): Promise<RecoveryResult> {
    const expiresAtNs = (await this.pool.query<{ at: string | null }>('select approval_expires_ns::text as at from ops.recoveries where id = $1', [ref.slice('recovery:'.length)])).rows[0]?.at ?? null;
    const left = expiresAtNs === null ? 0 : Number(BigInt(expiresAtNs) / 1_000_000n) - this.now();
    const target = (
      await this.pool.query<{ public_key: string }>(
        `select p.public_key from identity.passkeys p join identity.devices d on d.public_key = p.device_public_key and d.uid = p.uid
          where p.uid = $1 and p.device_public_key = $2 and p.status = 'pending' and d.status = 'pending'`,
        [rec.uid, rec.new_public_key],
      )
    ).rows[0];
    let newKey: string | null = null;
    try {
      newKey = target ? passkeyFromCose(Buffer.from(target.public_key, 'base64url')) : null;
    } catch {
      newKey = null;
    }
    const recent = (
      await this.pool.query<{ open: string; total: string }>(
        `select count(*) filter (where r.status not in ('CANCELLED', 'FAILED'))::text as open, count(*)::text as total
           from ops.guardian_decisions d join ops.recoveries r on d.op_id = 'recovery:' || r.id::text
          where d.uid = $1 and d.outcome = 'SIGNED' and d.decided_at > now() - $2::interval`,
        [rec.uid, RECOVERY_COOLDOWN],
      )
    ).rows[0]!;
    const chain = await this.rpc.view<AccountPolicyV2>(rec.account_id, 'get_policy', {}).catch(() => null);
    const digest = chain !== null && newKey !== null && expiresAtNs !== null && /^\d{1,20}$/.test(chain.nonce) ? recoveryDigest(this.policy.networkId, rec.account_id, chain.nonce, newKey, expiresAtNs) : null;
    const recoveryKey = chain?.recovery_key ?? null;
    rules.passkey_accounts_on = Boolean(this.policy.passkeyAccounts);
    rules.approval_in_time = left > 0 && left <= RECOVERY_APPROVAL_LIFE_MS;
    rules.new_passkey_registered = newKey !== null;
    rules.within_recovery_cooldown = recent.open === '0' && Number(recent.total) < MAX_RECOVERIES_PER_COOLDOWN;
    rules.chain_readable = chain !== null && chain.version === 2;
    rules.no_recovery_on_chain = chain !== null && chain.recovery_at_ns === null;
    rules.guardian_on_chain = chain !== null && chain.guardian === (await this.signer.publicKey());
    rules.key_is_new = chain !== null && newKey !== null && !chain.passkeys.includes(newKey);
    if (needsRecoveryKey) rules.recovery_key_proof = digest !== null && recoveryKey !== null && recoveryKeySignature !== null && verifyEd25519(recoveryKey, digest, Buffer.from(recoveryKeySignature, 'base64'));
    if (supportCase !== null) rules.desks_signed = digest !== null && (await this.desksSigned(supportCase, chain!, digest));
    const failed = Object.entries(rules).filter(([, v]) => !v).map(([k]) => k);
    if (failed.length > 0 || !chain || !digest) return this.refuse(ref, rec.uid, 0n, failed.join(',') || 'chain', rules);
    const signature = Buffer.from(await this.signer.sign(digest)).toString('base64');
    await this.pool.query("insert into ops.guardian_decisions(op_id, uid, usd, outcome, rules) values ($1, $2, 0, 'SIGNED', $3)", [ref, rec.uid, JSON.stringify(rules)]);
    return { ok: true, signature, guardianNonce: chain.nonce };
  }

  private async desksSigned(supportCase: string, chain: AccountPolicyV2, digest: Buffer): Promise<boolean> {
    const { rows } = await this.pool.query<{ desk: string; staff: string; desk_key: string; nonce: string; signature: string }>(
      'select desk, staff, desk_key, nonce::text, signature from ops.recovery_approvals where case_id = $1 and superseded_at is null',
      [supportCase],
    );
    const [support, security] = DESKS.map((d) => rows.find((x) => x.desk === d));
    if (!support || !security || support.staff === security.staff || support.desk_key === security.desk_key) return false;
    if (deskSetHash([support.desk_key, security.desk_key]) !== chain.desks) return false;
    return [support, security].every((x) => x.nonce === chain.nonce && verifyEd25519(x.desk_key, digest, Buffer.from(x.signature, 'base64')));
  }

  async cancelSupportRecovery(recoveryId: string): Promise<RecoveryResult> {
    if (!/^[0-9a-f-]{36}$/.test(recoveryId)) return { ok: false, reason: 'bad_request' };
    const ref = `recovery-cancel:${recoveryId}`;
    const rec = (
      await this.pool.query<{ uid: string; account_id: string; status: string; case_status: string; cose: string }>(
        `select r.uid, r.account_id, r.status, s.status as case_status, p.public_key as cose
           from ops.recoveries r join ops.support_cases s on s.id = r.support_case_id
           join identity.passkeys p on p.uid = r.uid and p.device_public_key = r.new_public_key where r.id = $1`,
        [recoveryId],
      )
    ).rows[0];
    if (!rec) return this.refuse(ref, null, 0n, 'unknown_recovery');
    const chain = await this.rpc.view<AccountPolicyV2>(rec.account_id, 'get_policy', {}).catch(() => null);
    const key = passkeyFromCose(Buffer.from(rec.cose, 'base64url'));
    const rules: Record<string, boolean> = {
      case_in_review: rec.case_status === 'ESCALATED',
      recovery_waiting: rec.status === 'PENDING_TIMELOCK',
      chain_matches: chain !== null && chain.version === 2 && chain.recovery_at_ns !== null && chain.recovery_passkey === key,
    };
    const failed = Object.entries(rules).filter(([, v]) => !v).map(([k]) => k);
    if (failed.length > 0 || !chain) return this.refuse(ref, rec.uid, 0n, failed.join(','), rules);
    const signature = Buffer.from(await this.signer.sign(cancelRecoveryDigest(this.policy.networkId, rec.account_id, chain.nonce, key))).toString('base64');
    await this.pool.query("insert into ops.guardian_decisions(op_id, uid, usd, outcome, rules) values ($1, $2, 0, 'SIGNED', $3)", [ref, rec.uid, JSON.stringify(rules)]);
    return { ok: true, signature, guardianNonce: chain.nonce };
  }

  recoveryIdentity(): { boxKey: string; starkKey: string } | null {
    const keys = this.policy.recovery?.keys;
    return keys ? { boxKey: keys.boxPublic, starkKey: keys.starkPublic } : null;
  }

  private vaultShare(s: VaultStatement, box: unknown): Buffer | null {
    const keys = this.policy.recovery?.keys;
    if (!keys || !validStatement(s) || !isSealedBox(box)) return null;
    try {
      const share = openBox(keys.boxSecret, box, `${statementHash(s)}|${GUARDIAN_ROLE}`);
      return share.length === 32 && shareCommitment(s.vaultId, GUARDIAN_ROLE, share) === s.guardianShare ? share : null;
    } catch {
      return null;
    }
  }

  checkVault(statement: VaultStatement, box: unknown): { ok: boolean } {
    return { ok: statement?.network === this.policy.networkId && this.vaultShare(statement, box) !== null };
  }

  async openVault(release: VaultRelease, approval: PasskeyApproval): Promise<VaultResult> {
    if (!release || release.network !== this.policy.networkId || !validRelease(release, this.now())) return { ok: false, reason: 'bad_request' };
    const row = (
      await this.pool.query<{ uid: string; statement: VaultStatement; statement_hash: string; guardian_box: unknown }>(
        'select uid, statement, statement_hash, guardian_box from ops.recovery_vaults where vault_id = $1 and account_id = $2',
        [release.vaultId, release.account],
      )
    ).rows[0];
    const ref = `vault:${release.vaultId}`;
    if (!row) return this.refuse(ref, null, 0n, 'unknown_vault');
    const chain = await this.rpc.view<AccountPolicyV2>(release.account, 'get_policy', {}).catch(() => null);
    const digest = releaseDigest(release);
    const rules: Record<string, boolean> = {
      chain_readable: chain !== null && chain.version === 2,
      no_recovery_on_chain: chain !== null && chain.recovery_at_ns === null,
      passkey_on_account: chain !== null && chain.passkeys.includes(approval.key),
      passkey_approved: chain !== null && verifyApprovalByKey(approval, chain.rp_id, digest),
      statement_intact: row.statement.account === release.account && row.statement.vaultId === release.vaultId && statementHash(row.statement) === row.statement_hash,
    };
    const share = this.vaultShare(row.statement, row.guardian_box);
    rules.share_intact = share !== null;
    const failed = Object.entries(rules).filter(([, v]) => !v).map(([k]) => k);
    if (failed.length > 0 || !share) return this.refuse(ref, row.uid, 0n, failed.join(','), rules);
    await this.pool.query("insert into ops.guardian_decisions(op_id, uid, usd, outcome, rules) values ($1, $2, 0, 'SIGNED', $3)", [ref, row.uid, JSON.stringify(rules)]);
    return { ok: true, role: GUARDIAN_ROLE, box: sealBox(release.releasePub, share, `${digest.toString('hex')}|${GUARDIAN_ROLE}`) };
  }

  async savingsRecovery(moveId: string, action: CouncilAction): Promise<SavingsResult> {
    const cfg = this.policy.recovery?.savings;
    if (!/^[0-9a-f-]{36}$/.test(moveId) || !['BEGIN', 'OBJECT'].includes(action)) return { ok: false, reason: 'bad_request' };
    const move = (
      await this.pool.query<{ owner_uid: string; account_id: string; status: string; address: string; to_key: string; to_x: string; to_y: string; state: string }>(
        `select m.owner_uid, r.account_id, r.status, a.smart_account_address as address, m.to_key, m.to_x, m.to_y, m.state
           from starknet.recovery_moves m join ops.recoveries r on r.id = m.recovery_id join starknet.accounts a on a.id = m.account_id and a.owner_uid = r.uid where m.id = $1`,
        [moveId],
      )
    ).rows[0];
    const ref = `savings-recovery:${moveId}`;
    if (!cfg || !move) return this.refuse(ref, null, 0n, 'unknown_move');
    const near = await this.rpc.view<AccountPolicyV2>(move.account_id, 'get_policy', {}).catch(() => null);
    const current = await readCouncilAccount((to, method, data) => cfg.chain.callContract(to, method, data), cfg.council, move.address).catch(() => null);
    const waiting = near !== null && near.recovery_at_ns !== null && near.recovery_passkey === move.to_key;
    const restored = near !== null && near.recovery_at_ns === null && near.passkeys.length === 1 && near.passkeys[0] === move.to_key;
    const to = passkeyPoint(move.to_key);
    const x = BigInt(`0x${to.x.toString('hex')}`);
    const y = BigInt(`0x${to.y.toString('hex')}`);
    const pending = current !== null && current.waiting && current.pendingX === x && current.pendingY === y;
    const rules: Record<string, boolean> = {
      move_open: ['WAITING', 'BEGUN'].includes(move.state),
      chain_readable: near !== null && near.version === 2 && current !== null,
      key_matches_move: BigInt(move.to_x) === x && BigInt(move.to_y) === y,
      council_holds_account: current !== null && heldByCouncil(current, cfg.council),
      state_allows: action === 'BEGIN' ? (waiting || restored) && current !== null && !current.waiting : !waiting && !restored && pending,
    };
    const failed = Object.entries(rules).filter(([, v]) => !v).map(([k]) => k);
    if (failed.length > 0 || !current) return this.refuse(ref, move.owner_uid, 0n, failed.join(','), rules);
    const digest = councilDigest({ chainId: cfg.chainId, council: cfg.council, action, account: move.address, x, y, nonce: current.nonce });
    await this.pool.query("insert into ops.guardian_decisions(op_id, uid, usd, outcome, rules) values ($1, $2, 0, 'SIGNED', $3)", [ref, move.owner_uid, JSON.stringify(rules)]);
    return { ok: true, digest, signature: this.policy.recovery!.keys.signStark(digest) };
  }

  async supportRecovery(recoveryId: string): Promise<RecoveryResult> {
    if (!/^[0-9a-f-]{36}$/.test(recoveryId)) return { ok: false, reason: 'bad_request' };
    const ref = `recovery:${recoveryId}`;
    const rec = (
      await this.pool.query<{ uid: string; account_id: string; new_public_key: string; status: string; method: string; support_case_id: string | null; contract_version: number }>(
        'select r.uid, r.account_id, r.new_public_key, r.status, r.method, r.support_case_id, a.contract_version from ops.recoveries r join chain.accounts a on a.account_id = r.account_id where r.id = $1',
        [recoveryId],
      )
    ).rows[0];
    if (!rec) return this.refuse(ref, null, 0n, 'unknown_recovery');
    const rules: Record<string, boolean> = {};
    rules.support_method = rec.method === 'SUPPORT' && rec.support_case_id !== null;
    rules.recovery_pending = rec.status === 'REQUESTED';
    const kase = rec.support_case_id
      ? (
          await this.pool.query<{ uid: string; account_id: string; new_public_key: string; status: string; checks: unknown; verified_by: string | null; approved_by: string | null; cleared_by: string | null; recovery_id: string | null }>(
            'select uid, account_id, new_public_key, status, checks, verified_by, approved_by, cleared_by, recovery_id from ops.support_cases where id = $1',
            [rec.support_case_id],
          )
        ).rows[0]
      : undefined;
    const user = (await this.pool.query<{ status: string; email: string }>('select status, email from identity.users where uid = $1', [rec.uid])).rows[0];
    rules.case_found = kase !== undefined;
    rules.case_matches_recovery = kase !== undefined && kase.uid === rec.uid && kase.account_id === rec.account_id && kase.new_public_key === rec.new_public_key;
    rules.case_approved = kase?.status === 'APPROVED' && (kase.recovery_id === null || kase.recovery_id === recoveryId);
    rules.checks_passed = kase !== undefined && supportChecksPassed(kase.checks);
    rules.staff_recorded = !!kase?.verified_by && !!kase.approved_by;
    rules.two_different_staff = !!kase?.verified_by && !!kase.approved_by && kase.verified_by.toLowerCase() !== kase.approved_by.toLowerCase();
    rules.reviewer_did_not_approve = !kase?.cleared_by || kase.cleared_by.toLowerCase() !== kase.approved_by?.toLowerCase();
    rules.staff_not_account_holder =
      !!user && !!kase?.verified_by && !!kase.approved_by && ![kase.verified_by, kase.approved_by].some((s) => s.toLowerCase() === user.email.toLowerCase());
    let changed: Date | null | undefined;
    try {
      changed = await this.users.credentialsChangedAt(rec.uid);
    } catch {
      changed = undefined;
    }
    rules.credentials_readable = changed !== undefined;
    rules.credentials_unchanged = !!kase?.cleared_by || changed === null || (changed !== undefined && this.now() - changed.getTime() >= SUPPORT_CREDENTIAL_QUIET_DAYS * 86_400_000);
    rules.user_active = user?.status === 'active';
    if (rec.contract_version === 2) return this.signPasskeyRecovery(ref, rec, rules, null, false, rec.support_case_id);
    const device = await this.pool.query("select 1 from identity.devices where uid = $1 and public_key = $2 and status = 'pending'", [rec.uid, rec.new_public_key]);
    rules.new_device_registered = (device.rowCount ?? 0) > 0;
    const recent = await this.pool.query<{ n: string }>(
      "select count(*)::text as n from ops.guardian_decisions where uid = $1 and outcome = 'SIGNED' and op_id like 'recovery:%' and decided_at > now() - $2::interval",
      [rec.uid, RECOVERY_COOLDOWN],
    );
    rules.within_recovery_cooldown = recent.rows[0]!.n === '0';
    let chain: ChainPolicy | null = null;
    try {
      chain = await this.rpc.view<ChainPolicy>(rec.account_id, 'get_policy', {});
    } catch {
      chain = null;
    }
    rules.chain_readable = chain !== null;
    rules.no_recovery_on_chain = chain !== null && chain.recovery === null;
    rules.key_is_new = chain !== null && !chain.devices.includes(rec.new_public_key) && chain.guardian !== rec.new_public_key;
    rules.nonce_valid = chain !== null && /^\d{1,20}$/.test(String(chain.guardian_nonce));
    const failed = Object.entries(rules).filter(([, v]) => !v).map(([k]) => k);
    if (failed.length > 0 || !chain) return this.refuse(ref, rec.uid, 0n, failed.join(',') || 'chain', rules);
    const guardianNonce = String(chain.guardian_nonce);
    const preimage = guardianPreimage(this.policy.networkId, rec.account_id, {
      purpose: 'BeginRecovery',
      payload: { public_key: rec.new_public_key, guardian_nonce: guardianNonce },
    });
    const signature = Buffer.from(await this.signer.sign(sha256(preimage))).toString('base64');
    await this.pool.query("insert into ops.guardian_decisions(op_id, uid, usd, outcome, rules) values ($1, $2, 0, 'SIGNED', $3)", [ref, rec.uid, JSON.stringify(rules)]);
    return { ok: true, signature, guardianNonce };
  }

  private async refuse(opId: string, uid: string | null, usd: bigint, reason: string, rules: Record<string, boolean> = {}): Promise<{ ok: false; reason: string }> {
    await this.pool.query("insert into ops.guardian_decisions(op_id, uid, usd, outcome, rules) values ($1, $2, $3, 'REFUSED', $4)", [
      opId,
      uid,
      usd.toString(),
      JSON.stringify({ ...rules, reason }),
    ]);
    return { ok: false, reason };
  }
}
