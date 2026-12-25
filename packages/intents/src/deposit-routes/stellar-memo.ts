import { parseStellarStroops, stellarOk } from '../index';
import type { DepositRouteAdapter, DepositRouteSpec, DetectedInbound, InboundScan, InboundVerification } from './types';

export interface StellarMemoRouteConfig {
  horizonUrl: string;
  network: 'stellar-testnet' | 'stellar';
  passphrase: string;
  destination: string;
  usdcIssuer: string;
  minUnits?: bigint;
  fetchImpl?: typeof fetch;
}

interface HorizonPayment {
  type: string;
  to?: string;
  paging_token: string;
  transaction_hash: string;
  transaction_successful?: boolean;
  amount?: string;
  asset_type?: string;
  asset_code?: string;
  asset_issuer?: string;
  transaction?: { memo_type?: string; memo?: string };
}

interface HorizonTxRecord {
  successful?: boolean;
  ledger?: number;
  memo_type?: string;
  memo?: string;
  source_account?: string;
}

interface HorizonOpRecord {
  type: string;
  to?: string;
  from?: string;
  amount?: string;
  asset_type?: string;
  asset_code?: string;
  asset_issuer?: string;
  transaction_successful?: boolean;
}

const NETWORK_CHECK_TTL_MS = 300_000;
const PAYMENT_TYPES = new Set(['payment', 'path_payment_strict_receive', 'path_payment_strict_send']);

export const STELLAR_PASSPHRASES = {
  'stellar-testnet': 'Test SDF Network ; September 2015',
  stellar: 'Public Global Stellar Network ; September 2015',
} as const;

export class StellarMemoDepositAdapter implements DepositRouteAdapter {
  readonly spec: DepositRouteSpec;
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;
  private networkCheckedAt = 0;

  constructor(private readonly config: StellarMemoRouteConfig) {
    if (!stellarOk(config.destination)) throw new Error('invalid Stellar deposit destination');
    if (!stellarOk(config.usdcIssuer)) throw new Error('invalid Stellar USDC issuer');
    this.base = config.horizonUrl.replace(/\/+$/, '');
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.spec = {
      adapter: 'stellar_memo',
      chain: 'stellar',
      network: config.network,
      networkName: config.network === 'stellar' ? 'Stellar' : 'Stellar Testnet',
      chainId: null,
      asset: { id: `USDC:${config.usdcIssuer}`, symbol: 'USDC', issuer: config.usdcIssuer, decimals: 7 },
      destination: config.destination,
      attribution: 'MEMO',
      referenceType: 'id',
      minUnits: config.minUnits ?? 1_000_000n,
      confirmations: 1,
      accountKinds: ['PERSONAL', 'BUSINESS'],
      privacy: 'public',
      scanner: `stellar_memo:${config.network}:${config.destination}`,
    };
  }

  private async get<T>(path: string): Promise<{ status: number; body: T | null }> {
    const res = await this.fetchImpl(`${this.base}${path}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000), redirect: 'error' });
    if (!res.ok) return { status: res.status, body: null };
    return { status: res.status, body: (await res.json()) as T };
  }

  async checkNetwork(): Promise<boolean> {
    if (Date.now() - this.networkCheckedAt < NETWORK_CHECK_TTL_MS) return true;
    try {
      const r = await this.get<{ network_passphrase?: string }>('/');
      const matches = r.body?.network_passphrase === this.config.passphrase;
      if (matches) this.networkCheckedAt = Date.now();
      return matches;
    } catch {
      return false;
    }
  }

  async scan(cursor: string | null, limit: number): Promise<InboundScan> {
    const dest = encodeURIComponent(this.config.destination);
    if (!cursor) {
      const head = await this.get<{ _embedded?: { records?: HorizonPayment[] } }>(`/accounts/${dest}/payments?order=desc&limit=1`);
      if (!head.body) throw new Error(`horizon_${head.status}`);
      return { items: [], cursor: head.body._embedded?.records?.[0]?.paging_token ?? '0' };
    }
    const size = Math.min(Math.max(limit, 1), 200);
    const page = await this.get<{ _embedded?: { records?: HorizonPayment[] } }>(
      `/accounts/${dest}/payments?order=asc&join=transactions&limit=${size}&cursor=${encodeURIComponent(cursor)}`,
    );
    if (!page.body) throw new Error(`horizon_${page.status}`);
    const records = page.body._embedded?.records ?? [];
    const items = new Map<string, DetectedInbound>();
    for (const r of records) {
      if (r.transaction_successful === false || !PAYMENT_TYPES.has(r.type) || r.to !== this.config.destination) continue;
      if (!/^[0-9a-f]{64}$/i.test(r.transaction_hash)) continue;
      const txHash = r.transaction_hash.toLowerCase();
      const usdc = r.asset_type !== 'native' && r.asset_code === 'USDC' && r.asset_issuer === this.config.usdcIssuer;
      const paid = usdc ? parseStellarStroops(r.amount) : null;
      const prior = items.get(txHash);
      if (prior) {
        if (paid !== null) prior.amount = (prior.amount ?? 0n) + paid;
        continue;
      }
      items.set(txHash, { txHash, logIndex: 0, amount: paid, ...normalizeStellarMemo(r.transaction?.memo_type, r.transaction?.memo) });
    }
    return { items: [...items.values()], cursor: records.length ? records[records.length - 1]!.paging_token : cursor };
  }

  async verify(txHash: string): Promise<InboundVerification> {
    if (!/^[0-9a-f]{64}$/i.test(txHash)) return { ok: false, final: true, reason: 'not_found' };
    let tx: HorizonTxRecord;
    let ops: HorizonOpRecord[];
    try {
      const t = await this.get<HorizonTxRecord>(`/transactions/${txHash}`);
      if (t.status === 404) return { ok: false, final: false, reason: 'not_found' };
      if (!t.body) return { ok: false, final: false, reason: 'rpc' };
      tx = t.body;
      if (tx.successful === false) return { ok: false, final: true, reason: 'reverted' };
      const o = await this.get<{ _embedded?: { records?: HorizonOpRecord[] } }>(`/transactions/${txHash}/operations?limit=200`);
      if (!o.body) return { ok: false, final: false, reason: 'rpc' };
      ops = o.body._embedded?.records ?? [];
    } catch {
      return { ok: false, final: false, reason: 'rpc' };
    }
    const toUs = ops.filter((op) => op.transaction_successful !== false && PAYMENT_TYPES.has(op.type) && op.to === this.config.destination);
    if (toUs.length === 0) return { ok: false, final: true, reason: 'no_payment' };
    const usdc = toUs.filter((op) => op.asset_type !== 'native' && op.asset_code === 'USDC' && op.asset_issuer === this.config.usdcIssuer);
    if (usdc.length === 0) return { ok: false, final: true, reason: 'wrong_asset' };
    let amount = 0n;
    for (const op of usdc) {
      const v = parseStellarStroops(op.amount);
      if (v === null) return { ok: false, final: true, reason: 'wrong_asset' };
      amount += v;
    }
    const sources = [...new Set(usdc.map((op) => op.from).filter((x): x is string => !!x))];
    return {
      ok: true,
      amount,
      assetId: this.spec.asset.id,
      issuer: this.config.usdcIssuer,
      ...normalizeStellarMemo(tx.memo_type, tx.memo),
      ledger: BigInt(tx.ledger ?? 0),
      source: sources.length === 1 ? sources[0]! : (tx.source_account ?? null),
    };
  }
}

export function normalizeStellarMemo(type: string | undefined, memo: string | undefined): { reference: string | null; referenceType: string | null } {
  if (!type || type === 'none' || memo === undefined || memo === null) return { reference: null, referenceType: null };
  const raw = String(memo).trim();
  if (type === 'id') return /^\d{1,20}$/.test(raw) ? { reference: raw.replace(/^0+(?=\d)/, ''), referenceType: 'id' } : { reference: null, referenceType: 'id' };
  if (type === 'text' && /^\d{1,20}$/.test(raw)) return { reference: raw.replace(/^0+(?=\d)/, ''), referenceType: 'text' };
  return { reference: raw.slice(0, 64) || null, referenceType: type.slice(0, 16) };
}
