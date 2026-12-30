import type { Pool } from 'pg';
import { collectAttestations, settleBackup, statementHash, vaultReady, type RecoveryDesk, type VaultStatement } from '@obiba/domain';

const PENDING_FOR_DAYS = 2;

export class RecoveryBackups {
  constructor(
    private readonly pool: Pool,
    private readonly desks: readonly RecoveryDesk[],
    private readonly now: () => number = Date.now,
  ) {}

  async run(limit = 20): Promise<{ ready: number; unavailable: number }> {
    const { rows } = await this.pool.query<{ vault_id: string; status: string; statement: VaultStatement }>(
      `select v.vault_id, v.status, v.statement from ops.recovery_vaults v join chain.accounts a on a.account_id = v.account_id and a.status = 'active'
        where (v.status = 'PENDING' and v.created_at > to_timestamp($1 / 1000.0) - make_interval(days => $2))
           or (v.status = 'CURRENT' and v.checked_at < to_timestamp($1 / 1000.0) - interval '1 day')
        order by v.status desc, v.checked_at nulls first, v.created_at limit $3`,
      [this.now(), PENDING_FOR_DAYS, limit],
    );
    const result = { ready: 0, unavailable: 0 };
    for (const v of rows) {
      const attestations = await collectAttestations(this.desks, v.statement);
      const ok = vaultReady(v.statement, attestations, this.now())
        && (await this.pool.query<{ ok: boolean }>('select ops.confirm_recovery_vault($1, $2, $3) as ok', [v.vault_id, statementHash(v.statement), JSON.stringify(attestations)])).rows[0]?.ok === true;
      if (ok) {
        result.ready += 1;
        await settleBackup(this.desks, v.statement.account, attestations);
      }
      else if (v.status === 'CURRENT') result.unavailable += 1;
    }
    return result;
  }
}
