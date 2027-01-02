import { quoteHash, verifyQuoteSignature } from '@defuse-protocol/one-click-sdk-typescript';

export { quoteHash };
import { keccak_256 } from '@noble/hashes/sha3';
import { base58 } from '@scure/base';
import { createHash } from 'node:crypto';
import type { states } from '@obiba/domain';
import {
  BNB_USDT_ASSET_ID,
  BNB_USDT_DEPRECATED_ASSET_ID,
  type AuthenticateResponse,
  type ConfidentialBalancesResponse,
  type ConfidentialityMode,
  type GenerateIntentResponse,
  type GenerateSwapTransferIntentRequest,
  type MultiPayload,
  type QuoteDepositType,
  type QuoteRecipientType,
  type RefreshResponse,
  type SubmitIntentResponse,
  type SubmitSwapTransferIntentRequest, PRIVATE_USDC_ASSET_ID, findBnbConfidentialOrigin } from './confidential';

export * from './confidential';

export type OriginChain = 'tron' | 'evm' | 'solana' | 'near' | 'stellar' | 'starknet' | 'sui' | 'btc' | 'xrp' | 'zec';

export interface OriginAsset {
  key: string;
  label: string;
  chain: OriginChain;
  network: string;
  networkName?: string;
  blockchain?: string;
  assetId: string;
  signedAssetIds: string[];
  decimals: number;
  minUsd: number;
  chainId?: number;
  token?: string;
  issuer?: string;
  symbol?: string;
  priceUsd?: number;
  depositMode?: 'SIMPLE' | 'MEMO';
  native?: boolean;
}

export interface OneClickToken {
  assetId: string;
  decimals: number;
  blockchain: string;
  symbol: string;
  price?: number;
  priceUpdatedAt?: string;
  contractAddress?: string | null;
  coingeckoId?: string;
}

export type DepositNetworkSet = 'mainnet' | 'tidepool' | 'none';

export const ONECLICK_OFFICIAL_URL = 'https://1click.chaindefuser.com';
export const TIDEPOOL_URL = 'https://www.usetidepool.tech';
export const TIDEPOOL_QUOTE_KEY = 'ed25519:U1Mu4u1nHnHmgABpCkfDGXt2FZj8k29UGqhkMAu4iWY';
export const TIDEPOOL_NEAR_USDC = 'usdc.tidepool-sandbox.testnet';

export const MAINNET_ORIGINS: OriginAsset[] = [
  { key: 'USDT_TRON', label: 'USDT on Tron', chain: 'tron', network: 'tron', assetId: 'nep141:tron-d28a265909efecdcee7c5028585214ea0b96f015.omft.near', signedAssetIds: ['nep141:tron-d28a265909efecdcee7c5028585214ea0b96f015.omft.near'], decimals: 6, minUsd: 5 },
  { key: 'USDT_BSC', label: 'USDT on BNB Chain', chain: 'evm', network: 'bsc', assetId: BNB_USDT_ASSET_ID, signedAssetIds: [BNB_USDT_ASSET_ID, BNB_USDT_DEPRECATED_ASSET_ID], decimals: 18, minUsd: 5 },
  { key: 'USDC_ETH', label: 'USDC on Ethereum', chain: 'evm', network: 'ethereum', chainId: 1, token: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', symbol: 'USDC', assetId: 'nep141:eth-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48.omft.near', signedAssetIds: ['nep141:eth-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48.omft.near'], decimals: 6, minUsd: 10 },
  { key: 'USDC_BASE', label: 'USDC on Base', chain: 'evm', network: 'base', chainId: 8453, token: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', symbol: 'USDC', assetId: 'nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near', signedAssetIds: ['nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near'], decimals: 6, minUsd: 2 },
  { key: 'USDC_ARB', label: 'USDC on Arbitrum', chain: 'evm', network: 'arbitrum', chainId: 42161, token: '0xaf88d065e77c8cc2239327c5edb3a432268e5831', symbol: 'USDC', assetId: 'nep141:arb-0xaf88d065e77c8cc2239327c5edb3a432268e5831.omft.near', signedAssetIds: ['nep141:arb-0xaf88d065e77c8cc2239327c5edb3a432268e5831.omft.near'], decimals: 6, minUsd: 2 },
  { key: 'SOL', label: 'SOL on Solana', chain: 'solana', network: 'solana', assetId: 'nep141:sol.omft.near', signedAssetIds: ['nep141:sol.omft.near'], decimals: 9, minUsd: 5 },
  { key: 'USDC_SOL', label: 'USDC on Solana', chain: 'solana', network: 'solana', assetId: 'nep141:sol-5ce3bf3a31af18be40ba30f721101b4341690186.omft.near', signedAssetIds: ['nep141:sol-5ce3bf3a31af18be40ba30f721101b4341690186.omft.near'], decimals: 6, minUsd: 2 },
  { key: 'USDC_STELLAR', label: 'USDC on Stellar', chain: 'stellar', network: 'stellar', issuer: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN', symbol: 'USDC', assetId: 'nep245:v2_1.omni.hot.tg:1100_111bzQBB65GxAPAVoxqmMcgYo5oS3txhqs1Uh1cgahKQUeTUq1TJu', signedAssetIds: ['nep245:v2_1.omni.hot.tg:1100_111bzQBB65GxAPAVoxqmMcgYo5oS3txhqs1Uh1cgahKQUeTUq1TJu'], decimals: 7, minUsd: 2, depositMode: 'MEMO' },
  { key: 'XLM_STELLAR', label: 'XLM on Stellar', chain: 'stellar', network: 'stellar', symbol: 'XLM', assetId: 'nep245:v2_1.omni.hot.tg:1100_111bzQBB5v7AhLyPMDwS8uJgQV24KaAPXtwyVWu2KXbbfQU6NXRCz', signedAssetIds: ['nep245:v2_1.omni.hot.tg:1100_111bzQBB5v7AhLyPMDwS8uJgQV24KaAPXtwyVWu2KXbbfQU6NXRCz'], decimals: 7, minUsd: 2, depositMode: 'MEMO', native: true },
  { key: 'STRK_STARKNET', label: 'STRK on Starknet', chain: 'starknet', network: 'starknet', symbol: 'STRK', assetId: 'nep141:starknet.omft.near', signedAssetIds: ['nep141:starknet.omft.near'], decimals: 18, minUsd: 5 },
];

export const PUBLIC_BALANCE_KEY = 'PUBLIC_BALANCE';

export interface SavingsRoute {
  key: string;
  chain: OriginAsset['chain'];
  assetId: string;
  signedAssetIds: string[];
  decimals: number;
  depositMode?: 'SIMPLE' | 'MEMO';
}

const PUBLIC_BALANCE_ROUTE: SavingsRoute = { key: PUBLIC_BALANCE_KEY, chain: 'near', assetId: PRIVATE_USDC_ASSET_ID, signedAssetIds: [PRIVATE_USDC_ASSET_ID], decimals: 6 };
const SAVINGS_ORIGIN_KEYS = new Set(['USDC_BASE', 'USDC_ARB', 'USDC_ETH', 'USDC_SOL', 'USDC_STELLAR', 'USDT_TRON']);

export function findSavingsRoute(key: string): SavingsRoute | null {
  if (key === PUBLIC_BALANCE_KEY) return PUBLIC_BALANCE_ROUTE;
  return findBnbConfidentialOrigin(key) ?? (SAVINGS_ORIGIN_KEYS.has(key) ? MAINNET_ORIGINS.find((o) => o.key === key) ?? null : null);
}

export const TIDEPOOL_ORIGINS: OriginAsset[] = [
  { key: 'USDC_ETH_SEPOLIA', label: 'Test USDC on Ethereum Sepolia', chain: 'evm', network: 'ethereum-sepolia', chainId: 11155111, token: '0x2e6ad9e6d59bb4585ea0e6762c3b637dde29dad2', symbol: 'USDC', assetId: 'nep141:eth-0x2e6ad9e6d59bb4585ea0e6762c3b637dde29dad2.tp-omft.testnet', signedAssetIds: ['nep141:eth-0x2e6ad9e6d59bb4585ea0e6762c3b637dde29dad2.tp-omft.testnet'], decimals: 6, minUsd: 1 },
  { key: 'USDC_BASE_SEPOLIA', label: 'Test USDC on Base Sepolia', chain: 'evm', network: 'base-sepolia', chainId: 84532, token: '0x38d81431b9f76d9699af7517040d5221d9dea252', symbol: 'USDC', assetId: 'nep141:base-0x38d81431b9f76d9699af7517040d5221d9dea252.tp-omft.testnet', signedAssetIds: ['nep141:base-0x38d81431b9f76d9699af7517040d5221d9dea252.tp-omft.testnet'], decimals: 6, minUsd: 1 },
  { key: 'USDC_ARB_SEPOLIA', label: 'Test USDC on Arbitrum Sepolia', chain: 'evm', network: 'arbitrum-sepolia', chainId: 421614, token: '0x38d81431b9f76d9699af7517040d5221d9dea252', symbol: 'USDC', assetId: 'nep141:arb-0x38d81431b9f76d9699af7517040d5221d9dea252.tp-omft.testnet', signedAssetIds: ['nep141:arb-0x38d81431b9f76d9699af7517040d5221d9dea252.tp-omft.testnet'], decimals: 6, minUsd: 1 },
];

export function originProblem(o: OriginAsset): string | null {
  if (!/^[A-Z0-9_]{2,32}$/.test(o.key)) return 'key';
  if (!/^[a-z0-9-]{2,32}$/.test(o.network ?? '')) return 'network';
  if (!o.assetId || !o.signedAssetIds?.length || !o.signedAssetIds.includes(o.assetId)) return 'assetId';
  if (!Number.isInteger(o.decimals) || o.decimals < 0 || o.decimals > 24) return 'decimals';
  if (!Number.isFinite(o.minUsd) || o.minUsd <= 0) return 'minUsd';
  if (o.chainId !== undefined || o.token !== undefined) {
    if (o.chain !== 'evm') return 'chainId';
    if (!Number.isSafeInteger(o.chainId) || o.chainId! <= 0) return 'chainId';
    if (o.token !== undefined) {
      if (!/^0x[0-9a-f]{40}$/.test(o.token)) return 'token';
      const omft = /^nep141:[a-z]+-(0x[0-9a-f]{40})\./.exec(o.assetId);
      if (omft && omft[1] !== o.token) return 'token';
    }
  }
  return null;
}

export function validateOrigins(origins: OriginAsset[]): OriginAsset[] {
  const keys = new Set<string>();
  const routes = new Set<string>();
  for (const o of origins) {
    const problem = originProblem(o);
    if (problem) throw new Error(`deposit origin ${o.key ?? '?'} has an invalid ${problem}`);
    if (keys.has(o.key)) throw new Error(`deposit origin ${o.key} is listed twice`);
    keys.add(o.key);
    if (o.chainId !== undefined && o.token !== undefined) {
      const route = `${o.chainId}:${o.token}`;
      if (routes.has(route)) throw new Error(`deposit origin ${o.key} repeats chain ${o.chainId} token ${o.token}`);
      routes.add(route);
    }
  }
  return origins;
}

export function originsFor(set: DepositNetworkSet): OriginAsset[] {
  return validateOrigins(set === 'mainnet' ? MAINNET_ORIGINS : set === 'tidepool' ? TIDEPOOL_ORIGINS : []);
}

export interface DepositEnvironment {
  production: boolean;
  nearNetwork: string;
  oneclickUrl: string;
  quoteKey?: string;
  usdcContract?: string;
  stellarSettlementConfigured?: boolean;
}

export function depositNetworkProblem(set: DepositNetworkSet, e: DepositEnvironment): string | null {
  const url = e.oneclickUrl.replace(/\/+$/, '');
  if (url === TIDEPOOL_URL && set === 'mainnet') return 'the Tidepool endpoint cannot serve mainnet deposits';
  if (set === 'tidepool') {
    if (e.nearNetwork === 'mainnet') return 'Tidepool cannot be used with NEAR mainnet';
    if (url !== TIDEPOOL_URL) return 'the tidepool network set requires ONECLICK_BASE_URL to be Tidepool';
    if (e.quoteKey !== undefined && e.quoteKey !== TIDEPOOL_QUOTE_KEY) return 'Tidepool quotes must be verified with the Tidepool key';
    if (e.usdcContract !== undefined && e.usdcContract !== TIDEPOOL_NEAR_USDC && !e.stellarSettlementConfigured) return 'Tidepool settles in its own test USDC';
  }
  if (set === 'mainnet') {
    if (url !== ONECLICK_OFFICIAL_URL) return 'the mainnet network set requires the official 1Click endpoint';
    if (e.quoteKey !== undefined && e.quoteKey !== ONECLICK_QUOTE_KEY) return 'mainnet quotes must be verified with the official 1Click key';
    if (e.nearNetwork !== 'mainnet') return 'the mainnet network set settles on NEAR mainnet only';
  }
  return null;
}

export function defaultNetworkSet(nearNetwork: string): DepositNetworkSet {
  return nearNetwork === 'mainnet' ? 'mainnet' : 'none';
}

export function walletOrigins(origins: OriginAsset[]): OriginAsset[] {
  return origins.filter((o) => o.chain === 'evm' && o.chainId !== undefined && o.token !== undefined);
}

export class OneClickError extends Error {
  constructor(
    message: string,
    readonly code: 'ONECLICK_UNAVAILABLE' | 'AMOUNT_BELOW_MINIMUM' | 'ROUTE_UNSUPPORTED' | 'RECIPIENT_INVALID' | 'SESSION_EXPIRED',
    readonly minimum?: string,
    readonly httpStatus?: number,
  ) {
    super(message);
  }
}

export interface QuoteRequest {
  dry: boolean;
  swapType: 'FLEX_INPUT' | 'EXACT_INPUT' | 'EXACT_OUTPUT';
  slippageTolerance: number;
  originAsset: string;
  depositType: QuoteDepositType;
  depositMode?: 'SIMPLE' | 'MEMO';
  destinationAsset: string;
  amount: string;
  refundTo: string;
  refundType: QuoteDepositType;
  recipient: string;
  recipientType: QuoteRecipientType;
  deadline: string;
  confidentiality?: ConfidentialityMode;
  customRecipientMsg?: string;
  appFees?: Array<{ recipient: string; fee: number }>;
}

export interface QuoteResponse {
  quote: Record<string, string | number | undefined>;
  quoteRequest: Record<string, unknown>;
  signature: string;
  timestamp: string;
  correlationId?: string;
}

export class OneClickClient {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string | undefined,
    private readonly timeoutMs = 30_000,
  ) {
    if (!/^https:\/\//.test(baseUrl) && !/^http:\/\/127\.0\.0\.1:\d+$/.test(baseUrl)) throw new Error('1Click base URL must be https');
  }

  private async request<T>(method: 'GET' | 'POST', path: string, body?: unknown, userAccessToken?: string): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl.replace(/\/$/, '')}${path}`, {
        method,
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'user-agent': 'Obiba/1.0',
          ...(this.apiKey ? { 'x-api-key': this.apiKey } : {}),
          ...(userAccessToken ? { authorization: `Bearer ${userAccessToken}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      });
    } catch {
      throw new OneClickError('conversion service unavailable', 'ONECLICK_UNAVAILABLE');
    }
    const text = await res.text();
    if (text.length > 1_000_000) throw new OneClickError('conversion service response too large', 'ONECLICK_UNAVAILABLE');
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (res.status >= 400) {
      const message = String((json as { message?: unknown } | null)?.message ?? '').slice(0, 300);
      if (res.status === 401 && userAccessToken) throw new OneClickError('session expired', 'SESSION_EXPIRED');
      if (res.status >= 500 || [401, 403, 429].includes(res.status)) throw new OneClickError('conversion service unavailable', 'ONECLICK_UNAVAILABLE');
      const min = /try at least (\d+)/.exec(message)?.[1];
      if (min) throw new OneClickError('amount below minimum', 'AMOUNT_BELOW_MINIMUM', min);
      if (/recipient|refund|address|trustline/i.test(message)) throw new OneClickError('address rejected', 'RECIPIENT_INVALID', undefined, res.status);
      throw new OneClickError('route unsupported', 'ROUTE_UNSUPPORTED', undefined, res.status);
    }
    if (json === null) throw new OneClickError('conversion service returned invalid json', 'ONECLICK_UNAVAILABLE');
    return json as T;
  }

  tokens(): Promise<OneClickToken[]> {
    return this.request('GET', '/v0/tokens');
  }

  quote(body: QuoteRequest): Promise<QuoteResponse> {
    return this.request('POST', '/v0/quote', body);
  }

  status(depositAddress: string, depositMemo?: string | null): Promise<OneClickStatus> {
    const q = new URLSearchParams({ depositAddress, ...(depositMemo ? { depositMemo } : {}) });
    return this.request('GET', `/v0/status?${q.toString()}`);
  }

  authenticate(signedData: MultiPayload): Promise<AuthenticateResponse> {
    return this.request('POST', '/v0/auth/authenticate', { signedData });
  }

  refreshSession(refreshToken: string): Promise<RefreshResponse> {
    return this.request('POST', '/v0/auth/refresh', { refreshToken });
  }

  accountBalances(userAccessToken: string, tokenIds?: readonly string[]): Promise<ConfidentialBalancesResponse> {
    const q = tokenIds?.length ? `?tokenIds=${encodeURIComponent(tokenIds.join(','))}` : '';
    return this.request('GET', `/v0/account/balances${q}`, undefined, userAccessToken);
  }

  generateIntent(body: GenerateSwapTransferIntentRequest): Promise<GenerateIntentResponse> {
    return this.request('POST', '/v0/generate-intent', body);
  }

  submitIntent(body: SubmitSwapTransferIntentRequest): Promise<SubmitIntentResponse> {
    return this.request('POST', '/v0/submit-intent', body);
  }
}

export interface OneClickStatus {
  status: string;
  swapDetails?: {
    destinationChainTxHashes?: Array<{ hash: string }>;
    originChainTxHashes?: Array<{ hash: string }>;
    amountOut?: string;
    refundedAmount?: string;
    refundReason?: string;
  };
}

export const ONECLICK_QUOTE_KEY = 'ed25519:reYaWhvwu8Jzo3WUM3zhn6VrhuMEF4eADL17qtRVifc';

export type QuoteCheck = { ok: true } | { ok: false; reason: string };

const PROVIDER_FEE_RECIPIENT = '5880ad2b362620fadf759cbceb1cd5737ce8c6ed7fb8e9942881e6731f9247dd';
const MAX_PROVIDER_FEE_BPS = 20;

function sameFees(sent: unknown, signed: unknown): boolean {
  const list = (v: unknown) => (Array.isArray(v) ? v : []).map((f: { recipient?: unknown; fee?: unknown }) => [String(f?.recipient), Number(f?.fee)] as const);
  const provider = list(signed).filter(([to]) => to === PROVIDER_FEE_RECIPIENT);
  if (provider.length > 1 || provider.some(([, fee]) => !(fee >= 0 && fee <= MAX_PROVIDER_FEE_BPS))) return false;
  const ours = list(signed).filter(([to]) => to !== PROVIDER_FEE_RECIPIENT);
  return JSON.stringify(list(sent).sort()) === JSON.stringify(ours.sort());
}

export function checkSignedQuote(
  res: QuoteResponse,
  sent: Partial<QuoteRequest>,
  origin: Pick<OriginAsset, 'signedAssetIds'>,
  publicKey: string = ONECLICK_QUOTE_KEY,
  options: { dry?: boolean } = {},
): QuoteCheck {
  let valid = false;
  try {
    valid = verifyQuoteSignature(res as never, publicKey);
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, reason: 'signature' };
  const signed = res.quoteRequest;
  for (const field of ['dry', 'swapType', 'destinationAsset', 'amount', 'refundTo', 'refundType', 'recipient', 'recipientType', 'depositType', 'depositMode', 'confidentiality', 'customRecipientMsg'] as const) {
    if (sent[field] !== undefined && signed[field] !== sent[field]) return { ok: false, reason: `field:${field}` };
  }
  if (!sameFees(sent.appFees, signed.appFees)) return { ok: false, reason: 'field:appFees' };
  const confidential =
    sent.depositType === 'CONFIDENTIAL_INTENTS' ||
    sent.refundType === 'CONFIDENTIAL_INTENTS' ||
    sent.recipientType === 'CONFIDENTIAL_INTENTS' ||
    signed.depositType === 'CONFIDENTIAL_INTENTS' ||
    signed.refundType === 'CONFIDENTIAL_INTENTS' ||
    signed.recipientType === 'CONFIDENTIAL_INTENTS';
  if (confidential && signed.confidentiality !== 'basic' && signed.confidentiality !== 'advanced') {
    return { ok: false, reason: 'field:confidentiality' };
  }
  if (!origin.signedAssetIds.includes(String(signed.originAsset))) return { ok: false, reason: 'field:originAsset' };
  if (!options.dry && !res.quote.depositAddress) return { ok: false, reason: 'no_deposit_address' };
  if (!options.dry && sent.depositMode === 'MEMO' && !res.quote.depositMemo) return { ok: false, reason: 'no_deposit_memo' };
  return { ok: true };
}

export function checkExactInputAmounts(res: QuoteResponse, sent: Pick<QuoteRequest, 'amount' | 'slippageTolerance'>): QuoteCheck {
  if (res.quoteRequest.slippageTolerance !== sent.slippageTolerance) return { ok: false, reason: 'field:slippageTolerance' };
  const whole = /^[1-9]\d*$/;
  const amountIn = String(res.quote.amountIn ?? '');
  const amountOut = String(res.quote.amountOut ?? '');
  const minAmountOut = String(res.quote.minAmountOut ?? '');
  if (amountIn !== sent.amount) return { ok: false, reason: 'amount_in' };
  if (!whole.test(amountOut)) return { ok: false, reason: 'amount_out' };
  if (!whole.test(minAmountOut) || BigInt(minAmountOut) > BigInt(amountOut)) return { ok: false, reason: 'min_amount_out' };
  const floor = (BigInt(amountOut) * BigInt(10_000 - sent.slippageTolerance)) / 10_000n - 1n;
  if (BigInt(minAmountOut) < floor) return { ok: false, reason: 'min_amount_out' };
  return { ok: true };
}

export function checkExactOutputAmounts(res: QuoteResponse, sent: Pick<QuoteRequest, 'amount' | 'slippageTolerance'>): QuoteCheck {
  if (res.quoteRequest.slippageTolerance !== sent.slippageTolerance) return { ok: false, reason: 'field:slippageTolerance' };
  const whole = /^[1-9]\d*$/;
  const amountIn = String(res.quote.amountIn ?? '');
  const amountOut = String(res.quote.amountOut ?? '');
  const minAmountOut = String(res.quote.minAmountOut ?? '');
  if (!whole.test(amountIn)) return { ok: false, reason: 'amount_in' };
  if (res.quote.maxAmountIn !== undefined) {
    const maxAmountIn = String(res.quote.maxAmountIn);
    if (!whole.test(maxAmountIn) || BigInt(maxAmountIn) < BigInt(amountIn)) return { ok: false, reason: 'max_amount_in' };
  }
  if (!whole.test(amountOut) || BigInt(amountOut) < BigInt(sent.amount)) return { ok: false, reason: 'amount_out' };
  if (!whole.test(minAmountOut) || BigInt(minAmountOut) < BigInt(sent.amount)) return { ok: false, reason: 'min_amount_out' };
  return { ok: true };
}

export function depositState(oneClickStatus: string): states.DepositState | null {
  switch (oneClickStatus) {
    case 'PENDING_DEPOSIT':
      return 'AWAITING_DEPOSIT';
    case 'KNOWN_DEPOSIT_TX':
      return 'DETECTED';
    case 'PROCESSING':
      return 'CONVERTING';
    case 'INCOMPLETE_DEPOSIT':
      return 'INCOMPLETE';
    case 'SUCCESS':
      return 'VERIFYING_SETTLEMENT';
    case 'REFUNDED':
      return 'REFUNDED';
    case 'FAILED':
      return 'REVIEW_REQUIRED';
    default:
      return null;
  }
}

const STARKNET_PRIME = 0x800000000000011000000000000000000000000000000000000000000000001n;

function evmChecksumOk(address: string): boolean {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return false;
  if (/^0x0{40}$/i.test(address)) return false;
  const body = address.slice(2);
  if (body === body.toLowerCase() || body === body.toUpperCase()) return true;
  const hash = Buffer.from(keccak_256(new TextEncoder().encode(body.toLowerCase()))).toString('hex');
  return [...body].every((ch, i) => (/[a-f]/i.test(ch) ? (parseInt(hash[i]!, 16) >= 8 ? ch === ch.toUpperCase() : ch === ch.toLowerCase()) : true));
}

export function normalizeStarknetAddress(address: string): string | null {
  if (typeof address !== 'string') return null;
  const trimmed = address.trim();
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(trimmed)) return null;
  const value = BigInt(trimmed);
  if (value <= 0n || value >= STARKNET_PRIME) return null;
  return `0x${value.toString(16).padStart(64, '0')}`;
}

export function starknetOk(address: string): boolean {
  return normalizeStarknetAddress(address) !== null;
}

function tronOk(address: string): boolean {
  if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address)) return false;
  let raw: Uint8Array;
  try {
    raw = base58.decode(address);
  } catch {
    return false;
  }
  if (raw.length !== 25 || raw[0] !== 0x41) return false;
  const body = raw.slice(0, 21);
  const check = createHash('sha256').update(createHash('sha256').update(body).digest()).digest().subarray(0, 4);
  return Buffer.compare(Buffer.from(raw.slice(21)), check) === 0;
}

function solanaOk(address: string): boolean {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) return false;
  try {
    return base58.decode(address).length === 32;
  } catch {
    return false;
  }
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function decodeBase32(input: string): Uint8Array | null {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (let i = 0; i < input.length; i++) {
    const idx = BASE32.indexOf(input[i]!);
    if (idx < 0) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  if (bits > 0 && (value & ((1 << bits) - 1)) !== 0) return null;
  return new Uint8Array(out);
}

function crc16Xmodem(bytes: Uint8Array): number {
  let crc = 0;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i]! << 8;
    for (let j = 0; j < 8; j++) {
      crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

export function stellarOk(address: string): boolean {
  if (!/^G[A-Z2-7]{55}$/.test(address)) return false;
  const raw = decodeBase32(address);
  if (!raw || raw.length !== 35 || raw[0] !== 0x30) return false;
  const expected = crc16Xmodem(raw.subarray(0, 33));
  const actual = raw[33]! | (raw[34]! << 8);
  return expected === actual;
}

function suiOk(address: string): boolean {
  return /^0x[0-9a-fA-F]{64}$/.test(address);
}

function btcOk(address: string): boolean {
  return /^(tb1|bc1)[0-9a-z]{25,87}$/.test(address) || /^[mn213][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(address);
}

function xrpOk(address: string): boolean {
  return /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(address);
}

function zecOk(address: string): boolean {
  return /^(t1|t3|tm|t2)[1-9A-HJ-NP-Za-km-z]{33}$/.test(address) || /^(u1|utest1)[0-9a-z]{40,200}$/.test(address);
}

export function validRefundAddress(chain: OriginAsset['chain'], address: string): boolean {
  if (typeof address !== 'string' || address.length > 220) return false;
  switch (chain) {
    case 'evm':
      return evmChecksumOk(address);
    case 'tron':
      return tronOk(address);
    case 'solana':
      return solanaOk(address);
    case 'near':
      return /^(?=.{2,64}$)(([a-z\d]+[-_])*[a-z\d]+\.)*([a-z\d]+[-_])*[a-z\d]+$/.test(address);
    case 'stellar':
      return stellarOk(address);
    case 'starknet':
      return starknetOk(address);
    case 'sui':
      return suiOk(address);
    case 'btc':
      return btcOk(address);
    case 'xrp':
      return xrpOk(address);
    case 'zec':
      return zecOk(address);
  }
}

export type DestinationChain = 'evm' | 'stellar' | 'starknet' | 'solana' | 'near' | 'sui' | 'btc' | 'xrp';

export interface DestinationAsset {
  key: string;
  label: string;
  chain: DestinationChain;
  network: string;
  networkName?: string;
  assetId: string;
  tokenAddress: string;
  issuer?: string;
  symbol?: string;
  decimals: number;
  confirmations: number;
  priceUsd?: number;
  minUsd?: number;
  native?: boolean;
  chainId?: number;
}

export const MAINNET_DESTINATIONS: DestinationAsset[] = [
  {
    key: 'USDC_BASE',
    label: 'USDC on Base',
    chain: 'evm',
    network: 'base',
    assetId: 'nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near',
    tokenAddress: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
    decimals: 6,
    confirmations: 10,
  },
  {
    key: 'USDC_ARB',
    label: 'USDC on Arbitrum',
    chain: 'evm',
    network: 'arbitrum',
    assetId: 'nep141:arb-0xaf88d065e77c8cc2239327c5edb3a432268e5831.omft.near',
    tokenAddress: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
    decimals: 6,
    confirmations: 10,
  },
];

export function parseDestinations(json: string): DestinationAsset[] {
  const parsed = JSON.parse(json) as unknown;
  if (!Array.isArray(parsed) || parsed.length > 48) throw new Error('destinations must be an array of at most 48 entries');
  return parsed.map((d) => {
    const x = d as Partial<DestinationAsset>;
    if (typeof x.key !== 'string' || !/^[A-Z0-9_]{2,32}$/.test(x.key)) throw new Error('invalid destination key');
    if (typeof x.label !== 'string' || x.label.length < 2 || x.label.length > 64) throw new Error('invalid destination label');
    if (x.chain !== 'evm' && x.chain !== 'stellar' && x.chain !== 'starknet' && x.chain !== 'solana' && x.chain !== 'near') throw new Error('unsupported destination chain');
    if (typeof x.network !== 'string' || !/^[a-z0-9-]{2,32}$/.test(x.network)) throw new Error('invalid destination network');
    if (typeof x.assetId !== 'string' || !/^nep(141|245):[a-z0-9._:-]{2,128}$/i.test(x.assetId)) throw new Error('invalid destination asset');
    if (x.chain === 'evm' && !x.native) {
      if (typeof x.tokenAddress !== 'string' || !/^0x[0-9a-f]{40}$/.test(x.tokenAddress)) throw new Error('destination token address must be lowercase hex');
    } else if (x.tokenAddress !== undefined && typeof x.tokenAddress !== 'string') {
      throw new Error('invalid destination token address');
    }
    if (!Number.isInteger(x.decimals) || x.decimals! < 0 || x.decimals! > 24) throw new Error('invalid destination decimals');
    if (!Number.isInteger(x.confirmations) || x.confirmations! < 1 || x.confirmations! > 1000) throw new Error('invalid destination confirmations');
    return { ...x, tokenAddress: x.tokenAddress ?? '' } as DestinationAsset;
  });
}

export function withdrawalState(oneClickStatus: string): states.WithdrawalState | null {
  switch (oneClickStatus) {
    case 'PROCESSING':
      return 'PROCESSING';
    case 'SUCCESS':
      return 'VERIFYING';
    case 'REFUNDED':
      return 'REFUNDED';
    case 'FAILED':
    case 'INCOMPLETE_DEPOSIT':
      return 'REVIEW_REQUIRED';
    default:
      return null;
  }
}

export function invoiceDepositState(oneClickStatus: string): states.InvoiceDepositState | null {
  switch (oneClickStatus) {
    case 'PENDING_DEPOSIT':
      return 'AWAITING_DEPOSIT';
    case 'KNOWN_DEPOSIT_TX':
      return 'DETECTED';
    case 'PROCESSING':
      return 'CONVERTING';
    case 'INCOMPLETE_DEPOSIT':
      return 'INCOMPLETE';
    case 'SUCCESS':
      return 'DELIVERED';
    case 'REFUNDED':
      return 'REFUNDED';
    case 'FAILED':
      return 'REVIEW_REQUIRED';
    default:
      return null;
  }
}

export const ERC20_TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

export type EvmTransferCheck =
  | { ok: true; amount: bigint; blockNumber: bigint }
  | { ok: false; reason: 'not_found' | 'confirmations' | 'reverted' | 'transfer_count' | 'amount' | 'rpc'; final: boolean };

interface EvmReceipt {
  status?: string;
  blockNumber?: string;
  logs?: Array<{ address?: string; topics?: string[]; data?: string; removed?: boolean }>;
}

export class EvmRpc {
  private id = 0;

  constructor(
    private readonly url: string,
    private readonly timeoutMs = 10_000,
  ) {
    if (!/^https:\/\//.test(url) && !/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw new Error('EVM RPC URL must be https');
  }

  async call<T>(method: string, params: unknown[]): Promise<T> {
    const res = await fetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++this.id, method, params }),
      signal: AbortSignal.timeout(this.timeoutMs),
      redirect: 'error',
    });
    if (!res.ok) throw new Error(`evm rpc status ${res.status}`);
    const text = await res.text();
    if (text.length > 2_000_000) throw new Error('evm rpc response too large');
    const body = JSON.parse(text) as { result?: T; error?: unknown };
    if (body.error !== undefined) throw new Error('evm rpc error');
    return body.result as T;
  }
}

const HEX_QUANTITY = /^0x[0-9a-f]{1,64}$/i;

export async function verifyEvmTransfer(
  rpc: Pick<EvmRpc, 'call'>,
  check: { txHash: string; token: string; recipient: string; minAmount: bigint; confirmations: number },
): Promise<EvmTransferCheck> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(check.txHash)) return { ok: false, reason: 'not_found', final: true };
  let receipt: EvmReceipt | null;
  let head: string;
  try {
    receipt = await rpc.call<EvmReceipt | null>('eth_getTransactionReceipt', [check.txHash]);
    head = await rpc.call<string>('eth_blockNumber', []);
  } catch {
    return { ok: false, reason: 'rpc', final: false };
  }
  if (!receipt) return { ok: false, reason: 'not_found', final: false };
  if (receipt.status !== '0x1') return { ok: false, reason: 'reverted', final: true };
  if (!HEX_QUANTITY.test(receipt.blockNumber ?? '') || !HEX_QUANTITY.test(head)) return { ok: false, reason: 'rpc', final: false };
  const block = BigInt(receipt.blockNumber!);
  if (BigInt(head) - block + 1n < BigInt(check.confirmations)) return { ok: false, reason: 'confirmations', final: false };
  const token = check.token.toLowerCase();
  const recipient = check.recipient.toLowerCase().replace(/^0x/, '');
  const matches = (receipt.logs ?? []).filter(
    (l) =>
      !l.removed &&
      l.address?.toLowerCase() === token &&
      l.topics?.length === 3 &&
      l.topics[0]?.toLowerCase() === ERC20_TRANSFER_TOPIC &&
      /^0x0{24}[0-9a-f]{40}$/i.test(l.topics[2] ?? '') &&
      l.topics[2]!.slice(-40).toLowerCase() === recipient,
  );
  if (matches.length !== 1) return { ok: false, reason: 'transfer_count', final: true };
  const data = matches[0]!.data ?? '';
  if (!HEX_QUANTITY.test(data)) return { ok: false, reason: 'transfer_count', final: true };
  const amount = BigInt(data);
  if (amount < check.minAmount) return { ok: false, reason: 'amount', final: true };
  return { ok: true, amount, blockNumber: block };
}

interface EvmTx {
  to?: string | null;
  value?: string;
}

export async function verifyEvmNativeTransfer(
  rpc: Pick<EvmRpc, 'call'>,
  check: { txHash: string; recipient: string; minAmount: bigint; confirmations: number },
): Promise<EvmTransferCheck> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(check.txHash)) return { ok: false, reason: 'not_found', final: true };
  let receipt: EvmReceipt | null;
  let tx: EvmTx | null;
  let head: string;
  try {
    receipt = await rpc.call<EvmReceipt | null>('eth_getTransactionReceipt', [check.txHash]);
    tx = await rpc.call<EvmTx | null>('eth_getTransactionByHash', [check.txHash]);
    head = await rpc.call<string>('eth_blockNumber', []);
  } catch {
    return { ok: false, reason: 'rpc', final: false };
  }
  if (!receipt || !tx) return { ok: false, reason: 'not_found', final: false };
  if (receipt.status !== '0x1') return { ok: false, reason: 'reverted', final: true };
  if (!HEX_QUANTITY.test(receipt.blockNumber ?? '') || !HEX_QUANTITY.test(head)) return { ok: false, reason: 'rpc', final: false };
  const block = BigInt(receipt.blockNumber!);
  if (BigInt(head) - block + 1n < BigInt(check.confirmations)) return { ok: false, reason: 'confirmations', final: false };
  if (!tx.to || tx.to.toLowerCase() !== check.recipient.toLowerCase()) return { ok: false, reason: 'transfer_count', final: true };
  if (!HEX_QUANTITY.test(tx.value ?? '')) return { ok: false, reason: 'amount', final: true };
  const amount = BigInt(tx.value!);
  if (amount < check.minAmount) return { ok: false, reason: 'amount', final: true };
  return { ok: true, amount, blockNumber: block };
}

export type StellarTransferCheck =
  | { ok: true; amount: bigint; ledger: bigint }
  | { ok: false; reason: 'not_found' | 'reverted' | 'transfer_count' | 'amount' | 'rpc'; final: boolean };

interface HorizonTx {
  successful?: boolean;
  ledger?: number;
}

interface HorizonOp {
  type?: string;
  transaction_successful?: boolean;
  to?: string;
  account?: string;
  amount?: string;
  starting_balance?: string;
  asset_type?: string;
  asset_code?: string;
  asset_issuer?: string;
}

export function parseStellarStroops(v: string | undefined): bigint | null {
  if (!v || !/^\d{1,15}(\.\d{1,7})?$/.test(v)) return null;
  const [w, f = ''] = v.split('.');
  return BigInt(w!) * 10_000_000n + BigInt(f.padEnd(7, '0'));
}

export async function verifyStellarTransfer(
  horizonUrl: string,
  check: { txHash: string; recipient: string; minAmount: bigint; assetCode?: string | null; assetIssuer?: string | null },
  fetchImpl: typeof fetch = fetch,
): Promise<StellarTransferCheck> {
  if (!/^[0-9a-fA-F]{64}$/.test(check.txHash)) return { ok: false, reason: 'not_found', final: true };
  const base = horizonUrl.replace(/\/+$/, '');
  let tx: HorizonTx;
  let ops: HorizonOp[];
  try {
    const txRes = await fetchImpl(`${base}/transactions/${check.txHash}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000), redirect: 'error' });
    if (txRes.status === 404) return { ok: false, reason: 'not_found', final: false };
    if (!txRes.ok) return { ok: false, reason: 'rpc', final: false };
    tx = (await txRes.json()) as HorizonTx;
    if (tx.successful === false) return { ok: false, reason: 'reverted', final: true };
    const opsRes = await fetchImpl(`${base}/transactions/${check.txHash}/operations?limit=50`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000), redirect: 'error' });
    if (!opsRes.ok) return { ok: false, reason: 'rpc', final: false };
    const body = (await opsRes.json()) as { _embedded?: { records?: HorizonOp[] } };
    ops = body._embedded?.records ?? [];
  } catch {
    return { ok: false, reason: 'rpc', final: false };
  }
  const wantNative = !check.assetIssuer || !check.assetCode || check.assetCode === 'XLM';
  const matches = ops.filter((op) => {
    if (op.transaction_successful === false) return false;
    if (wantNative && op.type === 'create_account' && op.account === check.recipient) return true;
    if (op.type !== 'payment' || op.to !== check.recipient) return false;
    if (wantNative) return op.asset_type === 'native';
    return op.asset_code === check.assetCode && op.asset_issuer === check.assetIssuer;
  });
  if (matches.length !== 1) return { ok: false, reason: 'transfer_count', final: true };
  const op = matches[0]!;
  const amount = parseStellarStroops(op.type === 'create_account' ? op.starting_balance : op.amount);
  if (amount === null) return { ok: false, reason: 'amount', final: true };
  if (amount < check.minAmount) return { ok: false, reason: 'amount', final: true };
  return { ok: true, amount, ledger: BigInt(tx.ledger ?? 0) };
}

interface ChainMeta {
  chain: OriginChain;
  network: string;
  networkName: string;
  suffix: string;
  chainId?: number;
  depositMode?: 'SIMPLE' | 'MEMO';
  confirmations: number;
  withdrawable: boolean;
}

const TESTNET_CHAINS: Record<string, ChainMeta> = {
  eth: { chain: 'evm', network: 'ethereum-sepolia', networkName: 'Ethereum Sepolia', suffix: 'ETH_SEPOLIA', chainId: 11155111, confirmations: 6, withdrawable: true },
  base: { chain: 'evm', network: 'base-sepolia', networkName: 'Base Sepolia', suffix: 'BASE_SEPOLIA', chainId: 84532, confirmations: 6, withdrawable: true },
  arb: { chain: 'evm', network: 'arbitrum-sepolia', networkName: 'Arbitrum Sepolia', suffix: 'ARB_SEPOLIA', chainId: 421614, confirmations: 6, withdrawable: true },
  bsc: { chain: 'evm', network: 'bsc-testnet', networkName: 'BNB Chain Testnet', suffix: 'BSC_TESTNET', chainId: 97, confirmations: 6, withdrawable: true },
  aurora: { chain: 'evm', network: 'aurora-testnet', networkName: 'Aurora Testnet', suffix: 'AURORA_TESTNET', chainId: 1313161555, confirmations: 6, withdrawable: true },
  stellar: { chain: 'stellar', network: 'stellar-testnet', networkName: 'Stellar Testnet', suffix: 'STELLAR', depositMode: 'MEMO', confirmations: 1, withdrawable: true },
  starknet: { chain: 'starknet', network: 'starknet-sepolia', networkName: 'Starknet Sepolia', suffix: 'STARKNET_SEPOLIA', confirmations: 1, withdrawable: true },
  sol: { chain: 'solana', network: 'solana-devnet', networkName: 'Solana Devnet', suffix: 'SOL', confirmations: 1, withdrawable: true },
  near: { chain: 'near', network: 'near-testnet', networkName: 'NEAR Testnet', suffix: 'NEAR', confirmations: 1, withdrawable: true },
  sui: { chain: 'sui', network: 'sui-testnet', networkName: 'Sui Testnet', suffix: 'SUI', confirmations: 1, withdrawable: false },
  btc: { chain: 'btc', network: 'bitcoin-testnet', networkName: 'Bitcoin Testnet', suffix: 'BTC', confirmations: 1, withdrawable: false },
  xrp: { chain: 'xrp', network: 'xrp-testnet', networkName: 'XRP Ledger Testnet', suffix: 'XRP', depositMode: 'MEMO', confirmations: 1, withdrawable: false },
  zec: { chain: 'zec', network: 'zcash-testnet', networkName: 'Zcash Testnet', suffix: 'ZEC', confirmations: 1, withdrawable: false },
};

const MAINNET_CHAINS: Record<string, ChainMeta> = {
  eth: { chain: 'evm', network: 'ethereum', networkName: 'Ethereum', suffix: 'ETH', chainId: 1, confirmations: 12, withdrawable: true },
  base: { chain: 'evm', network: 'base', networkName: 'Base', suffix: 'BASE', chainId: 8453, confirmations: 10, withdrawable: true },
  arb: { chain: 'evm', network: 'arbitrum', networkName: 'Arbitrum', suffix: 'ARB', chainId: 42161, confirmations: 10, withdrawable: true },
  bsc: { chain: 'evm', network: 'bsc', networkName: 'BNB Chain', suffix: 'BSC', chainId: 56, confirmations: 10, withdrawable: true },
  stellar: { chain: 'stellar', network: 'stellar', networkName: 'Stellar', suffix: 'STELLAR', depositMode: 'MEMO', confirmations: 1, withdrawable: true },
  starknet: { chain: 'starknet', network: 'starknet', networkName: 'Starknet', suffix: 'STARKNET', confirmations: 1, withdrawable: true },
  sol: { chain: 'solana', network: 'solana', networkName: 'Solana', suffix: 'SOL', confirmations: 1, withdrawable: true },
  tron: { chain: 'tron', network: 'tron', networkName: 'Tron', suffix: 'TRON', confirmations: 10, withdrawable: false },
  near: { chain: 'near', network: 'near', networkName: 'NEAR', suffix: 'NEAR', confirmations: 1, withdrawable: true },
};

export function networkForAssetKey(key: string, isTestnet: boolean): string | null {
  const metas = Object.values(isTestnet ? TESTNET_CHAINS : MAINNET_CHAINS).sort((a, b) => b.suffix.length - a.suffix.length);
  return metas.find((m) => key.toUpperCase().endsWith(`_${m.suffix}`))?.network ?? null;
}

function tokenKey(symbol: string, suffix: string): string {
  const clean = symbol.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const key = `${clean}_${suffix}`;
  return key.slice(0, 32);
}

export function buildDynamicOrigins(tokens: OneClickToken[], options: { destinationAssetId: string; isTestnet: boolean }): OriginAsset[] {
  const chains = options.isTestnet ? TESTNET_CHAINS : MAINNET_CHAINS;
  const out: OriginAsset[] = [];
  const seenKeys = new Set<string>();
  const seenRoutes = new Set<string>();
  for (const t of tokens) {
    if (!t || typeof t.assetId !== 'string' || typeof t.symbol !== 'string' || typeof t.blockchain !== 'string') continue;
    if (t.assetId === options.destinationAssetId) continue;
    const meta = chains[t.blockchain.toLowerCase()];
    if (!meta) continue;
    if (!Number.isInteger(t.decimals) || t.decimals < 0 || t.decimals > 24) continue;
    const key = tokenKey(t.symbol, meta.suffix);
    if (!/^[A-Z0-9_]{2,32}$/.test(key) || seenKeys.has(key)) continue;
    const contract = typeof t.contractAddress === 'string' && t.contractAddress.trim() ? t.contractAddress.trim() : null;
    const evmToken = meta.chain === 'evm' && contract && /^0x[0-9a-fA-F]{40}$/.test(contract) ? contract.toLowerCase() : undefined;
    if (meta.chain === 'evm' && meta.chainId && evmToken) {
      const route = `${meta.chainId}:${evmToken}`;
      if (seenRoutes.has(route)) continue;
      seenRoutes.add(route);
    }
    const stellarIssuer = meta.chain === 'stellar' && contract && stellarOk(contract) ? contract : undefined;
    const native = !contract;
    const origin: OriginAsset = {
      key,
      label: `${t.symbol} on ${meta.networkName}`,
      chain: meta.chain,
      network: meta.network,
      networkName: meta.networkName,
      blockchain: t.blockchain.toLowerCase(),
      assetId: t.assetId,
      signedAssetIds: [t.assetId],
      decimals: t.decimals,
      minUsd: 1,
      ...(meta.chainId ? { chainId: meta.chainId } : {}),
      ...(evmToken ? { token: evmToken } : {}),
      ...(stellarIssuer ? { issuer: stellarIssuer } : {}),
      symbol: t.symbol,
      ...(typeof t.price === 'number' && Number.isFinite(t.price) && t.price > 0 ? { priceUsd: t.price } : {}),
      ...(meta.depositMode ? { depositMode: meta.depositMode } : {}),
      native,
    };
    if (originProblem(origin)) continue;
    seenKeys.add(key);
    out.push(origin);
  }
  return out;
}

export function buildDynamicDestinations(tokens: OneClickToken[], options: { sourceAssetId: string; isTestnet: boolean; everyChain?: boolean }): DestinationAsset[] {
  const chains = options.isTestnet ? TESTNET_CHAINS : MAINNET_CHAINS;
  const extra = options.everyChain ? new Set<string>(['sui', 'btc', 'xrp']) : new Set<string>();
  const out: DestinationAsset[] = [];
  const seenKeys = new Set<string>();
  for (const t of tokens) {
    if (!t || typeof t.assetId !== 'string' || typeof t.symbol !== 'string' || typeof t.blockchain !== 'string') continue;
    if (t.assetId === options.sourceAssetId) continue;
    const meta = chains[t.blockchain.toLowerCase()];
    if (!meta || (!meta.withdrawable && !extra.has(meta.chain))) continue;
    if (meta.chain !== 'evm' && meta.chain !== 'stellar' && meta.chain !== 'solana' && meta.chain !== 'near' && !extra.has(meta.chain)) continue;
    if (!Number.isInteger(t.decimals) || t.decimals < 0 || t.decimals > 24) continue;
    const key = tokenKey(t.symbol, meta.suffix);
    if (!/^[A-Z0-9_]{2,32}$/.test(key) || seenKeys.has(key)) continue;
    const contract = typeof t.contractAddress === 'string' && t.contractAddress.trim() ? t.contractAddress.trim() : null;
    const evmToken = meta.chain === 'evm' && contract && /^0x[0-9a-fA-F]{40}$/.test(contract) ? contract.toLowerCase() : '';
    const stellarIssuer = meta.chain === 'stellar' && contract && stellarOk(contract) ? contract : undefined;
    const native = !contract;
    if (meta.chain === 'evm' && !native && !evmToken) continue;
    seenKeys.add(key);
    out.push({
      key,
      label: `${t.symbol} on ${meta.networkName}`,
      chain: meta.chain as DestinationChain,
      network: meta.network,
      networkName: meta.networkName,
      assetId: t.assetId,
      tokenAddress: meta.chain === 'evm' ? evmToken : (contract ?? ''),
      ...(stellarIssuer ? { issuer: stellarIssuer } : {}),
      symbol: t.symbol,
      decimals: t.decimals,
      confirmations: meta.confirmations,
      ...(typeof t.price === 'number' && Number.isFinite(t.price) && t.price > 0 ? { priceUsd: t.price } : {}),
      minUsd: 1,
      native,
      ...(meta.chainId ? { chainId: meta.chainId } : {}),
    });
  }
  return out;
}

export class TidepoolCatalog {
  private cached: { origins: OriginAsset[]; destinations: DestinationAsset[]; expiresAt: number } | null = null;
  private inflight: Promise<{ origins: OriginAsset[]; destinations: DestinationAsset[] }> | null = null;

  constructor(
    private readonly client: Pick<OneClickClient, 'tokens'>,
    private readonly options: {
      destinationAssetId: string;
      isTestnet: boolean;
      fallbackOrigins: OriginAsset[];
      fallbackDestinations: DestinationAsset[];
      ttlMs?: number;
      now?: () => number;
      everyChain?: boolean;
    },
  ) {}

  private async load(): Promise<{ origins: OriginAsset[]; destinations: DestinationAsset[] }> {
    const now = (this.options.now ?? Date.now)();
    if (this.cached && now < this.cached.expiresAt) {
      return { origins: this.cached.origins, destinations: this.cached.destinations };
    }
    if (this.inflight) return this.inflight;
    this.inflight = this.client
      .tokens()
      .then((tokens) => {
        const origins = buildDynamicOrigins(tokens, { destinationAssetId: this.options.destinationAssetId, isTestnet: this.options.isTestnet });
        const destinations = buildDynamicDestinations(tokens, {
          sourceAssetId: this.options.destinationAssetId, isTestnet: this.options.isTestnet, everyChain: this.options.everyChain,
        });
        const ttl = this.options.ttlMs ?? 5 * 60 * 1000;
        this.cached = { origins, destinations, expiresAt: (this.options.now ?? Date.now)() + ttl };
        return { origins, destinations };
      })
      .catch(() => {
        if (this.cached) return { origins: this.cached.origins, destinations: this.cached.destinations };
        return { origins: this.options.fallbackOrigins, destinations: this.options.fallbackDestinations };
      })
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  async origins(): Promise<OriginAsset[]> {
    return (await this.load()).origins;
  }

  async origin(key: string): Promise<OriginAsset | undefined> {
    return (await this.origins()).find((o) => o.key === key);
  }

  async destinations(): Promise<DestinationAsset[]> {
    return (await this.load()).destinations;
  }

  async destination(key: string): Promise<DestinationAsset | undefined> {
    return (await this.destinations()).find((d) => d.key === key);
  }
}

export function formatTokenUnits(units: string, decimals: number): string {
  if (!/^\d+$/.test(units)) return units;
  if (decimals <= 0) return units;
  const padded = units.padStart(decimals + 1, '0');
  const whole = padded.slice(0, -decimals);
  const frac = padded.slice(-decimals).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}

export function computeExchangeRate(amountIn: string, inDecimals: number, amountOut: string, outDecimals: number): string | null {
  if (!/^[1-9]\d*$/.test(amountIn) || !/^[1-9]\d*$/.test(amountOut)) return null;
  const SCALE = 10n ** 8n;
  const inScale = 10n ** BigInt(inDecimals);
  const outScale = 10n ** BigInt(outDecimals);
  const scaled = (BigInt(amountOut) * inScale * SCALE) / (BigInt(amountIn) * outScale);
  if (scaled <= 0n) return null;
  const w = scaled / SCALE;
  const f = (scaled % SCALE).toString().padStart(8, '0').replace(/0+$/, '');
  return f ? `${w}.${f}` : `${w}`;
}

export * from './settlement';
export * from './deposit-routes';
export * from './incoming';
export * from './payout-router';
export * from './savings';
export * from './indexing';
export * from './withdrawal';
export * from './consolidation';
export * from './consolidation/return';
export * from './consolidation/forward';
