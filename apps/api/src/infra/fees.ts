import { Inject, Injectable } from '@nestjs/common';
import type { Pool } from 'pg';
import { withTx } from '@obiba/db';
import { decideFee, isChargedKind, type FeeDecision, type TransactionKind } from '@obiba/domain';
import { APP_CONFIG, type AppConfig } from '../config';
import { appError } from '../errors';
import { PG_POOL } from './tokens';

@Injectable()
export class FeeEngine {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: Pick<AppConfig, 'ONECLICK_FEE_RECIPIENT' | 'NEAR_NETWORK'>,
  ) {}

  async decide(kind: TransactionKind): Promise<FeeDecision> {
    const collectable = kind !== 'WITHDRAWAL' || this.config.ONECLICK_FEE_RECIPIENT !== undefined || this.config.NEAR_NETWORK === 'mainnet';
    if (!isChargedKind(kind) || !collectable) return decideFee(kind, 0, null);
    try {
      const bps = (await withTx(this.pool, (c) => c.query<{ bps: number | null }>('select ops.fee_bps($1) as bps', [kind]))).rows[0]?.bps;
      if (bps === null || bps === undefined) throw new Error('no fee policy');
      return decideFee(kind, bps, this.config.ONECLICK_FEE_RECIPIENT);
    } catch {
      throw appError('SERVICE_PAUSED');
    }
  }
}
