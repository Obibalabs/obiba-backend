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

  constructor(pool: Pool, cfg: Strk20LoopConfig, private readonly log: Logger) {
    this.agent = new Strk20AgentClient(cfg.agentUrl, cfg.agentToken);
    this.autoShield = new Strk20AutoShield(pool);
    this.compatibility = new Strk20CompatibilityMonitor(
      new RpcStarknetClient(cfg.rpcUrl),
      new RpcStarknetClient(cfg.witnessRpcUrl),
      cfg.proverUrl,
      { release: cfg.proverRelease, gitSha: cfg.proverGitSha, circuitRevision: cfg.proverCircuitRevision },
      strk20Pool(cfg.poolAddress, cfg.poolClassHash),
    );
  }

  private failing(checks: Strk20CompatibilityCheck[]) {
    return checks.filter((check) => !check.ok).map((check) => check.name);
  }

  async run(): Promise<void> {
    this.tickCount += 1;
    if (this.tickCount % 10 === 1 || this.compatible !== true) {
      const report = await this.compatibility.report();
      if (report.compatible !== this.compatible) {
        const failing = this.failing(report.checks);
        if (report.compatible) this.log.info({ blockNumber: report.blockNumber }, 'strk20 runtime compatible');
        else this.log.error({ failing, blockNumber: report.blockNumber }, 'strk20 runtime pin mismatch');
      }
      this.compatible = report.compatible;
    }
    if (!this.compatible) return;
    const shielded = await this.autoShield.run((intent) => this.agent.prepare(intent));
    const reconciled = await this.agent.reconcile();
    if (shielded.prepared > 0 || shielded.skipped > 0 || reconciled.settled > 0 ||
        reconciled.superseded > 0 || reconciled.failed > 0) {
      this.log.info({ ...shielded, ...reconciled }, 'strk20 worker cycle');
    }
  }
}
