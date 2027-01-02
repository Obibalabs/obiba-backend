import type { Pool } from 'pg';
import type { Logger } from 'pino';
import { withTx } from '@obiba/db';
import { DESKS, isObibaUserAccount, passkeyFromCose, publishUserEvents, type EventPublisher } from '@obiba/domain';
import {
  DEFAULT_RELAY_METHODS,
  RpcError,
  accountCallAction,
  actions,
  buildSignedTx,
  checkRelayable,
  isFailure,
  signedDelegateAction,
  type AccountCallV2,
  type AccountPolicyV2,
  type FinalTxStatus,
  type NearRpc,
  type NonceSource,
  type Signer,
  type StorageSponsor,
} from '@obiba/near';
import type { Budget } from './core';

const BEGIN_GAS = 30_000_000_000_000n;
const COMPLETE_GAS = 150_000_000_000_000n;
const RECOVERY_TXS_PER_USER_PER_DAY = 6;
const MIDWAY_NS = 6n * 3_600_000_000_000n;

export interface RecoveryConfig {
  relayerAccount: string;
  accountSuffix: string;
  maxGas: bigint;
}

interface RecoveryRow {
  id: string;
  uid: string;
  account_id: string;
  new_public_key: string;
  status: string;
  guardian_sig: string | null;
  guardian_nonce: string | null;
  approval_expires_ns: string | null;
  cancel_delegate: string | null;
  cancel_call: AccountCallV2 | null;
  contract_version: number;
  method: string;
  kit_signature: string | null;
  in_review: boolean;
  desk_proofs: Array<{ desk: string; key: string; nonce: string; signature: string }>;
  new_passkey: string | null;
  executable_at: Date | null;
  tx_hashes: string[];
  stale: boolean;
}

interface ChainPolicy {
  devices: string[];
  recovery: { new_key: string; executable_at_ns: string } | null;
}

interface RecoveryState {
  readyAtNs: bigint | null;
  mine: boolean;
  replaced: boolean;
  nonce: string | null;
}

export type RecoveryOutcome = 'submitted' | 'pending' | 'completed' | 'cancelled' | 'failed' | 'skipped' | 'over_budget';

function succeeded(status: FinalTxStatus): boolean {
  return !isFailure(status.status) && status.receipts_outcome.every((r) => !isFailure(r.outcome.status));
}

export class RecoveryRunner {
  constructor(
    private readonly pool: Pool,
    private readonly rpc: NearRpc,
    private readonly signer: Signer,
    private readonly nonces: NonceSource,
    private readonly budget: Budget,
    private readonly cfg: RecoveryConfig,
    private readonly log: Logger,
    private readonly publisher: EventPublisher,
    private readonly sponsor: StorageSponsor,
  ) {}

  private async load(id: string): Promise<RecoveryRow | null> {
    const r = await this.pool.query<RecoveryRow>(
      `select r.id, r.uid, r.account_id, r.new_public_key, r.status, r.guardian_sig, r.guardian_nonce::text, r.approval_expires_ns::text, r.cancel_delegate, r.cancel_call, r.executable_at, r.tx_hashes,
              r.method, r.kit_signature, a.contract_version,
              (select coalesce(jsonb_agg(jsonb_build_object('desk', v.desk, 'key', v.desk_key, 'nonce', v.nonce::text, 'signature', v.signature)), '[]') from ops.recovery_approvals v where v.case_id = r.support_case_id and v.superseded_at is null) as desk_proofs,
              coalesce((select s.status = 'ESCALATED' from ops.support_cases s where s.id = r.support_case_id), false) as in_review, p.public_key as new_passkey, r.updated_at < now() - interval '2 minutes' as stale
         from ops.recoveries r join chain.accounts a on a.account_id = r.account_id
         left join identity.passkeys p on p.uid = r.uid and p.device_public_key = r.new_public_key
        where r.id = $1`,
      [id],
    );
    return r.rows[0] ?? null;
  }

  private async state(rec: RecoveryRow): Promise<RecoveryState> {
    if (rec.contract_version === 2) {
      const p = await this.rpc.view<AccountPolicyV2>(rec.account_id, 'get_policy', {});
      const readyAtNs = p.recovery_at_ns === null ? null : BigInt(p.recovery_at_ns);
      const mine =
        readyAtNs !== null &&
        (rec.executable_at ? Number(readyAtNs / 1_000_000n) === new Date(rec.executable_at).getTime() : rec.guardian_nonce !== null && BigInt(p.nonce) > BigInt(rec.guardian_nonce));
      return { readyAtNs, mine, replaced: rec.new_passkey !== null && p.passkeys.length === 1 && p.passkeys[0] === this.newKey(rec), nonce: p.nonce };
    }
    const p = await this.rpc.view<ChainPolicy>(rec.account_id, 'get_policy', {});
    return {
      readyAtNs: p.recovery === null ? null : BigInt(p.recovery.executable_at_ns),
      mine: p.recovery?.new_key === rec.new_public_key,
      replaced: p.devices.length === 1 && p.devices[0] === rec.new_public_key,
      nonce: null,
    };
  }

  private newKey(rec: RecoveryRow): string {
    return passkeyFromCose(Buffer.from(rec.new_passkey ?? '', 'base64url'));
  }

  private beginCall(rec: RecoveryRow): AccountCallV2 | null {
    if (!rec.new_passkey || !rec.guardian_sig || !rec.approval_expires_ns) return null;
    const recovery = { new_key: this.newKey(rec), expires_at_ns: rec.approval_expires_ns };
    if (rec.method !== 'SUPPORT') {
      if (!rec.kit_signature) return null;
      return { method: 'begin_recovery', args: { recovery, proofs: { guardian: rec.guardian_sig, recovery_key: rec.kit_signature } } };
    }
    const signed = DESKS.flatMap((d) => rec.desk_proofs.filter((p) => p.desk === d && p.nonce === rec.guardian_nonce));
    if (signed.length !== DESKS.length) return null;
    return { method: 'begin_recovery', args: { recovery, proofs: { guardian: rec.guardian_sig, desks: { keys: signed.map((p) => p.key), sigs: signed.map((p) => p.signature) } } } };
  }

  private async expired(rec: RecoveryRow): Promise<boolean> {
    return BigInt(rec.approval_expires_ns ?? 0) <= (await this.rpc.finalBlock()).timestampNs;
  }

  private async begin(rec: RecoveryRow): Promise<RecoveryOutcome> {
    const call = this.beginCall(rec);
    if (!call) {
      await this.finish(rec, 'FAILED', { reason: 'missing_proof' });
      return 'failed';
    }
    if (await this.expired(rec)) {
      await this.finish(rec, 'FAILED', { reason: 'approval_expired' });
      return 'failed';
    }
    const status = await this.send(rec, 'begin_recovery', null, BEGIN_GAS, undefined, call);
    if (status === null) return 'pending';
    const s = await this.state(rec);
    if (s.mine) return this.started(rec);
    if (succeeded(status)) return 'pending';
    await this.finish(rec, 'FAILED', { reason: 'begin_recovery_failed' });
    return 'failed';
  }

  private async resume(rec: RecoveryRow): Promise<RecoveryOutcome> {
    const s = await this.state(rec);
    if (s.mine) return this.started(rec);
    if (s.readyAtNs === null && s.nonce === rec.guardian_nonce) return this.begin(rec);
    await this.finish(rec, 'FAILED', { reason: 'account_changed' });
    return 'failed';
  }

  private async send(rec: RecoveryRow, method: string, args: Record<string, unknown> | null, gas: bigint, delegate?: string, call?: AccountCallV2): Promise<FinalTxStatus | null> {
    const day = new Date().toISOString().slice(0, 10);
    if (!(await this.budget.take(`recovery:${rec.uid}:${day}`, RECOVERY_TXS_PER_USER_PER_DAY, 172_800))) return null;
    await this.sponsor.ensure(rec.account_id, method);
    const action = call ? accountCallAction(call) : delegate ? signedDelegateAction(delegate) : actions.functionCall(method, args ?? {}, gas, 0n);
    const tx = await buildSignedTx(this.rpc, this.signer, this.nonces, this.cfg.relayerAccount, rec.account_id, [action]);
    await this.pool.query('update ops.recoveries set tx_hashes = array_append(tx_hashes, $2), updated_at = now() where id = $1', [rec.id, tx.hash]);
    try {
      return await this.rpc.sendTx(tx.signedBase64, 'FINAL');
    } catch (err) {
      if (err instanceof RpcError && /InvalidNonce|INVALID_TRANSACTION/.test(err.message)) {
        await this.nonces.reset(this.cfg.relayerAccount, await this.signer.publicKey());
        throw err;
      }
      this.log.warn({ recovery: rec.id, tx: tx.hash }, 'recovery transaction outcome unknown; will re-check');
      return null;
    }
  }

  private async finish(rec: RecoveryRow, status: 'FAILED' | 'CANCELLED' | 'COMPLETED' | 'PENDING_TIMELOCK', extra: { reason?: string; executableAt?: Date } = {}): Promise<void> {
    await withTx(this.pool, async (c) => {
      const r = await c.query(
        'update ops.recoveries set status = $3, reason = coalesce($4, reason), executable_at = coalesce($5, executable_at), updated_at = now() where id = $1 and status = $2',
        [rec.id, rec.status, status, extra.reason ?? null, extra.executableAt ?? null],
      );
      if (!r.rowCount) return;
      const heldForReview = (status === 'FAILED' || status === 'CANCELLED') && rec.method === 'SUPPORT' && rec.contract_version === 2;
      if ((status === 'FAILED' || status === 'CANCELLED') && !heldForReview) {
        await c.query("update identity.devices set status = 'revoked' where uid = $1 and public_key = $2 and status = 'pending'", [rec.uid, rec.new_public_key]);
        await c.query("update identity.passkeys set status = 'revoked', wrapped_key = null, wrap_iv = null, revoked_at = now() where uid = $1 and device_public_key = $2 and status = 'pending'", [rec.uid, rec.new_public_key]);
      }
      if (status === 'COMPLETED') {
        await c.query("update identity.devices set status = 'revoked' where uid = $1 and public_key <> $2 and status <> 'revoked'", [rec.uid, rec.new_public_key]);
        await c.query("update identity.passkeys set status = 'revoked', wrapped_key = null, wrap_iv = null, revoked_at = now() where uid = $1 and device_public_key <> $2 and status <> 'revoked'", [rec.uid, rec.new_public_key]);
        await c.query("update identity.devices set status = 'active' where uid = $1 and public_key = $2", [rec.uid, rec.new_public_key]);
        await c.query("update identity.passkeys set status = 'active' where uid = $1 and device_public_key = $2 and status = 'pending'", [rec.uid, rec.new_public_key]);
      }
      const kind = status === 'PENDING_TIMELOCK' ? 'RECOVERY_STARTED' : `RECOVERY_${status}`;
      const n = await c.query('insert into ops.notifications(uid, kind, ref) values ($1, $2, $3) on conflict do nothing', [rec.uid, kind, rec.id]);
      if (n.rowCount) await c.query("insert into infra.outbox(topic, payload) values ('notify.email', $1)", [JSON.stringify({ uid: rec.uid, kind, ref: rec.id })]);
      await c.query("insert into audit.log(actor, action, target, outcome, details) values ('worker', 'recovery.track', $1, $2, $3)", [
        rec.id,
        status === 'FAILED' ? 'FAILED' : 'ALLOWED',
        JSON.stringify({ to: status, ...(extra.reason ? { reason: extra.reason } : {}) }),
      ]);
    });
    const event = status === 'PENDING_TIMELOCK' ? 'RECOVERY_STARTED' : `RECOVERY_${status}`;
    await publishUserEvents(this.publisher, [{ uid: rec.uid, kind: 'account', id: rec.id, status: event }]);
  }

  private async started(rec: RecoveryRow): Promise<RecoveryOutcome> {
    const s = await this.state(rec);
    if (!s.mine || s.readyAtNs === null) return 'pending';
    await this.finish(rec, 'PENDING_TIMELOCK', { executableAt: new Date(Number(s.readyAtNs / 1_000_000n)) });
    return 'submitted';
  }

  async submit(id: string): Promise<RecoveryOutcome> {
    const rec = await this.load(id);
    if (!rec || rec.status !== 'SIGNED' || !rec.guardian_sig || !rec.guardian_nonce) return 'skipped';
    if (rec.contract_version === 2 && !rec.approval_expires_ns) {
      await this.finish(rec, 'FAILED', { reason: 'approval_expired' });
      return 'failed';
    }
    if (rec.contract_version === 2 && !this.beginCall(rec)) return 'skipped';
    const claimed = await this.pool.query("update ops.recoveries set status = 'SUBMITTED', updated_at = now() where id = $1 and status = 'SIGNED'", [rec.id]);
    if (!claimed.rowCount) return 'skipped';
    rec.status = 'SUBMITTED';
    if (rec.contract_version === 2) return this.begin(rec);
    const status = await this.send(rec, 'begin_recovery', { new_key: rec.new_public_key, guardian_sig: rec.guardian_sig, guardian_nonce: rec.guardian_nonce }, BEGIN_GAS);
    if (status === null) return 'pending';
    if (!succeeded(status)) {
      await this.finish(rec, 'FAILED', { reason: 'begin_recovery_failed' });
      return 'failed';
    }
    return this.started(rec);
  }

  async cancel(id: string): Promise<RecoveryOutcome> {
    const rec = await this.load(id);
    if (!rec || rec.status !== 'CANCEL_REQUESTED' || (!rec.cancel_delegate && !rec.cancel_call)) return 'skipped';
    if (!this.cancelAllowed(rec)) {
      await this.pool.query("update ops.recoveries set status = 'PENDING_TIMELOCK', cancel_delegate = null, cancel_call = null, reason = 'cancel_rejected', updated_at = now() where id = $1 and status = 'CANCEL_REQUESTED'", [rec.id]);
      return 'failed';
    }
    const status = await this.send(rec, 'cancel_recovery', null, 0n, rec.cancel_delegate ?? undefined, rec.cancel_call ?? undefined);
    if (status === null) return 'pending';
    const after = await this.state(rec);
    if (rec.contract_version === 2 && after.replaced) {
      await this.finish(rec, 'COMPLETED');
      return 'completed';
    }
    if (after.readyAtNs === null) {
      await this.finish(rec, 'CANCELLED', { reason: rec.in_review ? 'stopped_by_review' : 'cancelled_by_device' });
      return 'cancelled';
    }
    await this.pool.query("update ops.recoveries set status = 'PENDING_TIMELOCK', cancel_delegate = null, cancel_call = null, reason = 'cancel_failed', updated_at = now() where id = $1 and status = 'CANCEL_REQUESTED'", [rec.id]);
    return 'failed';
  }

  private cancelAllowed(rec: RecoveryRow): boolean {
    if (rec.contract_version === 2) return rec.cancel_call?.method === 'cancel_recovery' && isObibaUserAccount(rec.account_id, this.cfg.accountSuffix.slice(1));
    if (!rec.cancel_delegate) return false;
    const check = checkRelayable(rec.cancel_delegate, { accountSuffix: this.cfg.accountSuffix, allowedMethods: DEFAULT_RELAY_METHODS, maxGas: this.cfg.maxGas });
    return check.ok && check.sender === rec.account_id && check.method === 'cancel_recovery';
  }

  async tick(limit = 20): Promise<number> {
    const ids = (
      await this.pool.query<{ id: string }>(
        `select id from ops.recoveries where status in ('SUBMITTED', 'PENDING_TIMELOCK', 'CANCEL_REQUESTED')
            or (status = 'SIGNED' and method = 'SUPPORT' and guardian_nonce is not null and account_id in (select account_id from chain.accounts where contract_version = 2))
          order by updated_at limit $1`,
        [limit],
      )
    ).rows;
    let progressed = 0;
    for (const { id } of ids) {
      try {
        const rec = await this.load(id);
        if (!rec) continue;
        const r = await this.step(rec);
        if (r !== 'pending' && r !== 'skipped') progressed++;
      } catch (err) {
        this.log.warn({ recovery: id, err: (err as Error).message }, 'recovery step failed');
      }
    }
    return progressed;
  }

  private async keysReplaced(rec: RecoveryRow): Promise<boolean> {
    const keys = await this.rpc.viewAccessKeyList(rec.account_id);
    if (rec.contract_version === 2) return keys.length === 0;
    return keys.length === 1 && keys[0]!.public_key === rec.new_public_key;
  }

  private async waitingToStart(rec: RecoveryRow): Promise<RecoveryOutcome> {
    const s = await this.state(rec);
    if (s.nonce !== rec.guardian_nonce || s.readyAtNs !== null) {
      await this.finish(rec, 'FAILED', { reason: 'account_changed' });
      return 'failed';
    }
    if (!rec.stale) return 'pending';
    if (this.beginCall(rec)) return this.submit(rec.id);
    await this.finish(rec, 'FAILED', { reason: 'missing_proof' });
    return 'failed';
  }

  private async step(rec: RecoveryRow): Promise<RecoveryOutcome> {
    if (rec.status === 'SIGNED') return this.waitingToStart(rec);
    if (rec.status === 'SUBMITTED') return !rec.stale ? 'pending' : rec.contract_version === 2 ? this.resume(rec) : this.started(rec);
    if (rec.status === 'CANCEL_REQUESTED') return rec.stale ? this.cancel(rec.id) : 'pending';
    if (rec.status !== 'PENDING_TIMELOCK') return 'skipped';
    const s = await this.state(rec);
    if (s.readyAtNs === null) {
      if (s.replaced) {
        if (!(await this.keysReplaced(rec))) return 'pending';
        await this.finish(rec, 'COMPLETED');
        return 'completed';
      }
      await this.finish(rec, 'CANCELLED', { reason: 'cancelled_on_chain' });
      return 'cancelled';
    }
    if (!s.mine) {
      await this.finish(rec, 'FAILED', { reason: 'different_recovery_on_chain' });
      return 'failed';
    }
    const ready = s.readyAtNs;
    const now = (await this.rpc.finalBlock()).timestampNs;
    if (ready - now <= MIDWAY_NS) {
      const inserted = await withTx(this.pool, async (c) => {
        const n = await c.query("insert into ops.notifications(uid, kind, ref) values ($1, 'RECOVERY_MIDWAY', $2) on conflict do nothing", [rec.uid, rec.id]);
        if (n.rowCount) await c.query("insert into infra.outbox(topic, payload) values ('notify.email', $1)", [JSON.stringify({ uid: rec.uid, kind: 'RECOVERY_MIDWAY', ref: rec.id })]);
        return (n.rowCount ?? 0) > 0;
      });
      if (inserted) await publishUserEvents(this.publisher, [{ uid: rec.uid, kind: 'account', id: rec.id, status: 'RECOVERY_MIDWAY' }]);
    }
    if (ready > now) return 'pending';
    const status = await this.send(rec, 'complete_recovery', {}, COMPLETE_GAS);
    if (status === null) return 'pending';
    const after = await this.state(rec);
    if (after.readyAtNs === null && after.replaced && (await this.keysReplaced(rec))) {
      await this.finish(rec, 'COMPLETED');
      return 'completed';
    }
    return 'pending';
  }
}
