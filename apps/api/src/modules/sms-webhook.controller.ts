import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { BadRequestException, Controller, Headers, HttpCode, Inject, Logger, NotFoundException, Post, Req, UnauthorizedException } from '@nestjs/common';
import type { Pool } from 'pg';
import { APP_CONFIG, type AppConfig } from '../config';
import { PG_POOL } from '../infra/tokens';
import { Public } from '../security/decorators';
import type { ObibaRequest } from '../security/request';

const DELIVERY_EVENTS = new Set(['sent', 'delivered', 'failed', 'expired']);
const ISO_LOCAL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})?$/;

export function verifySmsSignature(secret: string, body: Buffer, signature: string | undefined): boolean {
  if (!signature || !/^[0-9a-fA-F]{64}$/.test(signature)) return false;
  const expected = createHmac('sha256', secret).update(body).digest();
  const given = Buffer.from(signature, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function smsEventTime(value: unknown): Date | null {
  if (typeof value !== 'string' || !ISO_LOCAL.test(value)) return null;
  const zoned = /(Z|[+-]\d{2}:\d{2})$/.test(value) ? value : `${value}Z`;
  const at = new Date(zoned.replace(/(\.\d{3})\d+/, '$1'));
  return Number.isNaN(at.getTime()) ? null : at;
}

export function recipientHash(value: unknown): string {
  if (typeof value !== 'string') return '';
  let digits = value.replace(/\D/g, '');
  if (/^0\d{9}$/.test(digits)) digits = `233${digits.slice(1)}`;
  return /^\d{8,15}$/.test(digits) ? createHash('sha256').update(`+${digits}`).digest('hex') : '';
}

@Controller('webhooks')
export class SmsWebhookController {
  private readonly log = new Logger('SmsWebhook');

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(PG_POOL) private readonly pool: Pool,
  ) {}

  @Post('sms')
  @Public()
  @HttpCode(200)
  async sms(@Req() req: ObibaRequest & { rawBody?: Buffer }, @Headers('x-webhook-signature') signature: string | undefined): Promise<{ ok: true }> {
    const secret = this.config.SMS_WEBHOOK_SECRET;
    if (!secret) throw new NotFoundException();
    if (!req.rawBody) throw new BadRequestException();
    if (!verifySmsSignature(secret, req.rawBody, signature)) throw new UnauthorizedException();
    let event: { event?: unknown; timestamp?: unknown; data?: { message_id?: unknown; recipient?: unknown } };
    try {
      event = JSON.parse(req.rawBody.toString('utf8'));
    } catch {
      throw new BadRequestException();
    }
    const kind = typeof event.event === 'string' ? event.event : '';
    if (DELIVERY_EVENTS.has(kind)) {
      const id = event.data?.message_id;
      const at = smsEventTime(event.timestamp);
      if (typeof id !== 'string' || !at) throw new BadRequestException();
      await this.pool.query('select ops.record_sms_event($1, $2, $3, $4)', [id, kind, recipientHash(event.data?.recipient), at]);
    } else if (kind === 'low_balance') {
      this.log.warn('SMS credit is low');
    }
    return { ok: true };
  }
}
