import type { Logger } from 'pino';
import type { Pool } from 'pg';
import {
  RpcStarknetClient,
  Strk20AgentClient,
  Strk20AutoShield,
  Strk20CompatibilityMonitor,
  Strk20NoteIndexer,
  createStrk20ApprovalStore,
  pendingStrk20Discovery,
  pendingStrk20Receipts,
  readStrk20BalanceSnapshot,
  releaseStrk20Scan,
  revokeStrk20OrphanKeys,
  writeStrk20BalanceSnapshot,
  strk20Pool,
  type Strk20CompatibilityCheck,
} from '@obiba/starknet-service';
import { PgIndexStore, syncChainIndex } from '@obiba/intents';
import type { Strk20ApprovalStore } from '@obiba/starknet-service';
import { publishUserEvents, type EventPublisher } from '@obiba/domain';

export interface Strk20LoopConfig {
  agentUrl: string;
  agentToken: string;
  discoveryAgentUrl?: string | null;
  discoveryAgentToken?: string | null;
  rpcUrl: string;
  witnessRpcUrl: string;
  proverUrl: string;
  poolAddress: string;
  poolClassHash: string;
  poolStartBlock: number;
  proverRelease: string;
  proverGitSha: string;
  proverCircuitRevision: string;
}

export class Strk20WorkerLoop {
  readonly agent: Strk20AgentClient;
  readonly discoveryAgent: Strk20AgentClient;
  readonly autoShield: Strk20AutoShield;
  readonly compatibility: Strk20CompatibilityMonitor;
  readonly noteIndexer: Strk20NoteIndexer;
  private readonly indexStore: PgIndexStore;
  private readonly approvals: Strk20ApprovalStore;
  private compatible: boolean | null = null;
  private tickCount = 0;
  private lastFailures = '';
  private readonly discoveryBatch = 50;
  private readonly discoveryLanes = 4;

  constructor(
    private readonly pool: Pool,
    cfg: Strk20LoopConfig,
    private readonly log: Logger,
    private readonly publisher: EventPublisher | null = null,
  ) {
    this.agent = new Strk20AgentClient(cfg.agentUrl, cfg.agentToken);
    this.discoveryAgent = cfg.discoveryAgentUrl
      ? new Strk20AgentClient(cfg.discoveryAgentUrl, cfg.discoveryAgentToken ?? cfg.agentToken)
      : this.agent;
    this.autoShield = new Strk20AutoShield(pool);
    this.indexStore = new PgIndexStore(pool);
    this.approvals = createStrk20ApprovalStore(pool);
    this.noteIndexer = new Strk20NoteIndexer(
      new RpcStarknetClient(cfg.rpcUrl),
      new RpcStarknetClient(cfg.witnessRpcUrl),
      strk20Pool(cfg.poolAddress, cfg.poolClassHash),
      cfg.poolStartBlock,
    );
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
    const indexed = await this.indexNotes();
    const shielded = await this.autoShield.run((intent) => this.agent.prepare(intent));
    const reconciled = await this.agent.reconcile();
    const discovered = await this.discoverNotes() + await this.readReceipts();
    const expired = await this.approvals.expire().catch(() => 0);
    const failures = JSON.stringify(reconciled.failures ?? reconciled.failed);
    const failuresChanged = failures !== this.lastFailures && (reconciled.failed > 0 || this.lastFailures !== '');
    this.lastFailures = failures;
    if (shielded.prepared > 0 || shielded.skipped > 0 || reconciled.settled > 0 ||
        reconciled.superseded > 0 || failuresChanged || discovered > 0 || indexed > 0 || expired > 0) {
      this.log.info({ ...shielded, ...reconciled, discovered, indexed, expired }, 'strk20 worker cycle');
    }
  }

  private async indexNotes(): Promise<number> {
    try {
      const result = await syncChainIndex(this.noteIndexer, this.indexStore, { batchBlocks: 2_000, maxBatches: 8 });
      if (result.rewound > 0) this.log.warn({ rewound: result.rewound, stream: result.stream }, 'strk20 note index rewound');
      return result.ingested;
    } catch (error) {
      this.log.error({ err: error }, 'strk20 note index unavailable');
      return 0;
    }
  }

  private async discoverNotes(): Promise<number> {
    for (const address of await revokeStrk20OrphanKeys(this.pool)) {
      await Promise.all([
        this.agent.releaseViewingKey(address).catch(() => undefined),
        this.discoveryAgent === this.agent
          ? Promise.resolve(undefined)
          : this.discoveryAgent.releaseViewingKey(address).catch(() => undefined),
      ]);
      this.log.info({ event: 'strk20.key.revoked' }, 'strk20 viewing key released');
    }
    const queue = await pendingStrk20Discovery(this.pool, { limit: this.discoveryBatch });
    let refreshed = 0;
    const lanes = Array.from({ length: Math.min(this.discoveryLanes, queue.length) }, async () => {
      for (let target = queue.shift(); target !== undefined; target = queue.shift()) {
        const done = await this.discoveryAgent
          .refresh(target.accountId, target.ownerUid, target.maxPoolFee)
          .then(() => true, () => false);
        if (done) {
          refreshed += 1;
          await this.publishBalance(target.accountId);
        }
        await releaseStrk20Scan(this.pool, target.accountId).catch(() => undefined);
      }
    });
    await Promise.all(lanes);
    return refreshed;
  }

  private async readReceipts(): Promise<number> {
    const held = await this.agent.sealedViewingKeys().then(({ keys }) => keys.map((key) => key.accountAddress), () => []);
    const queue = await pendingStrk20Receipts(this.pool, held, { limit: this.discoveryBatch });
    let read = 0;
    for (const target of queue) {
      const done = await this.agent.refresh(target.accountId, target.ownerUid, target.maxPoolFee).then(() => true, () => false);
      await releaseStrk20Scan(this.pool, target.accountId).catch(() => undefined);
      if (!done) continue;
      read += 1;
      if (this.publisher === null) continue;
      await publishUserEvents(this.publisher, [
        { uid: target.ownerUid, kind: 'balance', id: target.accountId, status: 'SAVINGS' },
      ]).catch(() => undefined);
    }
    return read;
  }

  private async publishBalance(accountId: string): Promise<void> {
    const snapshot = await readStrk20BalanceSnapshot(this.pool, accountId).catch(() => null);
    if (snapshot === null) return;
    const { changed } = await writeStrk20BalanceSnapshot(this.pool, snapshot).catch(() => ({ changed: false }));
    if (!changed || this.publisher === null) return;
    await publishUserEvents(this.publisher, [
      { uid: snapshot.ownerUid, kind: 'balance', id: snapshot.accountId, status: 'SAVINGS' },
    ]).catch(() => undefined);
  }
}
