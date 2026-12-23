import type { Logger } from 'pino';
import type { Pool } from 'pg';
import {
  RpcStarknetClient,
  Strk20AgentClient,
  Strk20AutoShield,
  Strk20CompatibilityMonitor,
  Strk20NoteIndexer,
  strk20Pool,
  type Strk20CompatibilityCheck,
} from '@obiba/starknet-service';
import { PgIndexStore, syncChainIndex } from '@obiba/intents';

export interface Strk20LoopConfig {
  agentUrl: string;
  agentToken: string;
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
  readonly autoShield: Strk20AutoShield;
  readonly compatibility: Strk20CompatibilityMonitor;
  readonly noteIndexer: Strk20NoteIndexer;
  private readonly indexStore: PgIndexStore;
  private compatible: boolean | null = null;
  private tickCount = 0;

  constructor(private readonly pool: Pool, cfg: Strk20LoopConfig, private readonly log: Logger) {
    this.agent = new Strk20AgentClient(cfg.agentUrl, cfg.agentToken);
    this.autoShield = new Strk20AutoShield(pool);
    this.indexStore = new PgIndexStore(pool);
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
    const discovered = await this.discoverNotes();
    if (shielded.prepared > 0 || shielded.skipped > 0 || reconciled.settled > 0 ||
        reconciled.superseded > 0 || reconciled.failed > 0 || discovered > 0 || indexed > 0) {
      this.log.info({ ...shielded, ...reconciled, discovered, indexed }, 'strk20 worker cycle');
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
    await this.releaseRevokedKeys();
    const unlocked = await this.unlockedAccounts(rows.map((row) => row.account_id));
    const queue = [...rows, ...unlocked.filter((row) => !rows.some((seen) => seen.account_id === row.account_id))];
    let refreshed = 0;
    for (const row of queue) {
      const done = await this.agent
        .refresh(row.account_id, row.owner_uid, BigInt(row.max_pool_fee))
        .then(() => true, () => false);
      if (done) refreshed += 1;
    }
    return refreshed;
  }

  private async releaseRevokedKeys(): Promise<void> {
    const sealed = await this.agent.sealedViewingKeys().then((r) => r.keys, () => []);
    if (sealed.length === 0) return;
    const addresses = sealed.map((key) => key.accountAddress);
    const { rows } = await this.pool.query<{ smart_account_address: string }>(
      `select a.smart_account_address from starknet.accounts a
       where a.smart_account_address = any($1::text[]) and a.status = 'ACTIVE' and not a.frozen`,
      [addresses],
    );
    const live = new Set(rows.map((row) => row.smart_account_address.toLowerCase()));
    for (const address of addresses) {
      if (live.has(address.toLowerCase())) continue;
      await this.agent.releaseViewingKey(address).catch(() => undefined);
      this.log.info({ event: 'strk20.key.revoked' }, 'strk20 viewing key released');
    }
  }

  private async unlockedAccounts(
    skip: readonly string[],
  ): Promise<Array<{ account_id: string; owner_uid: string; max_pool_fee: string }>> {
    const sealed = await this.agent.sealedViewingKeys().then((r) => r.keys, () => []);
    if (sealed.length === 0) return [];
    const addresses = sealed.map((key) => key.accountAddress);
    const { rows } = await this.pool.query<{ account_id: string; owner_uid: string; max_pool_fee: string }>(
      `select a.id as account_id, a.owner_uid, coalesce(max(o.max_pool_fee)::text, '0') as max_pool_fee
       from starknet.accounts a
       left join starknet.strk20_operations o on o.account_id = a.id
       left join starknet.strk20_note_snapshots s on s.account_id = a.id
       where a.status = 'ACTIVE' and not a.frozen and a.account_class = 'PERSONAL'
         and a.smart_account_address = any($1::text[])
         and not a.id = any($2::uuid[])
         and (s.account_id is null or s.checked_at < now() - interval '60 seconds')
       group by a.id, a.owner_uid
       limit 20`,
      [addresses, skip],
    );
    return rows;
  }
}
