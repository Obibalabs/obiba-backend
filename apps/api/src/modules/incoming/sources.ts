import type { Pool } from 'pg';
import type { StellarWallets, VerifiedCaller } from '@obiba/confidential';
import { withUserTx } from '@obiba/db';
import {
  incomingDepositPhase,
  type DepositRouteRegistry,
  type IncomingDeposit,
  type IncomingDepositFeed,
  type IncomingDepositOutcome,
  type IncomingDepositReason,
  type IncomingDepositScope,
  type IncomingDepositSource,
} from '@obiba/intents';
import { depositScanner } from '@obiba/starknet-service';
import type { StarknetBackendService } from '../starknet.service';
import { personalDepositAccount } from './starknet-accounts';

export const DEPOSIT_WATCH_SECONDS = 180;
const LIMIT = 20;

export interface StarknetNetwork {
  network: string;
  networkName: string;
}

export interface StellarNetwork {
  network: string;
  networkName: string;
}

const ROUTE_FAILURES: Record<string, IncomingDepositReason> = {
  wrong_asset: 'UNSUPPORTED_ASSET',
  reverted: 'TRANSACTION_FAILED',
  below_minimum: 'BELOW_MINIMUM',
};

const STARKNET_FAILURES: Record<string, IncomingDepositReason> = {
  TRANSACTION_REJECTED: 'TRANSACTION_FAILED',
  TRANSACTION_REVERTED: 'TRANSACTION_FAILED',
  TRANSACTION_DROPPED: 'TRANSACTION_DROPPED',
};

export function routeOutcome(state: string, reason: string | null): IncomingDepositOutcome {
  if (state === 'CREDITED') return { state: 'CREDITED' };
  if (state === 'CREDIT_FAILED') return { state: 'OPEN', held: true, reason: 'REVIEW' };
  if (state === 'REJECTED' || (state === 'UNATTRIBUTED' && reason === 'below_minimum')) {
    return { state: 'FAILED', reason: ROUTE_FAILURES[reason ?? ''] ?? 'NOT_MATCHED' };
  }
  return { state: 'OPEN' };
}

export function starknetOutcome(row: { status: string; failure_code: string | null; destination: string; savings_state: string | null }): IncomingDepositOutcome {
  if (row.status === 'FAILED') return { state: 'FAILED', reason: STARKNET_FAILURES[row.failure_code ?? ''] ?? 'NOT_MATCHED' };
  if (row.status !== 'COMPLETED') return { state: 'OPEN' };
  if (row.destination !== 'SAVINGS') return { state: 'CREDITED' };
  if (row.savings_state === 'RETURNED') return { state: 'FAILED', reason: 'RETURNED' };
  if (row.savings_state === 'ADDED') return { state: 'CREDITED' };
  return row.savings_state === 'WAITING' ? { state: 'OPEN', reason: 'APPROVAL' } : { state: 'OPEN' };
}

export function stellarWalletOutcome(row: { kind: string; state: string; autoRoute: boolean; routeState: string | null }): IncomingDepositOutcome | null {
  if (row.kind === 'other') return { state: 'FAILED', reason: 'UNSUPPORTED_ASSET' };
  if (row.kind === 'xlm') {
    if (!row.autoRoute) return null;
    if (row.routeState === 'routed') return { state: 'CREDITED' };
    if (row.routeState === 'refunded') return { state: 'FAILED', reason: 'RETURNED' };
    return { state: 'OPEN', reason: row.routeState === 'submitted' ? 'NETWORK' : 'DEVICE' };
  }
  if (row.state === 'shielded') return { state: 'CREDITED' };
  return { state: 'OPEN', reason: row.state === 'received' ? 'DEVICE' : 'NETWORK' };
}

export class RouteDepositSource implements IncomingDepositSource {
  readonly id = 'deposit_routes';

  constructor(private readonly pool: Pool, private readonly routes: DepositRouteRegistry, private readonly now: () => Date = () => new Date()) {}

  networks(scope: IncomingDepositScope) {
    return this.routes.forAccount(scope.kind, scope.privacy).map(({ spec }) => ({ chain: spec.chain, network: spec.network }));
  }

  async read(scope: IncomingDepositScope): Promise<IncomingDepositFeed> {
    return withUserTx(this.pool, scope.uid, async (c) => {
      const live = new Map<string, boolean>();
      const names = new Map<string, string>();
      const watching = [];
      for (const { spec } of this.routes.forAccount(scope.kind, scope.privacy)) {
        const ok = (await c.query<{ ok: boolean }>('select ops.deposit_route_live($1, $2) as ok', [spec.scanner, DEPOSIT_WATCH_SECONDS])).rows[0]?.ok === true;
        live.set(`${spec.adapter}:${spec.network}`, ok);
        names.set(spec.network, spec.networkName);
        watching.push({ chain: spec.chain, network: spec.network, live: ok });
      }
      const rows = (
        await c.query<{
          inbound_id: string; adapter: string; chain: string; network: string; state: string; reason: string | null; amount: string | null;
          asset_symbol: string; asset_decimals: number; tx_hash: string; detected_at: Date; credited_at: Date | null;
        }>('select * from ops.incoming_route_deposits($1, $2, $3)', [scope.kind, scope.account, LIMIT])
      ).rows;
      const deposits = rows.map((row): IncomingDeposit => {
        const outcome = routeOutcome(row.state, row.reason);
        const wrongAsset = outcome.state === 'FAILED' && outcome.reason === 'UNSUPPORTED_ASSET';
        return {
          id: `${row.chain}:${row.inbound_id}`,
          chain: row.chain,
          network: row.network,
          networkName: names.get(row.network) ?? row.network,
          assetSymbol: wrongAsset ? null : row.asset_symbol,
          assetDecimals: Number(row.asset_decimals),
          amount: wrongAsset ? null : row.amount,
          txHash: row.tx_hash,
          creditsTo: scope.kind === 'BUSINESS' ? 'TREASURY' : 'PUBLIC',
          ...incomingDepositPhase(outcome, row.detected_at, this.now(), { live: live.get(`${row.adapter}:${row.network}`) }),
          detectedAt: row.detected_at.toISOString(),
          completedAt: row.credited_at?.toISOString() ?? null,
        };
      });
      return { watching, deposits };
    });
  }
}

export class StarknetDepositSource implements IncomingDepositSource {
  readonly id = 'starknet_account';

  constructor(
    private readonly pool: Pool,
    private readonly starknet: StarknetBackendService,
    private readonly spec: StarknetNetwork,
    private readonly now: () => Date = () => new Date(),
  ) {}

  networks(scope: IncomingDepositScope) {
    return this.starknet.enabled && (scope.kind === 'PERSONAL' || scope.kind === 'BUSINESS')
      ? [{ chain: 'starknet', network: this.spec.network }]
      : [];
  }

  async read(scope: IncomingDepositScope): Promise<IncomingDepositFeed> {
    const config = this.starknet.config!;
    return withUserTx(this.pool, scope.uid, async (c) => {
      if (scope.kind === 'BUSINESS') {
        const rows = (
          await c.query<{
            id: string; status: string; failure_code: string | null; amount_units: string; tx_hash: string;
            detected_at: Date; completed_at: Date | null;
          }>('select * from ops.incoming_business_starknet_deposits($1, $2)', [scope.account, LIMIT])
        ).rows;
        return {
          watching: [{ chain: 'starknet', network: this.spec.network, live: true }],
          deposits: rows.map((row): IncomingDeposit => {
            const outcome = starknetOutcome({ status: row.status, failure_code: row.failure_code, destination: 'PUBLIC', savings_state: null });
            return {
              id: `starknet:${row.id}`,
              chain: 'starknet',
              network: this.spec.network,
              networkName: this.spec.networkName,
              assetSymbol: config.asset.symbol,
              assetDecimals: config.asset.decimals,
              amount: row.amount_units,
              txHash: row.tx_hash,
              creditsTo: 'TREASURY',
              ...incomingDepositPhase(outcome, row.detected_at, this.now(), { live: true }),
              detectedAt: row.detected_at.toISOString(),
              completedAt: outcome.state === 'CREDITED' ? row.completed_at?.toISOString() ?? null : null,
            };
          }),
        };
      }
      const account = await personalDepositAccount(this.starknet, scope.uid, c);
      if (!account) return { watching: [], deposits: [] };
      const live = (await c.query<{ ok: boolean }>('select ops.deposit_route_live($1, $2) as ok', [depositScanner(config.chainId), DEPOSIT_WATCH_SECONDS])).rows[0]?.ok === true;
      const rows = (
        await c.query<{
          id: string; status: string; failure_code: string | null; amount_units: string; tx_hash: string; destination: 'PUBLIC' | 'SAVINGS';
          savings_state: string | null; detected_at: Date; completed_at: Date | null;
        }>('select * from starknet.incoming_deposits($1, $2)', [account.id, LIMIT])
      ).rows;
      return {
        watching: [{ chain: 'starknet', network: this.spec.network, live }],
        deposits: rows.map((row): IncomingDeposit => {
          const outcome = starknetOutcome(row);
          return {
            id: `starknet:${row.id}`,
            chain: 'starknet',
            network: this.spec.network,
            networkName: this.spec.networkName,
            assetSymbol: config.asset.symbol,
            assetDecimals: config.asset.decimals,
            amount: row.amount_units,
            txHash: row.tx_hash,
            creditsTo: row.destination,
            ...incomingDepositPhase(outcome, row.detected_at, this.now(), { live }),
            detectedAt: row.detected_at.toISOString(),
            completedAt: outcome.state === 'CREDITED' ? row.completed_at?.toISOString() ?? null : null,
          };
        }),
      };
    });
  }
}

export class StellarWalletDepositSource implements IncomingDepositSource {
  readonly id = 'stellar_wallet';

  constructor(
    private readonly wallets: (() => Promise<StellarWallets>) | null,
    private readonly spec: StellarNetwork,
    private readonly now: () => Date = () => new Date(),
  ) {}

  networks(scope: IncomingDepositScope) {
    return this.wallets && scope.kind === 'PERSONAL' && scope.privacy === 'confidential' ? [{ chain: 'stellar', network: this.spec.network }] : [];
  }

  async read(scope: IncomingDepositScope): Promise<IncomingDepositFeed> {
    const caller: VerifiedCaller = { uid: scope.uid, email: null, emailVerified: true, authTime: Math.floor(this.now().getTime() / 1000) };
    const wallets = await this.wallets!();
    const live = await wallets.watching(caller, DEPOSIT_WATCH_SECONDS);
    const rows = await wallets.deposits(caller, LIMIT);
    return {
      watching: live === null ? [] : [{ chain: 'stellar', network: this.spec.network, live }],
      deposits: rows.flatMap((row): IncomingDeposit[] => {
        const outcome = stellarWalletOutcome(row);
        if (!outcome) return [];
        const detectedAt = new Date(row.closedAt * 1000);
        return [{
          id: `stellar:${row.id}`,
          chain: 'stellar',
          network: this.spec.network,
          networkName: this.spec.networkName,
          assetSymbol: row.kind === 'other' ? null : row.kind === 'xlm' ? 'XLM' : 'USDC',
          assetDecimals: 7,
          amount: row.kind === 'other' ? null : row.units,
          txHash: row.txHash,
          creditsTo: 'SAVINGS',
          ...incomingDepositPhase(outcome, detectedAt, this.now(), { live: live ?? undefined }),
          detectedAt: detectedAt.toISOString(),
          completedAt: null,
        }];
      }),
    };
  }
}
