import type { PoolClient } from 'pg';
import { publishUserEvents, type EventPublisher } from '@obiba/domain';
import type { IdTokenVerifier } from '../security/identity';

export type NotificationCategory = 'payment' | 'deposit' | 'withdrawal' | 'payroll' | 'business' | 'request' | 'security';
export type NotificationScope = 'personal' | 'business';

export interface NotificationDetails {
  title?: string | null;
  body?: string | null;
  href?: string | null;
  category?: NotificationCategory;
  scope?: NotificationScope;
}

export function formatUsdUnits(raw: string | bigint, decimals = 6): string {
  try {
    const v = typeof raw === 'bigint' ? raw : BigInt(raw);
    const sign = v < 0n ? '-' : '';
    const abs = v < 0n ? -v : v;
    const base = 10n ** BigInt(decimals);
    const whole = abs / base;
    const frac = (abs % base).toString().padStart(decimals, '0').slice(0, 2);
    return `${sign}$${whole.toLocaleString('en-US')}.${frac}`;
  } catch {
    return '$0.00';
  }
}

export async function notifyUser(
  c: PoolClient,
  uid: string,
  kind: string,
  ref: string | null,
  email: boolean,
  details?: NotificationDetails,
): Promise<boolean> {
  const r = await c.query<{ ok: boolean }>(
    'select ops.record_notification($1, $2, $3, $4, $5, $6, $7, $8) as ok',
    [
      uid,
      kind,
      ref,
      details?.title ?? null,
      details?.body ?? null,
      details?.href ?? null,
      details?.category ?? 'security',
      details?.scope ?? 'personal',
    ],
  );
  const inserted = r.rows[0]?.ok === true;
  if (email && inserted) {
    await c.query("insert into infra.outbox(topic, payload) values ('notify.email', $1)", [JSON.stringify({ uid, kind, ref })]);
  }
  return inserted;
}

export async function publishNotification(
  publisher: EventPublisher | null | undefined,
  uid: string,
  id: string,
  status: string,
): Promise<void> {
  if (!publisher) return;
  await publishUserEvents(publisher, [{ uid, kind: 'notification', id: id.slice(0, 64), status: status.slice(0, 32) }]);
}

export async function hasRecoveryKit(c: PoolClient, uid: string): Promise<boolean> {
  const r = await c.query("select 1 from identity.recovery_kits where uid = $1 and status = 'active'", [uid]);
  return (r.rowCount ?? 0) > 0;
}

export async function recoverySetUp(c: PoolClient, uid: string, verifier: Pick<IdTokenVerifier, 'verifiedPhone'>): Promise<boolean> {
  if (await hasRecoveryKit(c, uid)) return true;
  const passkey = await c.query("select 1 from identity.passkeys where uid = $1 and status = 'active'", [uid]);
  if (passkey.rowCount) return true;
  const phone = await c.query('select 1 from identity.users where uid = $1 and phone_verified_at is not null', [uid]);
  if (phone.rowCount) return true;
  return (await verifier.verifiedPhone(uid).catch(() => null)) !== null;
}
