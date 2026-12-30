import { CanActivate, ExecutionContext, Inject, Injectable, Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type Redis from 'ioredis';
import { RateLimiterRedis, RateLimiterRes } from 'rate-limiter-flexible';
import { appError } from '../errors';
import { REDIS } from '../infra/tokens';
import { RATE_LIMIT, SKIP_RATE_LIMIT } from './decorators';
import { requestOf } from './request';

interface Rule {
  points: number;
  duration: number;
  key: 'uid' | 'ip';
  onStoreFailure: 'deny' | 'allow';
}

export const RULES: Record<string, Rule> = {
  graphql_ip: { points: 600, duration: 60, key: 'ip', onStoreFailure: 'allow' },
  graphql_user: { points: 300, duration: 60, key: 'uid', onStoreFailure: 'allow' },
  money: { points: 10, duration: 60, key: 'uid', onStoreFailure: 'deny' },
  money_daily: { points: 100, duration: 86_400, key: 'uid', onStoreFailure: 'deny' },
  register_device: { points: 3, duration: 86_400, key: 'uid', onStoreFailure: 'deny' },
  passkey_options: { points: 30, duration: 3_600, key: 'uid', onStoreFailure: 'deny' },
  passkey_options_ip: { points: 120, duration: 3_600, key: 'ip', onStoreFailure: 'deny' },
  passkey_verify: { points: 10, duration: 3_600, key: 'uid', onStoreFailure: 'deny' },
  passkey_verify_ip: { points: 60, duration: 3_600, key: 'ip', onStoreFailure: 'deny' },
  passkey_approval: { points: 20, duration: 3_600, key: 'uid', onStoreFailure: 'deny' },
  device_remove: { points: 10, duration: 3_600, key: 'uid', onStoreFailure: 'deny' },
  device_remove_ip: { points: 60, duration: 3_600, key: 'ip', onStoreFailure: 'deny' },
  recovery_alert_ip: { points: 120, duration: 3_600, key: 'ip', onStoreFailure: 'allow' },
  recovery_cancel_ip: { points: 20, duration: 3_600, key: 'ip', onStoreFailure: 'deny' },
  recovery_cancel_account: { points: 10, duration: 3_600, key: 'uid', onStoreFailure: 'deny' },
  recovery_cancel: { points: 10, duration: 3_600, key: 'uid', onStoreFailure: 'deny' },
  recovery_vault: { points: 60, duration: 3_600, key: 'uid', onStoreFailure: 'deny' },
  recovery_vault_open: { points: 10, duration: 3_600, key: 'uid', onStoreFailure: 'deny' },
  recovery_kit: { points: 5, duration: 86_400, key: 'uid', onStoreFailure: 'deny' },
  recovery_start: { points: 5, duration: 86_400, key: 'uid', onStoreFailure: 'deny' },
  support_case: { points: 3, duration: 86_400, key: 'uid', onStoreFailure: 'deny' },
  sign_up: { points: 10, duration: 3_600, key: 'ip', onStoreFailure: 'deny' },
  password_reset: { points: 5, duration: 3_600, key: 'ip', onStoreFailure: 'deny' },
  password_reset_email: { points: 3, duration: 3_600, key: 'ip', onStoreFailure: 'deny' },
  verify_email: { points: 5, duration: 3_600, key: 'uid', onStoreFailure: 'deny' },
  sms_send: { points: 6, duration: 3_600, key: 'uid', onStoreFailure: 'deny' },
  sms_verify: { points: 20, duration: 3_600, key: 'uid', onStoreFailure: 'deny' },
  support_link: { points: 5, duration: 3_600, key: 'ip', onStoreFailure: 'deny' },
  support_passkey: { points: 15, duration: 3_600, key: 'ip', onStoreFailure: 'deny' },
  support_status: { points: 60, duration: 3_600, key: 'ip', onStoreFailure: 'deny' },
  profile: { points: 10, duration: 3_600, key: 'uid', onStoreFailure: 'deny' },
  lookup: { points: 30, duration: 60, key: 'uid', onStoreFailure: 'deny' },
  tips: { points: 20, duration: 3_600, key: 'uid', onStoreFailure: 'allow' },
  quote: { points: 20, duration: 60, key: 'uid', onStoreFailure: 'deny' },
  invoice_create: { points: 30, duration: 60, key: 'uid', onStoreFailure: 'deny' },
  money_request: { points: 10, duration: 600, key: 'uid', onStoreFailure: 'deny' },
  invoice_view: { points: 60, duration: 60, key: 'ip', onStoreFailure: 'allow' },
  checkout_view: { points: 60, duration: 60, key: 'ip', onStoreFailure: 'allow' },
  checkout_pay: { points: 10, duration: 60, key: 'ip', onStoreFailure: 'deny' },
  commerce_write: { points: 30, duration: 60, key: 'uid', onStoreFailure: 'deny' },
  invoice_pay_quote: { points: 10, duration: 60, key: 'ip', onStoreFailure: 'deny' },
  account_statement: { points: 20, duration: 60, key: 'uid', onStoreFailure: 'deny' },
  record_access_change: { points: 20, duration: 3_600, key: 'uid', onStoreFailure: 'deny' },
  record_access_open: { points: 30, duration: 60, key: 'uid', onStoreFailure: 'deny' },
  financial_proof_check: { points: 30, duration: 60, key: 'uid', onStoreFailure: 'deny' },
  financial_proof_issue: { points: 20, duration: 86_400, key: 'uid', onStoreFailure: 'deny' },
  financial_proof_view: { points: 30, duration: 60, key: 'ip', onStoreFailure: 'deny' },
  sandbox: { points: 30, duration: 60, key: 'uid', onStoreFailure: 'allow' },
  private_setup: { points: 30, duration: 3_600, key: 'uid', onStoreFailure: 'deny' },
  private_merge: { points: 60, duration: 3_600, key: 'uid', onStoreFailure: 'deny' },
  private_claim: { points: 20, duration: 3_600, key: 'uid', onStoreFailure: 'deny' },
  test_money: { points: 10, duration: 3_600, key: 'uid', onStoreFailure: 'deny' },
  wallet_setup: { points: 30, duration: 3_600, key: 'uid', onStoreFailure: 'deny' },
  personal_overview: { points: 90, duration: 60, key: 'uid', onStoreFailure: 'allow' },
  business_privacy_read: { points: 90, duration: 60, key: 'uid', onStoreFailure: 'allow' },
  savings_read: { points: 90, duration: 60, key: 'uid', onStoreFailure: 'allow' },
  spending_read: { points: 90, duration: 60, key: 'uid', onStoreFailure: 'deny' },
  savings_step: { points: 40, duration: 60, key: 'uid', onStoreFailure: 'deny' },
  business_privacy_switch: { points: 8, duration: 3_600, key: 'uid', onStoreFailure: 'deny' },
};

@Injectable()
export class RateLimitService {
  private readonly limiters = new Map<string, RateLimiterRedis>();
  private readonly log = new Logger('RateLimit');

  constructor(@Inject(REDIS) redis: Redis) {
    for (const [name, rule] of Object.entries(RULES)) {
      this.limiters.set(
        name,
        new RateLimiterRedis({ storeClient: redis, keyPrefix: `rl:${name}`, points: rule.points, duration: rule.duration, rejectIfRedisNotReady: true }),
      );
    }
  }

  async consume(name: string, subject: string): Promise<void> {
    const rule = RULES[name];
    const limiter = this.limiters.get(name);
    if (!rule || !limiter) throw new Error(`unknown rate limit rule ${name}`);
    try {
      await limiter.consume(subject);
    } catch (err) {
      if (err instanceof RateLimiterRes) throw appError('RATE_LIMITED');
      this.log.warn(`rate limit store unavailable for ${name}`);
      if (rule.onStoreFailure === 'deny') throw appError('SERVICE_PAUSED');
    }
  }
}

@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly limits: RateLimitService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (this.reflector.getAllAndOverride<boolean>(SKIP_RATE_LIMIT, [ctx.getHandler(), ctx.getClass()])) return true;
    const req = requestOf(ctx);
    const ip = req.ip ?? 'unknown';
    const uid = req.identity?.uid;
    const named = this.reflector.getAllAndOverride<string[]>(RATE_LIMIT, [ctx.getHandler(), ctx.getClass()]) ?? [];
    await this.limits.consume('graphql_ip', ip);
    if (uid) await this.limits.consume('graphql_user', uid);
    for (const name of named) {
      const rule = RULES[name];
      if (!rule) throw new Error(`unknown rate limit rule ${name}`);
      const subject = rule.key === 'uid' ? uid : ip;
      if (!subject) throw appError('UNAUTHENTICATED');
      await this.limits.consume(name, subject);
    }
    return true;
  }
}
