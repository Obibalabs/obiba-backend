import { Injectable, Logger } from '@nestjs/common';

export type OtpCheck = 'verified' | 'wrong_code' | 'expired' | 'no_pending_code' | 'already_verified';

export class OtpUnavailable extends Error {}
export class OtpBusy extends Error {}

export abstract class OtpProvider {
  abstract send(phone: string): Promise<string>;
  abstract check(otpId: string, code: string): Promise<OtpCheck>;
}

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const CHECKS = new Set<OtpCheck>(['verified', 'wrong_code', 'expired', 'no_pending_code', 'already_verified']);

export function otpMessage(appOrigin: string): string {
  return `Your Obiba code is %otp_code%. Never share it, not even with Obiba staff.\n\n@${new URL(appOrigin).host} #%otp_code%`;
}

const REASON_FIELDS = ['code', 'reason', 'error', 'message', 'detail'] as const;

export function providerReason(body: Record<string, unknown>): string {
  const nested = body.error && typeof body.error === 'object' ? (body.error as Record<string, unknown>) : {};
  const parts = [body, nested].flatMap((source) => REASON_FIELDS.map((field) => source[field])).filter((v): v is string | number => typeof v === 'string' || typeof v === 'number');
  const text = [...new Set(parts.map(String))]
    .join(' | ')
    .replace(/https?:\/\/\S+/gi, '[link]')
    .replace(/\S+@\S+/g, '[email]')
    .replace(/\b(?:snd_|ss_)\w+/gi, '[id]')
    .replace(/\+?\d(?:[\s().-]*\d){4,}/g, '[number]')
    .replace(/\s+/g, ' ')
    .trim();
  return text.slice(0, 160) || 'none';
}

@Injectable()
export class SasuSyncOtp extends OtpProvider {
  private readonly log = new Logger('Sms');

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string | undefined,
    private readonly sender: string | undefined,
    private readonly message: string,
    private readonly http: FetchLike = fetch as unknown as FetchLike,
  ) {
    super();
  }

  private async post(path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
    if (!this.apiKey || !this.sender) throw new OtpUnavailable('sms not configured');
    let res;
    try {
      res = await this.http(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: { 'x-api-key': this.apiKey, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      this.log.warn({ status: 0, reason: 'unreachable' }, 'sms provider unreachable');
      throw new OtpUnavailable('network');
    }
    return { status: res.status, body: ((await res.json().catch(() => ({}))) ?? {}) as Record<string, unknown> };
  }

  async send(phone: string): Promise<string> {
    const r = await this.post('/otp/generate', { number: phone, sender_id: this.sender, message: this.message, medium: 'sms', otp_type: 'numeric', expiry: 5, length: 6 });
    if (r.status === 429) {
      this.log.warn({ status: r.status, reason: providerReason(r.body) }, 'sms code refused');
      throw new OtpBusy('pending');
    }
    const data = r.body.data && typeof r.body.data === 'object' ? (r.body.data as Record<string, unknown>) : {};
    const id = data.otp_id ?? r.body.otp_id;
    if (r.status !== 200 || r.body.success !== true || (typeof id !== 'number' && typeof id !== 'string') || id === '') {
      this.log.warn({ status: r.status, reason: providerReason(r.body) }, 'sms code not sent');
      throw new OtpUnavailable(`status ${r.status}`);
    }
    this.log.log('sms code accepted');
    return String(id);
  }

  async check(otpId: string, code: string): Promise<OtpCheck> {
    const id = /^\d+$/.test(otpId) ? Number(otpId) : otpId;
    const r = await this.post('/otp/verify', { otp_id: id, code });
    const data = r.body.data && typeof r.body.data === 'object' ? (r.body.data as Record<string, unknown>) : {};
    if (r.status === 200 && r.body.code === '1000' && data.verified === true && data.id === otpId.replace(/^snd_/, '')) return 'verified';
    const reason = r.body.reason;
    if (r.status === 200 && typeof reason === 'string' && CHECKS.has(reason as OtpCheck)) return reason as OtpCheck;
    if (r.status === 404) return 'no_pending_code';
    this.log.warn({ status: r.status, reason: providerReason(r.body) }, 'sms code check failed');
    throw new OtpUnavailable(`status ${r.status}`);
  }
}
