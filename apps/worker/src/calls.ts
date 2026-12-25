import type { Pool, PoolClient } from 'pg';
import { withTx } from '@obiba/db';
import type { Logger } from 'pino';
import { publishUserEvents, type EventPublisher } from '@obiba/domain';
import { DEFAULT_RELAY_METHODS, RpcError, buildSignedTx, checkRelayable, decodeSignedDelegate, isFailure, neverIncluded, signedDelegateAction, type FinalTxStatus, type NearRpc, type NonceSource, type Signer, type StorageSponsor } from '@obiba/near';
import type { Budget } from './core';

const DROPPED_MARGIN_BLOCKS = 100n;
const UNSENT_SECONDS = 45;
const ABANDONED_SECONDS = 360;

export interface CallConfig {
  relayerAccount: string;
  accountSuffix: string;
  maxGas: bigint;
  maxRelaysPerUserPerDay: number;
}

export class AccountCallRunner {
  constructor(
    private readonly pool: Pool,
    private readonly rpc: NearRpc,
    private readonly signer: Signer,
    private readonly nonces: NonceSource,
    private readonly budget: Budget,
    private readonly cfg: CallConfig,
    private readonly log: Logger,
    private readonly publisher: EventPublisher,
    private readonly sponsor: StorageSponsor,
  ) {}

  async sweep(): Promise<number> {
    const { rows } = await this.pool.query<{ call_id: string }>(
      "select call_id from ops.account_calls where status = 'SUBMITTED' and updated_at < now() - make_interval(secs => $1) order by updated_at limit 10", [ABANDONED_SECONDS]);
    let done = 0;
    for (const { call_id } of rows) {
      const result = await this.run(call_id).catch((err: Error) => {
        this.log.warn({ call: call_id, err: err.message.slice(0, 120) }, 'account call still unresolved');
        return 'skipped' as const;
      });
      if (result !== 'skipped') done += 1;
    }
    return done;
  }

  async run(callId: string): Promise<'settled' | 'failed' | 'skipped'> {
    try {
      return await this.relay(callId);
    } catch (err) {
      const unsent = (await this.pool.query<{ uid: string }>(
        "select uid from ops.account_calls where call_id = $1 and status = 'SUBMITTED' and tx_hash is null and created_at < now() - make_interval(secs => $2)",
        [callId, UNSENT_SECONDS])).rows[0];
      if (!unsent) throw err;
      this.log.error({ call: callId, err: (err as Error).message.slice(0, 120) }, 'account call could not be sent');
      return this.finish(callId, unsent.uid, 'FAILED', 'relay_unavailable');
    }
  }

  private async relay(callId: string, retried = false): Promise<'settled' | 'failed' | 'skipped'> {
    const call = (
      await this.pool.query<{ uid: string; account_id: string; method: string; status: string; signed_delegate: string | null; tx_hash: string | null }>(
        'select uid, account_id, method, status, signed_delegate, tx_hash from ops.account_calls where call_id = $1',
        [callId],
      )
    ).rows[0];
    if (!call || call.status !== 'SUBMITTED' || !call.signed_delegate) return 'skipped';
    if (call.tx_hash) return this.recheck(callId, call.uid, call.tx_hash, call.signed_delegate);
    const check = checkRelayable(call.signed_delegate, { accountSuffix: this.cfg.accountSuffix, allowedMethods: DEFAULT_RELAY_METHODS, maxGas: this.cfg.maxGas });
    if (!check.ok || check.sender !== call.account_id || check.method !== call.method) return this.finish(callId, call.uid, 'FAILED', check.ok ? 'mismatch' : check.reason);
    const day = new Date().toISOString().slice(0, 10);
    if (!(await this.budget.take(`relay:${call.uid}:${day}`, this.cfg.maxRelaysPerUserPerDay, 172_800))) return this.finish(callId, call.uid, 'FAILED', 'relay_budget');
    await this.sponsor.ensure(call.account_id, call.method);
    const tx = await buildSignedTx(this.rpc, this.signer, this.nonces, this.cfg.relayerAccount, call.account_id, [signedDelegateAction(call.signed_delegate)]);
    await this.pool.query('update ops.account_calls set tx_hash = $2, updated_at = now() where call_id = $1', [callId, tx.hash]);
    let status;
    try {
      status = await this.rpc.sendTx(tx.signedBase64, 'FINAL');
    } catch (err) {
      if (neverIncluded(err)) {
        await this.pool.query("update ops.account_calls set tx_hash = null, updated_at = now() where call_id = $1 and status = 'SUBMITTED'", [callId]);
        await this.nonces.reset(this.cfg.relayerAccount, await this.signer.publicKey());
        if (!retried) return this.relay(callId, true);
        throw err;
      }
      this.log.warn({ call: callId, tx: tx.hash }, 'account call outcome unknown; retrying by hash');
      throw err;
    }
    return this.resolve(callId, call.uid, status);
  }

  private async recheck(callId: string, uid: string, txHash: string, signedDelegate: string): Promise<'settled' | 'failed'> {
    try {
      return await this.resolve(callId, uid, await this.rpc.txStatus(txHash, this.cfg.relayerAccount));
    } catch (err) {
      if (!(err instanceof RpcError) || !/UNKNOWN_TRANSACTION/.test(err.message)) throw err;
      const expiry = decodeSignedDelegate(signedDelegate).delegateAction.maxBlockHeight;
      if ((await this.rpc.finalBlock()).height <= BigInt(expiry) + DROPPED_MARGIN_BLOCKS) throw err;
      return this.finish(callId, uid, 'FAILED', 'dropped');
    }
  }

  private resolve(callId: string, uid: string, status: FinalTxStatus): Promise<'settled' | 'failed'> {
    const ok = !isFailure(status.status) && status.receipts_outcome.every((r) => !isFailure(r.outcome.status));
    return this.finish(callId, uid, ok ? 'SETTLED' : 'FAILED', ok ? undefined : 'chain_rejected');
  }

  private async finish(callId: string, uid: string, status: 'SETTLED' | 'FAILED', reason?: string): Promise<'settled' | 'failed'> {
    await withTx(this.pool, async (c) => {
      const r = await c.query<{ method: string; args_b64: string }>(
        "update ops.account_calls set status = $2, reason = $3, updated_at = now() where call_id = $1 and status = 'SUBMITTED' returning method, args_b64",
        [callId, status, reason ?? null],
      );
      const call = r.rows[0];
      if (call?.method === 'add_device') await settleDeviceAdd(c, uid, callId, call.args_b64, status === 'SETTLED');
      if (call?.method === 'remove_device' && status === 'SETTLED') await settleDeviceRemove(c, uid, callId, call.args_b64);
      if (call?.method === 'cancel_recovery' && status === 'SETTLED') await settleDeviceCancel(c, uid, callId);
    });
    await publishUserEvents(this.publisher, [
      { uid, kind: 'account', id: callId, status: `CALL_${status}` },
      ...(status === 'SETTLED' ? [{ uid, kind: 'notification' as const, id: callId, status: 'SECURITY' }] : []),
    ]);
    return status === 'SETTLED' ? 'settled' : 'failed';
  }
}

const DEVICE_ADDED_KINDS: Record<string, string> = { passkey_enroll: 'PASSKEY_ADDED', passkey_signin: 'DEVICE_ADDED', device_link: 'DEVICE_ADDED' };

function callKey(argsB64: string): string | null {
  const key = (JSON.parse(Buffer.from(argsB64, 'base64').toString()) as { public_key?: unknown }).public_key;
  return typeof key === 'string' ? key : null;
}

async function notify(c: PoolClient, uid: string, kind: string, ref: string): Promise<void> {
  const n = await c.query('insert into ops.notifications(uid, kind, ref) values ($1, $2, $3) on conflict do nothing', [uid, kind, ref]);
  if (n.rowCount) await c.query("insert into infra.outbox(topic, payload) values ('notify.email', $1)", [JSON.stringify({ uid, kind, ref })]);
}

async function settleDeviceCancel(c: PoolClient, uid: string, callId: string): Promise<void> {
  const tracked = await c.query("select 1 from ops.recoveries where uid = $1 and status in ('SUBMITTED', 'PENDING_TIMELOCK', 'CANCEL_REQUESTED')", [uid]);
  if (!tracked.rowCount) await notify(c, uid, 'RECOVERY_CANCELLED', callId);
}

async function settleDeviceRemove(c: PoolClient, uid: string, callId: string, argsB64: string): Promise<void> {
  const key = callKey(argsB64);
  if (!key) return;
  await c.query("update identity.devices set status = 'revoked' where uid = $1 and public_key = $2 and status <> 'revoked'", [uid, key]);
  const p = await c.query("update identity.passkeys set status = 'revoked', wrapped_key = null, wrap_iv = null, revoked_at = now() where uid = $1 and device_public_key = $2 and status <> 'revoked'", [uid, key]);
  await notify(c, uid, p.rowCount ? 'PASSKEY_REMOVED' : 'DEVICE_REMOVED', callId);
}

async function settleDeviceAdd(c: PoolClient, uid: string, callId: string, argsB64: string, ok: boolean): Promise<void> {
  const key = callKey(argsB64);
  if (!key) return;
  if (ok) {
    await c.query("update identity.devices set status = 'active' where uid = $1 and public_key = $2 and status = 'pending'", [uid, key]);
    await c.query("update identity.passkeys set status = 'active' where uid = $1 and device_public_key = $2 and status = 'pending'", [uid, key]);
    await c.query("update ops.device_links set status = 'COMPLETED' where uid = $1 and new_public_key = $2 and status = 'APPROVED'", [uid, key]);
    const grant = await c.query<{ kind: string }>('select kind from ops.device_grants where call_id = $1', [callId]);
    const kind = DEVICE_ADDED_KINDS[grant.rows[0]?.kind ?? ''];
    if (kind) await notify(c, uid, kind, callId);
    return;
  }
  await c.query("update identity.devices set status = 'revoked' where uid = $1 and public_key = $2 and status = 'pending'", [uid, key]);
  await c.query("update identity.passkeys set status = 'revoked', wrapped_key = null, wrap_iv = null, revoked_at = now() where uid = $1 and device_public_key = $2 and status = 'pending'", [uid, key]);
  await c.query("update ops.device_links set status = 'FAILED' where uid = $1 and new_public_key = $2 and status = 'APPROVED'", [uid, key]);
}
