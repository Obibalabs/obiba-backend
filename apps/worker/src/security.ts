import type { Pool, PoolClient } from 'pg';
import type { Logger } from 'pino';
import { withTx } from '@obiba/db';
import { emailJob, enqueueEmail, publishUserEvents, type EventPublisher } from '@obiba/domain';
import {
  RpcError, accountCallAction, actions, buildSignedTx, isFailure, neverIncluded,
  type AccountPolicyV2, type NearRpc, type NonceSource, type Signer, type TreasuryBusinessView, type TreasuryConfigView,
} from '@obiba/near';

const STORAGE_BYTE_YOCTO = 10_000_000_000_000_000_000n;
const FREEZE_BUSINESS_GAS = 30_000_000_000_000n;
const RESUBMIT_MINUTES = 3;

export interface SecurityConfig {
  relayerAccount: string;
  payContract: string;
  governanceContract: string;
  treasuryContract: string | null;
  minFreeYocto: bigint;
  factoryAccount?: string;
  minContractYocto?: bigint;
  alertEmails: readonly string[];
}

interface GovernanceState {
  signers: string[];
  guardian: string;
  standby: string[];
  suspended: string | null;
  standby_at_ns: string | null;
  pending: string[];
}

interface Proposal {
  proposer: string;
  action: Record<string, unknown>;
  approvals: string[];
  cancels: string[];
  ready_at_ns: string | null;
  expires_at_ns: string;
}

export interface ContractsState {
  governance: GovernanceState & { proposals: Array<{ id: string } & Proposal> };
  pay: { paused: boolean };
  treasury: TreasuryConfigView | null;
  balances: Array<{ account: string; free: string; low: boolean }>;
}

type Severity = 'CRITICAL' | 'HIGH' | 'MEDIUM';

interface ActionRow {
  id: string;
  kind: 'FREEZE_ACCOUNT' | 'STOP_CHANGES' | 'FREEZE_BUSINESS';
  target: string;
  until_ns: string | null;
  signature: string;
  tx_hash: string | null;
  uid: string | null;
  chain_id: string | null;
}

export class SecurityWatch {
  constructor(
    private readonly pool: Pool,
    private readonly rpc: NearRpc,
    private readonly signer: Signer,
    private readonly nonces: NonceSource,
    private readonly cfg: SecurityConfig,
    private readonly log: Logger,
    private readonly publisher: EventPublisher,
  ) {}

  async watch(): Promise<ContractsState> {
    const { governanceContract: governance, payContract: pay, treasuryContract: treasury } = this.cfg;
    const watched = [...new Set([governance, pay, this.cfg.relayerAccount, ...(this.cfg.factoryAccount ? [this.cfg.factoryAccount] : []), ...(treasury ? [treasury] : [])])];
    const [state, paused, config, accounts] = await Promise.all([
      this.rpc.view<GovernanceState>(governance, 'get_state', {}),
      this.rpc.view<{ paused: boolean }>(pay, 'get_config', {}).then((c) => c.paused),
      treasury ? this.rpc.view<TreasuryConfigView>(treasury, 'get_config', {}) : null,
      Promise.all(watched.map(async (account) => ({ account, view: await this.rpc.viewAccount(account) }))),
    ]);
    const proposals = await Promise.all(state.pending.map(async (id) => ({ id, value: await this.rpc.view<Proposal | null>(governance, 'get_proposal', { id }) })));
    const balances = accounts.map(({ account, view }) => {
      const held = BigInt(view.storage_usage) * STORAGE_BYTE_YOCTO;
      const free = BigInt(view.amount) > held ? BigInt(view.amount) - held : 0n;
      const least = account === this.cfg.relayerAccount || account === this.cfg.factoryAccount ? this.cfg.minFreeYocto : (this.cfg.minContractYocto ?? this.cfg.minFreeYocto);
      return { account, free: free.toString(), low: free < least };
    });
    const now: ContractsState = {
      governance: { ...state, proposals: proposals.flatMap((p) => (p.value ? [{ id: p.id, ...p.value }] : [])) },
      pay: { paused },
      treasury: config,
      balances,
    };
    await withTx(this.pool, async (c) => {
      await c.query("select pg_advisory_xact_lock(hashtextextended('obiba:contracts-state', 0))");
      const before = (await c.query<{ value: ContractsState }>("select value from ops.chain_state where key = 'contracts'")).rows[0]?.value ?? null;
      await this.compare(c, before, now);
      await c.query(
        `insert into ops.chain_state(key, value, observed_at) values ('contracts', $1, now())
         on conflict (key) do update set value = excluded.value, observed_at = excluded.observed_at`,
        [JSON.stringify(now)],
      );
    });
    return now;
  }

  private async raise(c: Pick<PoolClient, 'query'>, key: string, severity: Severity, title: string, summary: string, resources: string[]): Promise<void> {
    await c.query("select ops.raise_security_alert($1, $2, $3, $4, 'contracts', $5)", [key, severity, title, summary, resources]);
  }

  private async compare(c: PoolClient, before: ContractsState | null, now: ContractsState): Promise<void> {
    const { governanceContract: governance, payContract: pay, treasuryContract: treasury } = this.cfg;
    const g = now.governance;
    for (const p of g.proposals) {
      const kind = String(p.action.type ?? Object.keys(p.action)[0] ?? 'change').slice(0, 60);
      await this.raise(c, `proposal:${governance}:${p.id}`, 'HIGH', 'A contract change was proposed', `${p.proposer} proposed "${kind}" (proposal ${p.id}). If the signers do not recognise it, cancel it before it takes effect.`, [governance]);
      if (p.ready_at_ns !== null)
        await this.raise(c, `proposal:${governance}:${p.id}:approved`, 'CRITICAL', 'A contract change was approved', `Proposal ${p.id} ("${kind}") has enough approvals and can take effect at ${iso(p.ready_at_ns)}. Any signer can still cancel it before then.`, [governance]);
    }
    if (g.suspended !== null) await this.raise(c, `suspended:${governance}:${g.suspended}`, 'CRITICAL', 'A contract signer was suspended', `${g.suspended} can no longer approve contract changes. Confirm with the other signers that this was intended.`, [governance]);
    if (g.standby_at_ns !== null) await this.raise(c, `standby:${governance}:${g.standby_at_ns}`, 'CRITICAL', 'Standby signers are taking over', `The standby signers replace the current ones at ${iso(g.standby_at_ns)} unless a current signer cancels it.`, [governance]);
    if (before) {
      const team = (s: GovernanceState) => JSON.stringify([s.signers, s.guardian, s.standby]);
      const stamp = new Date().toISOString();
      if (team(before.governance) !== team(g)) await this.raise(c, `signers:${governance}:${stamp}`, 'CRITICAL', 'The contract signers changed', `Signers are now ${g.signers.join(', ')} with ${g.guardian} for emergencies.`, [governance]);
      if (before.pay.paused !== now.pay.paused) await this.raise(c, `pause:${pay}:${stamp}`, 'CRITICAL', now.pay.paused ? 'Payments were paused on chain' : 'Payments were resumed on chain', `${pay} is ${now.pay.paused ? 'paused' : 'running'}.`, [pay]);
      if (treasury && before.treasury && now.treasury) {
        if (before.treasury.paused !== now.treasury.paused) await this.raise(c, `pause:${treasury}:${stamp}`, 'CRITICAL', now.treasury.paused ? 'The Treasury was paused on chain' : 'The Treasury was resumed on chain', `${treasury} is ${now.treasury.paused ? 'paused' : 'running'}.`, [treasury]);
        const settings = (t: TreasuryConfigView) => JSON.stringify([t.governance, t.operator, t.guardian, t.desks_hash, t.deposit_cap]);
        if (settings(before.treasury) !== settings(now.treasury)) await this.raise(c, `settings:${treasury}:${stamp}`, 'CRITICAL', 'The Treasury settings changed', `The operator, guardian, recovery desks or deposit cap of ${treasury} changed. Confirm it matches an approved proposal.`, [treasury]);
      }
    }
    const day = new Date().toISOString().slice(0, 10);
    for (const b of now.balances.filter((x) => x.low)) await this.raise(c, `balance:${b.account}:${day}`, 'HIGH', 'An operating account is low on NEAR', `${b.account} has ${near(b.free)} NEAR free. Top it up before payments or deposits start failing.`, [b.account]);
  }

  async send(limit = 20): Promise<number> {
    if (this.cfg.alertEmails.length === 0) return 0;
    return withTx(this.pool, async (c) => {
      await c.query("select pg_advisory_xact_lock(hashtextextended('obiba:security-alerts', 0))");
      const { rows } = await c.query<{ dedupe_key: string; incident_id: string; severity: string; title: string; summary: string; created_at: Date }>('select * from ops.security_alerts_due($1)', [limit]);
      for (const a of rows) {
        for (const email of this.cfg.alertEmails)
          await enqueueEmail(c, emailJob('SECURITY_ALERT', { email }, `security:${a.incident_id}:${email}`, { severity: a.severity as Severity, title: a.title, summary: a.summary, at: new Date(a.created_at).toISOString() }));
        await c.query('update ops.security_alerts set sent_at = now() where dedupe_key = $1', [a.dedupe_key]);
      }
      return rows.length;
    });
  }

  async act(limit = 10): Promise<number> {
    const { rows } = await this.pool.query<ActionRow>(
      `select s.id, s.kind, s.target, s.until_ns::text, s.signature, s.tx_hash, coalesce(a.uid, t.founder_uid) as uid, t.chain_id
         from ops.security_actions s left join chain.accounts a on a.account_id = s.target left join ops.treasury_businesses t on t.business_id = s.target
        where s.state = 'SIGNED' and (s.tx_hash is null or s.updated_at < now() - make_interval(mins => $2)) order by s.created_at limit $1`,
      [limit, RESUBMIT_MINUTES],
    );
    let done = 0;
    for (const row of rows) {
      try {
        if (await this.apply(row)) done++;
      } catch (err) {
        this.log.warn({ action: row.id, err: (err as Error).message.slice(0, 120) }, 'security action deferred');
      }
    }
    return done;
  }

  private async inPlace(row: ActionRow): Promise<boolean> {
    if (row.kind === 'FREEZE_BUSINESS') return (await this.rpc.view<TreasuryBusinessView>(this.cfg.treasuryContract!, 'get_business', { business: row.chain_id })).frozen_until_ns === row.until_ns;
    const p = await this.rpc.view<AccountPolicyV2>(row.target, 'get_policy', {});
    if (row.kind === 'FREEZE_ACCOUNT') return p.frozen_until_ns === row.until_ns;
    return p.guardian_change_at_ns === null && p.upgrade_at_ns === null && p.limits_at_ns === null;
  }

  private async apply(row: ActionRow): Promise<boolean> {
    if (row.kind === 'FREEZE_BUSINESS' && (!row.chain_id || !this.cfg.treasuryContract)) return this.finish(row, 'FAILED', 'no_treasury');
    if (await this.inPlace(row)) return this.finish(row, 'DONE', null);
    const receiver = row.kind === 'FREEZE_BUSINESS' ? this.cfg.treasuryContract! : row.target;
    const action =
      row.kind === 'FREEZE_BUSINESS'
        ? actions.functionCall('freeze_business', { business: row.chain_id, freeze: { until_ns: row.until_ns, guardian_sig: row.signature } }, FREEZE_BUSINESS_GAS, 0n)
        : accountCallAction(row.kind === 'STOP_CHANGES' ? { method: 'veto', args: { proofs: { guardian: row.signature } } } : { method: 'freeze', args: { until_ns: row.until_ns!, proofs: { guardian: row.signature } } });
    const tx = await buildSignedTx(this.rpc, this.signer, this.nonces, this.cfg.relayerAccount, receiver, [action]);
    await this.pool.query('update ops.security_actions set tx_hash = $2, updated_at = now() where id = $1', [row.id, tx.hash]);
    const status = await this.rpc.sendTx(tx.signedBase64, 'FINAL').catch(async (err: unknown) => {
      if (neverIncluded(err)) await this.nonces.reset(this.cfg.relayerAccount, await this.signer.publicKey());
      if (err instanceof RpcError) return null;
      throw err;
    });
    if (await this.inPlace(row)) return this.finish(row, 'DONE', null);
    if (status && isFailure(status.status)) return this.finish(row, 'FAILED', /ERR_[A-Z_]+/.exec(JSON.stringify(status.status))?.[0] ?? 'refused');
    return false;
  }

  private async finish(row: ActionRow, state: 'DONE' | 'FAILED', note: string | null): Promise<boolean> {
    const changed = await withTx(this.pool, async (c) => {
      const r = await c.query("update ops.security_actions set state = $2, note = $3, updated_at = now() where id = $1 and state = 'SIGNED'", [row.id, state, note]);
      if (!r.rowCount) return false;
      await c.query("insert into audit.log(actor, action, target, outcome, details) values ('worker', 'security.action', $1, $2, $3)", [row.target, state === 'DONE' ? 'ALLOWED' : 'FAILED', JSON.stringify({ kind: row.kind, id: row.id, note })]);
      if (state === 'DONE' && row.uid && row.kind !== 'FREEZE_BUSINESS') {
        const kind = row.kind === 'STOP_CHANGES' ? 'ACCOUNT_CHANGES_STOPPED' : 'ACCOUNT_FROZEN';
        await c.query('insert into ops.notifications(uid, kind, ref) values ($1, $2, $3) on conflict do nothing', [row.uid, kind, row.id]);
        await c.query("insert into infra.outbox(topic, payload) values ('notify.email', $1)", [JSON.stringify({ uid: row.uid, kind, ref: row.id })]);
      }
      return true;
    });
    if (changed && row.uid) await publishUserEvents(this.publisher, [{ uid: row.uid, kind: 'account', id: row.target, status: row.kind }]);
    return changed;
  }
}

function iso(ns: string): string {
  return new Date(Number(BigInt(ns) / 1_000_000n)).toISOString();
}

function near(yocto: string): string {
  return (Number(BigInt(yocto) / 10n ** 18n) / 1e6).toFixed(3);
}
