import type { Logger } from 'pino';
import type { Pool } from 'pg';
import {
  RpcStarknetClient,
  Strk20AgentClient,
  Strk20AutoShield,
  Strk20CompatibilityMonitor,
  strk20Pool,
  type Strk20CompatibilityCheck,
} from '@obiba/starknet-service';

export interface Strk20LoopConfig {
  agentUrl: string;
  agentToken: string;
  rpcUrl: string;
  witnessRpcUrl: string;
  proverUrl: string;
  poolAddress: string;
  poolClassHash: string;
  proverRelease: string;
  proverGitSha: string;
  proverCircuitRevision: string;
}

export class Strk20WorkerLoop {
  readonly agent: Strk20AgentClient;
  readonly autoShield: Strk20AutoShield;
  readonly compatibility: Strk20CompatibilityMonitor;
  private compatible: boolean | null = null;
  private tickCount = 0;

  constructor(private readonly pool: Pool, cfg: Strk20LoopConfig, private readonly log: Logger) {
    this.agent = new Strk20AgentClient(cfg.agentUrl, cfg.agentToken);
    this.autoShield = new Strk20AutoShield(pool);
    this.compatibility = new Strk20CompatibilityMonitor(
      new RpcStarknetClient(cfg.rpcUrl),
      new RpcStarknetClient(cfg.witnessRpcUrl),
      cfg.proverUrl,
      { release: cfg.proverRelease, gitSha: cfg.proverGitSha, circuitRevision: cfg.proverCircuitRevision },
      strk20Pool(cfg.poolAddress, cfg.poolClassHash),
      fetch,
      10_000,
      null,
    );
  }

  private failing(checks: Strk20CompatibilityCheck[]) {
    return checks.filter((check) => !check.ok).map((check) => check.name);
  }

  async run(): Promise<void> {
    this.tickCount += 1;
    if (this.tickCount % 10 === 1 || this.compatible !== true) {
      const [report, health] = await Promise.all([
        this.compatibility.report(),
        this.agent.health().catch(() => null),
      ]);
      const failing = [
        ...this.failing(report.checks),
        ...(health === null ? ['agent.reachable'] : []),
        ...(health !== null && health.status !== 'ok' ? ['agent.status'] : []),
        ...(health !== null && health.compatible === false ? this.failing(health.checks).map((name) => `agent.${name}`) : []),
      ];
      const compatible = report.compatible && failing.length === 0;
      if (compatible !== this.compatible) {
        if (compatible) this.log.info({ blockNumber: report.blockNumber }, 'strk20 runtime compatible');
        else this.log.error({ failing, blockNumber: report.blockNumber }, 'strk20 runtime pin mismatch');
      }
      this.compatible = compatible;
    }
    if (!this.compatible) return;
    const shielded = await this.autoShield.run((intent) => this.agent.prepare(intent));
    const reconciled = await this.agent.reconcile();
    const discovered = await this.discoverNotes();
    if (shielded.prepared > 0 || shielded.skipped > 0 || reconciled.settled > 0 ||
        reconciled.superseded > 0 || reconciled.failed > 0 || discovered > 0) {
      this.log.info({ ...shielded, ...reconciled, discovered }, 'strk20 worker cycle');
    }
  }

  private async discoverNotes(): Promise<number> {
    const { rows } = await this.pool.query<{ account_id: string; owner_uid: string; max_pool_fee: string }>(
      `select distinct on (o.account_id) o.account_id, a.owner_uid, o.max_pool_fee::text
       from starknet.strk20_operations o
       join starknet.accounts a on a.id = o.account_id and a.status = 'ACTIVE' and not a.frozen
       left join starknet.strk20_note_snapshots s on s.account_id = o.account_id
       where o.state in ('SUBMITTED', 'SUBMISSION_UNKNOWN', 'RECONCILED')
         and o.updated_at > now() - interval '30 minutes'
         and (s.account_id is null or s.checked_at < o.updated_at)
       order by o.account_id, o.updated_at desc
       limit 20`,
    );
    let refreshed = 0;
    for (const row of rows) {
      const done = await this.agent
        .refresh(row.account_id, row.owner_uid, BigInt(row.max_pool_fee))
        .then(() => true, () => false);
      if (done) refreshed += 1;
    }
    return refreshed;
  }
}
