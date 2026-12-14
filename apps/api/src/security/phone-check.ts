import { Inject, Injectable } from '@nestjs/common';
import type Redis from 'ioredis';
import type { Pool } from 'pg';
import { withUserTx } from '@obiba/db';
import { appError } from '../errors';
import { PG_POOL, REDIS } from '../infra/tokens';
import { OtpBusy, OtpProvider, OtpUnavailable } from './sms-otp';

export type PhoneCheckPurpose = 'verify_number' | 'confirm_identity';

export interface PhoneCodeSent {
  sentTo: string;
  expiresAt: number;
  resendAfter: number;
}

interface Pending {
  otpId: string;
  authTime: number;
  phone: string;
  sentAt: number;
  misses: number;
}

const CODE_TTL = 300;
const RESEND_SECONDS = 30;
const MAX_MISSES = 3;
const GRANT_TTL = 30 * 86_400;
const CODE = /^\d{6}$/;

export const grantKey = (uid: string, authTime: number) => `sf:${uid}:${authTime}`;
const pendingKey = (uid: string, purpose: PhoneCheckPurpose) => `pc:${uid}:${purpose}`;
const sendingKey = (uid: string, purpose: PhoneCheckPurpose) => `pcs:${uid}:${purpose}`;

export function maskPhone(e164: string): string {
  const local = e164.startsWith('+233') ? `0${e164.slice(4)}` : e164;
  return `${local.slice(0, 3)} ••• ${local.slice(-3)}`;
}

@Injectable()
export class PhoneCheck {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly otp: OtpProvider,
  ) {}

  private now(): number {
    return Math.floor(Date.now() / 1000);
  }

  async grantedAt(uid: string, authTime: number): Promise<number | null> {
    const v = await this.redis.get(grantKey(uid, authTime));
    return v && /^\d+$/.test(v) ? Number(v) : null;
  }

  private async phoneOf(uid: string): Promise<{ phone: string; verified: boolean }> {
    const r = await withUserTx(this.pool, uid, (c) => c.query<{ phone_e164: string | null; verified: boolean }>('select phone_e164, phone_verified_at is not null as verified from identity.users where uid = $1', [uid]));
    const row = r.rows[0];
    if (!row) throw appError('PROFILE_REQUIRED');
    if (!row.phone_e164) throw appError('BAD_INPUT', 'phone');
    return { phone: row.phone_e164, verified: row.verified };
  }

  async send(uid: string, authTime: number, purpose: PhoneCheckPurpose): Promise<PhoneCodeSent> {
    const { phone, verified } = await this.phoneOf(uid);
    if (purpose === 'verify_number' && verified) throw appError('CONFLICT');
    if (purpose === 'confirm_identity' && !verified) throw appError('FORBIDDEN');
    const key = pendingKey(uid, purpose);
    const raw = await this.redis.get(key);
    const previous = raw ? (JSON.parse(raw) as Pending) : null;
    const now = this.now();
    if (previous && previous.phone === phone && now - previous.sentAt < RESEND_SECONDS) throw appError('RATE_LIMITED');
    const sending = sendingKey(uid, purpose);
    if ((await this.redis.set(sending, String(now), 'EX', RESEND_SECONDS, 'NX')) !== 'OK') throw appError('RATE_LIMITED');
    let otpId: string;
    try {
      otpId = await this.otp.send(phone);
    } catch (err) {
      await this.redis.del(sending);
      if (err instanceof OtpBusy) throw appError('RATE_LIMITED');
      if (err instanceof OtpUnavailable) throw appError('SERVICE_PAUSED');
      throw err;
    }
    const pending: Pending = { otpId, authTime, phone, sentAt: now, misses: 0 };
    await this.redis.set(key, JSON.stringify(pending), 'EX', CODE_TTL);
    await this.redis.del(sending);
    return { sentTo: maskPhone(phone), expiresAt: now + CODE_TTL, resendAfter: now + RESEND_SECONDS };
  }

  async confirm(uid: string, authTime: number, purpose: PhoneCheckPurpose, code: string): Promise<void> {
    if (!CODE.test(code)) throw appError('BAD_INPUT', 'code');
    const key = pendingKey(uid, purpose);
    const raw = await this.redis.get(key);
    const pending = raw ? (JSON.parse(raw) as Pending) : null;
    if (!pending || pending.authTime !== authTime) throw appError('EXPIRED');
    let result;
    try {
      result = await this.otp.check(pending.otpId, code);
    } catch (err) {
      if (err instanceof OtpUnavailable) throw appError('SERVICE_PAUSED');
      throw err;
    }
    if (result === 'wrong_code' || result === 'no_pending_code') {
      pending.misses += 1;
      if (pending.misses >= MAX_MISSES) {
        await this.redis.del(key);
        throw appError('EXPIRED');
      }
      await this.redis.set(key, JSON.stringify(pending), 'KEEPTTL');
      throw appError('BAD_INPUT', 'code');
    }
    await this.redis.del(key);
    if (result !== 'verified') throw appError('EXPIRED');
    const current = await this.phoneOf(uid);
    if (current.phone !== pending.phone) throw appError('EXPIRED');
    if (purpose === 'verify_number') {
      try {
        const ok = await withUserTx(this.pool, uid, async (c) => (await c.query<{ ok: boolean }>('select identity.mark_phone_verified($1) as ok', [pending.phone])).rows[0]?.ok === true);
        if (!ok) throw appError('EXPIRED');
      } catch (err) {
        if ((err as { code?: string }).code === '23505') throw appError('CONFLICT', 'phone');
        throw err;
      }
    }
    await this.redis.set(grantKey(uid, authTime), String(this.now()), 'EX', GRANT_TTL);
  }
}
