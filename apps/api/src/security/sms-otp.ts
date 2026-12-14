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
      throw new OtpUnavailable('network');
    }
    return { status: res.status, body: ((await res.json().catch(() => ({}))) ?? {}) as Record<string, unknown> };
  }

  async send(phone: string): Promise<string> {
    const r = await this.post('/otp/generate', { number: phone, sender_id: this.sender, message: this.message, medium: 'sms', otp_type: 'numeric', expiry: 5, length: 6 });
    if (r.status === 429) throw new OtpBusy('pending');
    const data = r.body.data && typeof r.body.data === 'object' ? (r.body.data as Record<string, unknown>) : {};
    const id = data.otp_id ?? r.body.otp_id;
    if (r.status !== 200 || r.body.success !== true || (typeof id !== 'number' && typeof id !== 'string') || id === '') {
      this.log.warn({ status: r.status }, 'sms code not sent');
      throw new OtpUnavailable(`status ${r.status}`);
    }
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
    this.log.warn({ status: r.status }, 'sms code check failed');
    throw new OtpUnavailable(`status ${r.status}`);
  }
}
