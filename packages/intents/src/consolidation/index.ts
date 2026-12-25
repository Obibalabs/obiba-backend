import { SettlementError, type RouteQuoteInput, type RouteQuoteResult } from '../settlement';

export interface ConsolidationNetwork {
  sourceNetwork: string;
  destinationNetwork: string;
  sourceDomain: number;
  destinationDomain: number;
  issuer: string;
  tokenMessenger: string;
  messageTransmitter: string;
  attestationUrl: string;
  nativeAssetId: string | null;
}

export const CONSOLIDATION_NETWORKS: Record<'testnet' | 'mainnet', ConsolidationNetwork> = {
  testnet: {
    sourceNetwork: 'stellar-testnet', destinationNetwork: 'starknet-sepolia', sourceDomain: 27, destinationDomain: 25,
    issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    tokenMessenger: 'CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP',
    messageTransmitter: '0x04db7926c64f1f32a840f3fa95cb551f3801a3600bae87af87807a54dce12fe8',
    attestationUrl: 'https://iris-api-sandbox.circle.com', nativeAssetId: 'nep141:stellar.tp-omft.testnet',
  },
  mainnet: {
    sourceNetwork: 'stellar-mainnet', destinationNetwork: 'starknet', sourceDomain: 27, destinationDomain: 25,
    issuer: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
    tokenMessenger: 'CAE2G5Z77UP7GYPYGFOWFGW7C7J6I4YP2AFGSADRKQY62SYUFLPNFTXL',
    messageTransmitter: '0x02ebb5777b6dd8b26ea11d68fdf1d2c85cd2099335328be845a28c77a8aef183',
    attestationUrl: 'https://iris-api.circle.com', nativeAssetId: null,
  },
};

export const FAST_FINALITY = 1000;
const MARGIN_BPS = 200n;
const MOVE_SECONDS = 45;
const SWAP_SECONDS = 45;

export type Fetch = typeof fetch;
type Router = { quoteRoute(input: RouteQuoteInput): Promise<RouteQuoteResult> };

async function readJson(fetchImpl: Fetch, url: string): Promise<{ status: number; body: unknown }> {
  const res = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000), redirect: 'error' });
  if (res.status === 404) return { status: 404, body: null };
  if (!res.ok) throw new SettlementError('QUOTE_UNAVAILABLE', 'Transfer service is unavailable.');
  return { status: res.status, body: await res.json() };
}

export async function transferIsFree(net: ConsolidationNetwork, fetchImpl: Fetch = fetch): Promise<boolean> {
  const { body } = await readJson(fetchImpl, `${net.attestationUrl}/v2/burn/USDC/fees/${net.sourceDomain}/${net.destinationDomain}`);
  if (!Array.isArray(body) || body.length === 0) return false;
  return body.some((tier: { finalityThreshold?: unknown; minimumFee?: unknown }) => tier.finalityThreshold === FAST_FINALITY && tier.minimumFee === 0);
}

function stroops(raw: unknown): bigint | null {
  const match = typeof raw === 'string' ? /^(\d{1,12})(?:\.(\d{1,7}))?$/.exec(raw) : null;
  return match ? BigInt(match[1]!) * 10_000_000n + BigInt((match[2] ?? '').padEnd(7, '0')) : null;
}

export async function nativeNeeded(net: ConsolidationNetwork, horizonUrl: string, units: bigint, fetchImpl: Fetch = fetch): Promise<bigint | null> {
  const amount = `${units / 1_000_000n}.${(units % 1_000_000n).toString().padStart(6, '0')}0`;
  const { body } = await readJson(fetchImpl, `${horizonUrl.replace(/\/+$/, '')}/paths/strict-receive?source_assets=native&destination_asset_type=credit_alphanum4&destination_asset_code=USDC&destination_asset_issuer=${net.issuer}&destination_amount=${amount}`);
  const records = (body as { _embedded?: { records?: Array<{ source_amount?: string; path?: unknown[] }> } } | null)?._embedded?.records ?? [];
  const direct = records.filter((r) => r.path?.length === 0).map((r) => stroops(r.source_amount)).filter((v): v is bigint => v !== null && v > 0n);
  return direct.length ? direct.reduce((a, b) => (a < b ? a : b)) : null;
}

export const withMargin = (stroopsNeeded: bigint): bigint => (stroopsNeeded * (10_000n + MARGIN_BPS)) / 10_000n + 1n;

const EXCHANGE_NATIVE_PER_UNIT = 2n;

export async function exchangeBudget(net: ConsolidationNetwork, horizonUrl: string, units: bigint, fetchImpl: Fetch = fetch): Promise<bigint | null> {
  const needed = await nativeNeeded(net, horizonUrl, units, fetchImpl);
  if (needed === null) return null;
  const budget = withMargin(needed);
  return budget <= units * 10n * EXCHANGE_NATIVE_PER_UNIT ? budget : null;
}

export interface ConsolidationQuote {
  units: string;
  etaSeconds: number;
  swap: RouteQuoteResult | null;
}

export class ConsolidationQuoter {
  constructor(
    readonly net: ConsolidationNetwork,
    private readonly router: Router,
    private readonly options: { horizonUrl: string; heldIssuer: string; heldAssetId: string | null; fetchImpl?: Fetch; now?: () => number },
  ) {}

  get swaps(): boolean {
    return this.options.heldIssuer !== this.net.issuer;
  }

  async quote(units: bigint, account: string, dry: boolean): Promise<ConsolidationQuote> {
    const unavailable = () => new SettlementError('QUOTE_UNAVAILABLE', 'This transfer is not available right now.');
    if (units <= 0n) throw unavailable();
    if (!this.swaps) {
      if (!(await transferIsFree(this.net, this.options.fetchImpl))) throw unavailable();
      return { units: units.toString(), etaSeconds: MOVE_SECONDS, swap: null };
    }
    if (!this.net.nativeAssetId || !this.options.heldAssetId) throw unavailable();
    const [free, needed, swap] = await Promise.all([
      transferIsFree(this.net, this.options.fetchImpl),
      nativeNeeded(this.net, this.options.horizonUrl, units, this.options.fetchImpl),
      this.router.quoteRoute({
        dry, originAssetId: this.options.heldAssetId, destinationAssetId: this.net.nativeAssetId, amount: (units * 10n).toString(),
        refundAddress: account, recipientAddress: account, depositMode: 'MEMO', slippageBps: 100,
        deadlineIso: new Date((this.options.now ?? Date.now)() + 3_600_000).toISOString(),
      }),
    ]);
    if (!free || needed === null || !/^[1-9]\d*$/.test(swap.minAmountOut) || BigInt(swap.minAmountOut) < withMargin(needed)) throw unavailable();
    return { units: units.toString(), etaSeconds: MOVE_SECONDS + SWAP_SECONDS, swap };
  }
}

export interface AttestedTransfer {
  message: string;
  attestation: string;
  nonce: bigint;
}

export interface TransferCheck {
  units: bigint;
  recipient: string;
}

export function readTransferMessage(net: ConsolidationNetwork, message: string, check: TransferCheck): { nonce: bigint } | null {
  if (!/^0x[0-9a-f]+$/i.test(message) || message.length !== 2 + 376 * 2) return null;
  const at = (from: number, to: number) => BigInt('0x' + message.slice(2 + from * 2, 2 + to * 2));
  const valid = at(0, 4) === 1n && at(4, 8) === BigInt(net.sourceDomain) && at(8, 12) === BigInt(net.destinationDomain) && at(108, 140) === 0n &&
    at(148, 152) === 1n && at(184, 216) === BigInt(check.recipient) && at(216, 248) === check.units && at(312, 344) === 0n;
  const nonce = at(12, 44);
  return valid && nonce > 0n ? { nonce } : null;
}

export async function attestedTransfer(net: ConsolidationNetwork, burnTx: string, check: TransferCheck, fetchImpl: Fetch = fetch): Promise<AttestedTransfer | null> {
  const { body } = await readJson(fetchImpl, `${net.attestationUrl}/v2/messages/${net.sourceDomain}?transactionHash=${burnTx}`);
  const messages = (body as { messages?: Array<{ status?: string; message?: string; attestation?: string }> } | null)?.messages ?? [];
  if (messages.length === 0) return null;
  if (messages.length !== 1) throw new SettlementError('VERIFICATION_FAILED', 'Unexpected transfer message.');
  const found = messages[0]!;
  if (found.status !== 'complete' || !found.message || !/^0x[0-9a-f]{130,}$/i.test(found.attestation ?? '')) return null;
  const read = readTransferMessage(net, found.message, check);
  if (!read) throw new SettlementError('VERIFICATION_FAILED', 'Transfer message does not match.');
  return { message: found.message, attestation: found.attestation!, nonce: read.nonce };
}

export function byteArrayCalldata(hex: string): string[] {
  const raw = hex.replace(/^0x/, '');
  const words: string[] = [];
  let at = 0;
  for (; at + 62 <= raw.length; at += 62) words.push('0x' + raw.slice(at, at + 62));
  const rest = raw.slice(at);
  return ['0x' + words.length.toString(16), ...words, rest ? '0x' + rest : '0x0', '0x' + (rest.length / 2).toString(16)];
}
