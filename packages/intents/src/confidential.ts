import { createPublicKey, verify } from 'node:crypto';
import { base58 } from '@scure/base';
import type { OneClickToken, QuoteRequest } from './index';

export type ConfidentialityMode = 'public' | 'basic' | 'advanced';
export type QuoteDepositType = 'ORIGIN_CHAIN' | 'INTENTS' | 'CONFIDENTIAL_INTENTS';
export type QuoteRecipientType = 'DESTINATION_CHAIN' | 'INTENTS' | 'CONFIDENTIAL_INTENTS';
export type IntentStandard = 'nep413' | 'erc191' | 'raw_ed25519' | 'webauthn' | 'ton_connect' | 'sep53' | 'tip191';

export interface WebAuthnSignedPayload {
  standard: 'webauthn';
  payload: string;
  public_key: string;
  signature: string;
  authenticator_data: string;
  client_data_json: string;
}

export interface RawEd25519SignedPayload {
  standard: 'raw_ed25519';
  payload: string;
  public_key: string;
  signature: string;
}

export interface GenericMultiPayload {
  standard: Exclude<IntentStandard, 'webauthn' | 'raw_ed25519'>;
  payload: unknown;
  public_key?: string;
  signature: string;
  [key: string]: unknown;
}

export type MultiPayload = WebAuthnSignedPayload | RawEd25519SignedPayload | GenericMultiPayload;

export interface MultiPayloadNarrowed {
  standard: IntentStandard;
  payload: unknown;
}

export interface AuthenticateResponse {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  refreshExpiresIn: number;
}

export interface RefreshResponse {
  accessToken: string;
  expiresIn: number;
}

export interface ConfidentialBalanceEntry {
  tokenId: string;
  available: string;
  source: 'private' | string;
}

export interface ConfidentialBalancesResponse {
  balances: ConfidentialBalanceEntry[];
}

export interface GenerateSwapTransferIntentRequest {
  type: 'swap_transfer';
  standard: IntentStandard;
  signerId: string;
  depositAddress: string;
}

export interface GenerateIntentResponse {
  intent: MultiPayloadNarrowed;
  correlationId: string;
}

export interface SubmitSwapTransferIntentRequest {
  type: 'swap_transfer';
  signedData: MultiPayload;
}

export interface SubmitIntentResponse {
  intentHash: string;
  correlationId: string;
}

export interface EarnVaultLayer {
  contract: string;
  decimals: number;
}

export interface EarnInstrument {
  key: string;
  label: string;
  protocol: string;
  symbol: string;
  blockchain: string;
  assetId: string;
  vaultLayers: readonly EarnVaultLayer[];
  assetContract: string;
  decimals: number;
  assetDecimals: number;
  baseSymbol: 'USDC';
  defaultEnabled: boolean;
}

export interface ResolvedEarnInstrument extends EarnInstrument {
  available: boolean;
}

export interface ConfidentialOriginAsset {
  key: string;
  symbol: 'USDT' | 'USDC';
  chain: 'evm';
  network: 'bsc';
  tokenAddress: string;
  assetId: string;
  signedAssetIds: string[];
  decimals: number;
  confirmations: number;
}

export interface VaultRpcClient {
  blockNumber(): Promise<bigint>;
  ethCall(to: string, data: string, blockTag: string): Promise<string>;
}

export interface ValuedEarnPosition {
  blockNumber: bigint;
  usdcUnits: bigint;
}

export interface DecodedVersionedNonce {
  magicHex: string;
  version: number;
  saltHex: string;
  deadlineNs: bigint;
  deadlineIso: string;
}

export interface ExpectedWithdrawalIntent {
  signerId: string;
  depositAddress: string;
  earnAssetId: string;
  amountUnits: string;
  quoteDeadline: string;
  requestedDeadline: string;
}

export interface ValidatedWithdrawalIntent {
  verifyingContract: 'intents.far';
  signerId: string;
  deadline: string;
  nonce: DecodedVersionedNonce;
  receiverId: string;
  tokenId: string;
  amountUnits: string;
}

export const INTENTS_NEAR_SALT_HEX = '252812b3';
export const INTENTS_FAR_SALT_HEX = 'e110f317';
export const INTENTS_FAR_IMT_MINTER = '51e8f94d77b5e90dc9852ca6113771e11e8382ce69473a75e313e41665de7cbe';
export const MAX_WITHDRAWAL_AUTH_WINDOW_MS = 5 * 60_000;
export const MAX_QUOTE_DEADLINE_EXTENSION_MS = 72 * 60 * 60 * 1000;
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export const PRIVATE_USDC_ASSET_ID = 'nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1';
export const BNB_USDT_TOKEN_ADDRESS = '0x55d398326f99059ff775485246999027b3197955';
export const BNB_USDC_TOKEN_ADDRESS = '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d';
export const BNB_USDT_DEPRECATED_ASSET_ID = 'nep245:v2_1.omni.hot.tg:56_2CMMyVTGZkeyNZTSvS5sarzfir6g';
export const BNB_USDT_ASSET_ID = 'nep141:bnb-0x55d398326f99059ff775485246999027b3197955.omdep.near';
export const BNB_USDC_ASSET_ID = 'nep141:bnb-0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d.omdep.near';

export const BNB_CONFIDENTIAL_ORIGINS: readonly ConfidentialOriginAsset[] = [
  {
    key: 'USDT_BSC',
    symbol: 'USDT',
    chain: 'evm',
    network: 'bsc',
    tokenAddress: BNB_USDT_TOKEN_ADDRESS,
    assetId: BNB_USDT_ASSET_ID,
    signedAssetIds: [BNB_USDT_ASSET_ID, BNB_USDT_DEPRECATED_ASSET_ID],
    decimals: 18,
    confirmations: 15,
  },
  {
    key: 'USDC_BSC',
    symbol: 'USDC',
    chain: 'evm',
    network: 'bsc',
    tokenAddress: BNB_USDC_TOKEN_ADDRESS,
    assetId: BNB_USDC_ASSET_ID,
    signedAssetIds: [BNB_USDC_ASSET_ID],
    decimals: 18,
    confirmations: 15,
  },
];

export const MAINNET_EARN_INSTRUMENTS: readonly EarnInstrument[] = [
  {
    key: 'GTUSDCP_BASE',
    label: 'Gauntlet USDC Prime',
    protocol: 'Gauntlet',
    symbol: 'gtUSDCp',
    blockchain: 'base',
    assetId: 'nep141:base-0x0bb69b79bc829e1cfcc34a740110886d98d2bd14.omft.near',
    vaultLayers: [
      { contract: '0x0bb69b79bc829e1cfcc34a740110886d98d2bd14', decimals: 18 },
      { contract: '0xee8f4ec5672f09119b96ab6fb59c27e1b7e44b61', decimals: 18 },
    ],
    assetContract: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
    decimals: 18,
    assetDecimals: 6,
    baseSymbol: 'USDC',
    defaultEnabled: true,
  },
];

const EARN_BY_KEY = new Map(MAINNET_EARN_INSTRUMENTS.map((item) => [item.key, item]));
const EARN_BY_ASSET = new Map(MAINNET_EARN_INSTRUMENTS.map((item) => [item.assetId, item]));
const BNB_BY_KEY = new Map(BNB_CONFIDENTIAL_ORIGINS.map((item) => [item.key, item]));
const CONVERT_TO_ASSETS_SELECTOR = '0x07a2d13a';
const MAX_UINT256 = (1n << 256n) - 1n;

export function findEarnInstrument(keyOrAssetId: string): EarnInstrument | null {
  return EARN_BY_KEY.get(keyOrAssetId) ?? EARN_BY_ASSET.get(keyOrAssetId) ?? null;
}

export function findBnbConfidentialOrigin(key: string): ConfidentialOriginAsset | null {
  return BNB_BY_KEY.get(key) ?? null;
}

export function isEarnAssetId(assetId: string): boolean {
  return EARN_BY_ASSET.has(assetId);
}

export function defaultEarnInstrument(): EarnInstrument {
  return MAINNET_EARN_INSTRUMENTS.find((item) => item.defaultEnabled) ?? MAINNET_EARN_INSTRUMENTS[0]!;
}

export function confidentialImtAssetId(assetId: string): string {
  return `imt:${INTENTS_FAR_IMT_MINTER}:${assetId}`;
}

export function resolveEarnInstruments(tokens: readonly OneClickToken[]): ResolvedEarnInstrument[] {
  const byId = new Map(tokens.map((t) => [t.assetId, t]));
  return MAINNET_EARN_INSTRUMENTS.map((item) => {
    const live = byId.get(item.assetId);
    return {
      ...item,
      decimals: live && Number.isInteger(live.decimals) ? live.decimals : item.decimals,
      available: Boolean(live),
    };
  });
}

export function deriveEd25519SignerId(publicKey: string): string | null {
  if (typeof publicKey !== 'string' || !/^ed25519:[1-9A-HJ-NP-Za-km-z]{32,64}$/.test(publicKey)) return null;
  try {
    const bytes = base58.decode(publicKey.slice('ed25519:'.length));
    if (bytes.length !== 32) return null;
    return Buffer.from(bytes).toString('hex');
  } catch {
    return null;
  }
}

export function verifyEd25519Signature(publicKey: string, message: string | Uint8Array, signature: string): boolean {
  if (typeof publicKey !== 'string' || !publicKey.startsWith('ed25519:')) return false;
  if (typeof signature !== 'string' || !signature.startsWith('ed25519:')) return false;
  try {
    const pkBytes = base58.decode(publicKey.slice('ed25519:'.length));
    const sigBytes = base58.decode(signature.slice('ed25519:'.length));
    if (pkBytes.length !== 32 || sigBytes.length !== 64) return false;
    const key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(pkBytes)]),
      format: 'der',
      type: 'spki',
    });
    const data = typeof message === 'string' ? Buffer.from(message, 'utf8') : Buffer.from(message);
    return verify(null, data, key, Buffer.from(sigBytes));
  } catch {
    return false;
  }
}

export function decodeVersionedNonce(nonceB64: string): DecodedVersionedNonce | null {
  if (typeof nonceB64 !== 'string' || nonceB64.length === 0) return null;
  const buf = Buffer.from(nonceB64, 'base64');
  if (buf.length !== 32 || buf.toString('base64') !== nonceB64) return null;
  const magicHex = buf.subarray(0, 4).toString('hex');
  if (magicHex !== '5628f6c6') return null;
  const version = buf[4]!;
  if (version !== 0) return null;
  const saltHex = buf.subarray(5, 9).toString('hex');
  const deadlineNs = buf.readBigUInt64LE(9);
  const deadlineMs = Number(deadlineNs / 1_000_000n);
  if (!Number.isFinite(deadlineMs) || deadlineMs <= 0) return null;
  return {
    magicHex,
    version,
    saltHex,
    deadlineNs,
    deadlineIso: new Date(deadlineMs).toISOString(),
  };
}

export function validateRawEd25519MultiPayload(
  value: unknown,
  expected: { signerId?: string; verifyingContract?: string; emptyIntents?: boolean } = {},
): { ok: true; payload: RawEd25519SignedPayload; signerId: string } | { ok: false; reason: string } {
  if (!value || typeof value !== 'object') return { ok: false, reason: 'invalid_object' };
  const candidate = value as Record<string, unknown>;
  if (candidate.standard !== 'raw_ed25519') return { ok: false, reason: 'standard' };
  for (const field of ['payload', 'public_key', 'signature'] as const) {
    if (typeof candidate[field] !== 'string' || candidate[field].trim().length === 0) {
      return { ok: false, reason: `missing_${field}` };
    }
  }
  const derivedSignerId = deriveEd25519SignerId(candidate.public_key as string);
  if (!derivedSignerId) return { ok: false, reason: 'public_key_format' };
  if (!/^ed25519:[1-9A-HJ-NP-Za-km-z]{64,100}$/.test(candidate.signature as string)) return { ok: false, reason: 'signature_format' };
  try {
    if (base58.decode((candidate.signature as string).slice('ed25519:'.length)).length !== 64) {
      return { ok: false, reason: 'signature_length' };
    }
  } catch {
    return { ok: false, reason: 'signature_format' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate.payload as string);
  } catch {
    return { ok: false, reason: 'payload_json' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, reason: 'payload_object' };
  const body = parsed as Record<string, unknown>;
  for (const field of ['deadline', 'nonce', 'signer_id', 'verifying_contract'] as const) {
    if (typeof body[field] !== 'string' || body[field].trim().length === 0) {
      return { ok: false, reason: `payload_${field}` };
    }
  }
  if (body.signer_id !== derivedSignerId) return { ok: false, reason: 'signer_key_mismatch' };
  if (expected.signerId && body.signer_id !== expected.signerId) return { ok: false, reason: 'signer_mismatch' };
  if (expected.verifyingContract && body.verifying_contract !== expected.verifyingContract) {
    return { ok: false, reason: 'verifying_contract_mismatch' };
  }
  if (expected.emptyIntents) {
    if (!Array.isArray(body.intents) || body.intents.length !== 0) return { ok: false, reason: 'intents_must_be_empty' };
  }
  return { ok: true, payload: candidate as unknown as RawEd25519SignedPayload, signerId: derivedSignerId };
}

export function validateWebAuthnMultiPayload(value: unknown): { ok: true; payload: WebAuthnSignedPayload } | { ok: false; reason: string } {
  if (!value || typeof value !== 'object') return { ok: false, reason: 'invalid_object' };
  const candidate = value as Record<string, unknown>;
  if (candidate.standard !== 'webauthn') return { ok: false, reason: 'standard' };
  for (const field of ['payload', 'public_key', 'signature', 'authenticator_data', 'client_data_json'] as const) {
    if (typeof candidate[field] !== 'string' || candidate[field].trim().length === 0) {
      return { ok: false, reason: `missing_${field}` };
    }
  }
  if (!/^p256:[1-9A-HJ-NP-Za-km-z]+$/.test(candidate.public_key as string)) return { ok: false, reason: 'public_key_format' };
  if (!/^p256:[1-9A-HJ-NP-Za-km-z]+$/.test(candidate.signature as string)) return { ok: false, reason: 'signature_format' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate.payload as string);
  } catch {
    return { ok: false, reason: 'payload_json' };
  }
  if (!parsed || typeof parsed !== 'object') return { ok: false, reason: 'payload_object' };
  const body = parsed as Record<string, unknown>;
  for (const field of ['deadline', 'nonce', 'signer_id', 'verifying_contract'] as const) {
    if (typeof body[field] !== 'string' || body[field].trim().length === 0) {
      return { ok: false, reason: `payload_${field}` };
    }
  }
  return { ok: true, payload: candidate as unknown as WebAuthnSignedPayload };
}

export function validateWithdrawalIntentPayload(
  rawPayload: unknown,
  expected: ExpectedWithdrawalIntent,
): { ok: true; decoded: ValidatedWithdrawalIntent } | { ok: false; reason: string } {
  if (typeof rawPayload !== 'string' || rawPayload.trim().length === 0) return { ok: false, reason: 'payload_type' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawPayload);
  } catch {
    return { ok: false, reason: 'payload_json' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, reason: 'payload_object' };
  const body = parsed as Record<string, unknown>;
  const allowedTop = new Set(['verifying_contract', 'signer_id', 'deadline', 'nonce', 'intents']);
  for (const key of Object.keys(body)) {
    if (!allowedTop.has(key)) return { ok: false, reason: `unexpected_field:${key}` };
  }
  if (body.verifying_contract !== 'intents.far') return { ok: false, reason: 'verifying_contract' };
  if (body.signer_id !== expected.signerId) return { ok: false, reason: 'signer_id' };
  if (typeof body.deadline !== 'string' || body.deadline !== expected.quoteDeadline) return { ok: false, reason: 'deadline' };
  const deadlineMs = Date.parse(body.deadline);
  const requestedMs = Date.parse(expected.requestedDeadline);
  if (!Number.isFinite(deadlineMs) || !Number.isFinite(requestedMs)) return { ok: false, reason: 'deadline_format' };
  if (deadlineMs > requestedMs + MAX_QUOTE_DEADLINE_EXTENSION_MS) return { ok: false, reason: 'deadline_too_far' };
  const nonce = decodeVersionedNonce(String(body.nonce ?? ''));
  if (!nonce) return { ok: false, reason: 'nonce_format' };
  if (nonce.saltHex !== INTENTS_FAR_SALT_HEX) return { ok: false, reason: 'nonce_salt' };
  if (Math.abs(Date.parse(nonce.deadlineIso) - deadlineMs) > 1_000) return { ok: false, reason: 'nonce_deadline' };
  if (!Array.isArray(body.intents) || body.intents.length !== 1) return { ok: false, reason: 'intents_count' };
  const item = body.intents[0] as Record<string, unknown> | null;
  if (!item || typeof item !== 'object' || Array.isArray(item)) return { ok: false, reason: 'intent_item' };
  const allowedItem = new Set(['intent', 'receiver_id', 'tokens']);
  for (const key of Object.keys(item)) {
    if (!allowedItem.has(key)) return { ok: false, reason: `unexpected_intent_field:${key}` };
  }
  if (item.intent !== 'transfer') return { ok: false, reason: 'intent_kind' };
  if (item.receiver_id !== expected.depositAddress) return { ok: false, reason: 'receiver_id' };
  if (!item.tokens || typeof item.tokens !== 'object' || Array.isArray(item.tokens)) return { ok: false, reason: 'tokens' };
  const tokenEntries = Object.entries(item.tokens as Record<string, unknown>);
  if (tokenEntries.length !== 1) return { ok: false, reason: 'tokens_count' };
  const expectedTokenId = confidentialImtAssetId(expected.earnAssetId);
  const [tokenId, amount] = tokenEntries[0]!;
  if (tokenId !== expectedTokenId) return { ok: false, reason: 'token_id' };
  if (amount !== expected.amountUnits) return { ok: false, reason: 'amount' };
  return {
    ok: true,
    decoded: {
      verifyingContract: 'intents.far',
      signerId: expected.signerId,
      deadline: body.deadline,
      nonce,
      receiverId: expected.depositAddress,
      tokenId,
      amountUnits: expected.amountUnits,
    },
  };
}

export function computeWithdrawalAuthExpiry(nowMs: number, quoteDeadlineIso: string, maxWindowMs = MAX_WITHDRAWAL_AUTH_WINDOW_MS): string | null {
  const quoteMs = Date.parse(quoteDeadlineIso);
  if (!Number.isFinite(quoteMs) || quoteMs <= nowMs) return null;
  const capped = Math.min(nowMs + maxWindowMs, quoteMs);
  return new Date(capped).toISOString();
}

export function buildConfidentialEarnDepositQuote(input: {
  dry: boolean;
  originAssetId: string;
  amount: string;
  refundAddress: string;
  confidentialRecipient: string;
  deadlineIso: string;
  earnInstrumentKey?: string;
  destinationAssetId?: string;
  confidentiality?: Exclude<ConfidentialityMode, 'public'>;
  slippageBps?: number;
  depositMode?: 'SIMPLE' | 'MEMO';
  appFees?: Array<{ recipient: string; fee: number }>;
}): QuoteRequest {
  const earn = input.earnInstrumentKey ? findEarnInstrument(input.earnInstrumentKey) : defaultEarnInstrument();
  if (!earn) throw new Error(`unknown earn instrument ${input.earnInstrumentKey}`);
  return {
    dry: input.dry,
    swapType: 'EXACT_INPUT',
    slippageTolerance: input.slippageBps ?? 100,
    originAsset: input.originAssetId,
    depositType: 'ORIGIN_CHAIN',
    ...(input.depositMode ? { depositMode: input.depositMode } : {}),
    destinationAsset: input.destinationAssetId ?? earn.assetId,
    amount: input.amount,
    refundTo: input.refundAddress,
    refundType: 'ORIGIN_CHAIN',
    recipient: input.confidentialRecipient,
    recipientType: 'CONFIDENTIAL_INTENTS',
    confidentiality: input.confidentiality ?? 'basic',
    deadline: input.deadlineIso,
    ...(input.appFees?.length ? { appFees: input.appFees } : {}),
  };
}

export function buildConfidentialEarnRedeemQuote(input: {
  dry: boolean;
  earnAssetId: string;
  destinationAssetId: string;
  amount: string;
  confidentialAccountId: string;
  recipient: string;
  recipientType: QuoteRecipientType;
  deadlineIso: string;
  confidentiality?: Exclude<ConfidentialityMode, 'public'>;
  slippageBps?: number;
  swapType?: 'EXACT_INPUT' | 'EXACT_OUTPUT';
  appFees?: Array<{ recipient: string; fee: number }>;
}): QuoteRequest {
  return {
    dry: input.dry,
    swapType: input.swapType ?? 'EXACT_INPUT',
    slippageTolerance: input.slippageBps ?? 100,
    originAsset: input.earnAssetId,
    depositType: 'CONFIDENTIAL_INTENTS',
    destinationAsset: input.destinationAssetId,
    amount: input.amount,
    refundTo: input.confidentialAccountId,
    refundType: 'CONFIDENTIAL_INTENTS',
    recipient: input.recipient,
    recipientType: input.recipientType,
    confidentiality: input.confidentiality ?? 'basic',
    deadline: input.deadlineIso,
    ...(input.appFees?.length ? { appFees: input.appFees } : {}),
  };
}

export function encodeConvertToAssetsCall(amount: bigint): string {
  if (amount < 0n || amount > MAX_UINT256) throw new Error('uint256 out of range');
  return `${CONVERT_TO_ASSETS_SELECTOR}${amount.toString(16).padStart(64, '0')}`;
}

export function decodeUint256Hex(hex: unknown): bigint | null {
  if (typeof hex !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(hex)) return null;
  return BigInt(hex);
}

export function agreeOnUsdcUnits(a: bigint | null, b: bigint | null): bigint | null {
  if (a === null || b === null || a < 0n || b < 0n) return null;
  return a === b ? a : null;
}

export function createJsonRpcVaultClient(url: string, fetchImpl: typeof fetch = fetch, timeoutMs = 10_000): VaultRpcClient {
  const rpc = async (method: string, params: unknown[]): Promise<string> => {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
    if (!res.ok) throw new Error(`rpc status ${res.status}`);
    const body = (await res.json()) as { result?: unknown; error?: unknown };
    if (body.error || typeof body.result !== 'string') throw new Error('rpc error');
    return body.result;
  };
  return {
    async blockNumber(): Promise<bigint> {
      const parsed = decodeUint256Hex(await rpc('eth_blockNumber', []));
      if (parsed === null || parsed <= 0n) throw new Error('invalid block number');
      return parsed;
    },
    ethCall(to: string, data: string, blockTag: string): Promise<string> {
      return rpc('eth_call', [{ to, data }, blockTag]);
    },
  };
}

async function convertThroughLayers(rawAmount: bigint, layers: readonly EarnVaultLayer[], rpc: VaultRpcClient, blockTag: string): Promise<bigint | null> {
  let current = rawAmount;
  for (const layer of layers) {
    const hex = await rpc.ethCall(layer.contract, encodeConvertToAssetsCall(current), blockTag);
    const next = decodeUint256Hex(hex);
    if (next === null) return null;
    current = next;
  }
  return current;
}

export async function valueEarnSharesAtPinnedBlock(
  rawShares: string,
  instrument: EarnInstrument,
  rpcA: VaultRpcClient,
  rpcB: VaultRpcClient,
): Promise<ValuedEarnPosition | null> {
  if (!/^\d+$/.test(rawShares) || instrument.vaultLayers.length === 0) return null;
  const amount = BigInt(rawShares);
  if (amount > MAX_UINT256) return null;
  if (amount === 0n) return { blockNumber: 0n, usdcUnits: 0n };
  try {
    const [blockA, blockB] = await Promise.all([rpcA.blockNumber(), rpcB.blockNumber()]);
    const pinned = blockA < blockB ? blockA : blockB;
    const blockTag = `0x${pinned.toString(16)}`;
    const [valA, valB] = await Promise.all([
      convertThroughLayers(amount, instrument.vaultLayers, rpcA, blockTag),
      convertThroughLayers(amount, instrument.vaultLayers, rpcB, blockTag),
    ]);
    const agreed = agreeOnUsdcUnits(valA, valB);
    if (agreed === null) return null;
    return { blockNumber: pinned, usdcUnits: agreed };
  } catch {
    return null;
  }
}
