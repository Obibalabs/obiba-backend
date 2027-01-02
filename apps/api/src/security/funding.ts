import { CanActivate, ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Pool } from 'pg';
import { APP_CONFIG, type AppConfig } from '../config';
import { appError } from '../errors';
import { PG_POOL } from '../infra/tokens';
import { ADDS_MONEY, type BackupKind } from './decorators';
import { requestOf } from './request';

@Injectable()
export class FundingGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const rule = this.reflector.getAllAndOverride<{ kind: BackupKind | null } | undefined>(ADDS_MONEY, [ctx.getHandler(), ctx.getClass()]);
    const uid = requestOf(ctx).identity?.uid;
    if (!rule?.kind || !this.config.RECOVERY_DESKS || !uid) return true;
    const r = await this.pool.query<{ ok: boolean }>('select ops.recovery_ready($1, $2) as ok', [uid, rule.kind]);
    if (r.rows[0]?.ok !== true) throw appError('RECOVERY_SETUP_REQUIRED');
    return true;
  }
}
