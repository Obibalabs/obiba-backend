import {
  intentsPayoutTree,
  orderDigest,
  type IntentsPayoutLine,
  type TreasuryOrder,
} from '@obiba/domain';
import {
  checkExactInputAmounts,
  checkExactOutputAmounts,
  checkSignedQuote,
  confidentialImtAssetId,
  decodeVersionedNonce,
  INTENTS_FAR_SALT_HEX,
  INTENTS_NEAR_SALT_HEX,
  MAX_QUOTE_DEADLINE_EXTENSION_MS,
  type QuoteRequest,
  type QuoteResponse,
} from '@obiba/intents';
import type { ChainOrderView } from './chain';

export type SignerRefusal =
  | 'bad_request'
  | 'not_found'
  | 'chain_mismatch'
  | 'treasury_paused'
  | 'order_not_active'
  | 'run_not_funded'
  | 'bad_payroll'
  | 'bad_quote'
  | 'bad_payload'
  | 'fee_too_high'
  | 'already_signed'
  | 'budget_exceeded'
  | 'unavailable';

export class SignerRefused extends Error {
  constructor(readonly reason: SignerRefusal) {
    super(reason);
  }
}

export interface VerifyPolicy {
  networkId: string;
  treasury: string;
  quoteKey: string;
  allowedTokens: ReadonlySet<string>;
  maxLineFeeUnits: bigint;
  maxReturnFeeUnits: bigint;
  maxShieldFeeUnits: bigint;
  maxConfidentialLossUnits: bigint;
  maxSlippageBps: number;
  maxQuoteDeadlineMs: number;
}

export interface CheckedIntent {
  depositAddress: string;
  depositMemo: string | null;
  assetId: string;
  amountIn: string;
  amountOut: string | null;
  expiresAtMs: number;
}

const HEX16 = /^[0-9a-f]{32}$/;
const HEX32 = /^[0-9a-f]{64}$/;
const UINT_POS = /^[1-9]\d{0,38}$/;
const UINT_NONNEG = /^(0|[1-9]\d{0,19})$/;
const MAX_RUNS = 36;
const MAX_LINES = 1024;
const MAX_AUTH_WINDOW_MS = 5 * 60_000;
const TOP_KEYS = new Set(['verifying_contract', 'signer_id', 'deadline', 'nonce', 'intents']);
const ITEM_KEYS = new Set(['intent', 'receiver_id', 'tokens']);

function parseObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || raw.length === 0) throw new SignerRefused('bad_payload');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SignerRefused('bad_payload');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new SignerRefused('bad_payload');
  if (JSON.stringify(parsed) !== raw.replace(/\s/g, '')) throw new SignerRefused('bad_payload');
  return parsed as Record<string, unknown>;
}

function assertExactKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): void {
  const keys = Object.keys(obj);
  if (keys.length !== allowed.size) throw new SignerRefused('bad_payload');
  for (const key of keys) {
    if (!allowed.has(key)) throw new SignerRefused('bad_payload');
  }
}

export function verifyOrderAndRun(
  policy: VerifyPolicy,
  business: string,
  order: TreasuryOrder,
  run: number,
  expectedAccount: string,
): void {
  if (!HEX16.test(business)) throw new SignerRefused('bad_request');
  if (!order || typeof order !== 'object') throw new SignerRefused('bad_request');
  if (!HEX16.test(order.order_id) || !HEX32.test(order.root)) throw new SignerRefused('bad_request');
  if (order.route !== 'intents' || order.line_count !== 1) throw new SignerRefused('bad_payroll');
  if (!policy.allowedTokens.has(order.token)) throw new SignerRefused('bad_payroll');
  if (!UINT_POS.test(order.total)) throw new SignerRefused('bad_payroll');
  if (!UINT_NONNEG.test(order.first_at_ns) || !UINT_NONNEG.test(order.min_interval_ns) || !UINT_NONNEG.test(order.end_at_ns)) {
    throw new SignerRefused('bad_request');
  }
  if (!Number.isInteger(order.policy_version) || order.policy_version < 1) throw new SignerRefused('bad_request');
  if (!Number.isInteger(order.max_runs) || order.max_runs < 1 || order.max_runs > MAX_RUNS) throw new SignerRefused('bad_request');
  if (!Array.isArray(order.accounts) || order.accounts.length !== order.max_runs) throw new SignerRefused('bad_payroll');
  if (!Number.isInteger(run) || run < 0 || run >= order.max_runs) throw new SignerRefused('bad_request');
  if (order.accounts[run] !== expectedAccount) throw new SignerRefused('chain_mismatch');
}

function spendsOriginUnits(line: IntentsPayoutLine, originAsset: string): boolean {
  return line.recipientType === 'CONFIDENTIAL_INTENTS' || line.destinationAsset === originAsset;
}

export function verifyPayroll(order: TreasuryOrder, salt: string, lines: readonly IntentsPayoutLine[]): void {
  if (!HEX32.test(salt) || !Array.isArray(lines) || lines.length === 0 || lines.length > MAX_LINES) {
    throw new SignerRefused('bad_payroll');
  }
  for (const line of lines) {
    if (!line || typeof line !== 'object') throw new SignerRefused('bad_payroll');
    if (line.recipientType !== 'CONFIDENTIAL_INTENTS' && line.recipientType !== 'INTENTS' && line.recipientType !== 'DESTINATION_CHAIN') {
      throw new SignerRefused('bad_payroll');
    }
    if (typeof line.destinationAsset !== 'string' || line.destinationAsset.length === 0) throw new SignerRefused('bad_payroll');
    if (typeof line.recipient !== 'string' || line.recipient.length === 0) throw new SignerRefused('bad_payroll');
    if (typeof line.amount !== 'string' || !UINT_POS.test(line.amount)) throw new SignerRefused('bad_payroll');
  }
  let tree: { root: string };
  try {
    tree = intentsPayoutTree(lines, salt);
  } catch {
    throw new SignerRefused('bad_payroll');
  }
  if (tree.root !== order.root) throw new SignerRefused('bad_payroll');
  const originAsset = `nep141:${order.token}`;
  const known = lines.reduce((sum, line) => (spendsOriginUnits(line, originAsset) ? sum + BigInt(line.amount) : sum), 0n);
  if (BigInt(order.total) < known) throw new SignerRefused('bad_payroll');
}

export function verifyChainOrder(
  chain: ChainOrderView | null,
  policy: VerifyPolicy,
  business: string,
  order: TreasuryOrder,
  run: number,
  mode: 'spend' | 'shield' | 'return',
): void {
  if (!chain || typeof chain.digest !== 'string') throw new SignerRefused('chain_mismatch');
  let expectedDigest: string;
  try {
    expectedDigest = orderDigest(policy.networkId, policy.treasury, business, order).toString('hex');
  } catch {
    throw new SignerRefused('bad_request');
  }
  if (chain.digest !== expectedDigest) throw new SignerRefused('chain_mismatch');
  if (mode === 'spend' && chain.state !== 'active') throw new SignerRefused('order_not_active');
  if (mode === 'shield' && chain.state === 'paused') throw new SignerRefused('order_not_active');
  if (chain.run) {
    if (chain.run.number === run && (chain.run.inflight !== 0 || BigInt(chain.run.remaining) !== 0n)) {
      throw new SignerRefused('run_not_funded');
    }
    if (chain.run.number < run) throw new SignerRefused('run_not_funded');
  } else if (chain.runs <= run) {
    throw new SignerRefused('run_not_funded');
  }
}

export function verifyAuthPayload(rawPayload: unknown, signerId: string, now: number): string {
  const body = parseObject(rawPayload);
  assertExactKeys(body, TOP_KEYS);
  if (body.verifying_contract !== 'intents.near') throw new SignerRefused('bad_payload');
  if (body.signer_id !== signerId) throw new SignerRefused('bad_payload');
  if (typeof body.deadline !== 'string') throw new SignerRefused('bad_payload');
  const deadlineMs = Date.parse(body.deadline);
  if (!Number.isFinite(deadlineMs) || deadlineMs <= now || deadlineMs > now + MAX_AUTH_WINDOW_MS) {
    throw new SignerRefused('bad_payload');
  }
  const nonce = decodeVersionedNonce(String(body.nonce ?? ''));
  if (!nonce || nonce.saltHex !== INTENTS_NEAR_SALT_HEX) throw new SignerRefused('bad_payload');
  if (Math.abs(Date.parse(nonce.deadlineIso) - deadlineMs) > 1_000) throw new SignerRefused('bad_payload');
  if (!Array.isArray(body.intents) || body.intents.length !== 0) throw new SignerRefused('bad_payload');
  return rawPayload as string;
}

function verifyTransferPayload(
  rawPayload: unknown,
  expected: {
    verifyingContract: 'intents.near' | 'intents.far';
    nonceSaltHex: string;
    signerId: string;
    deadline: string;
    depositAddress: string;
    tokenId: string;
    amount: string;
  },
): string {
  const body = parseObject(rawPayload);
  assertExactKeys(body, TOP_KEYS);
  if (body.verifying_contract !== expected.verifyingContract) throw new SignerRefused('bad_payload');
  if (body.signer_id !== expected.signerId) throw new SignerRefused('bad_payload');
  if (typeof body.deadline !== 'string' || body.deadline !== expected.deadline) throw new SignerRefused('bad_payload');
  const deadlineMs = Date.parse(body.deadline);
  if (!Number.isFinite(deadlineMs)) throw new SignerRefused('bad_payload');
  const nonce = decodeVersionedNonce(String(body.nonce ?? ''));
  if (!nonce || nonce.saltHex !== expected.nonceSaltHex) throw new SignerRefused('bad_payload');
  if (Math.abs(Date.parse(nonce.deadlineIso) - deadlineMs) > 1_000) throw new SignerRefused('bad_payload');
  if (!Array.isArray(body.intents) || body.intents.length !== 1) throw new SignerRefused('bad_payload');
  const item = body.intents[0];
  if (!item || typeof item !== 'object' || Array.isArray(item)) throw new SignerRefused('bad_payload');
  const record = item as Record<string, unknown>;
  assertExactKeys(record, ITEM_KEYS);
  if (record.intent !== 'transfer') throw new SignerRefused('bad_payload');
  if (record.receiver_id !== expected.depositAddress) throw new SignerRefused('bad_payload');
  if (!record.tokens || typeof record.tokens !== 'object' || Array.isArray(record.tokens)) throw new SignerRefused('bad_payload');
  const entries = Object.entries(record.tokens as Record<string, unknown>);
  if (entries.length !== 1) throw new SignerRefused('bad_payload');
  const [tokenId, amount] = entries[0]!;
  if (tokenId !== expected.tokenId || amount !== expected.amount) throw new SignerRefused('bad_payload');
  return rawPayload as string;
}

function checkQuoteEnvelope(
  quote: QuoteResponse,
  policy: VerifyPolicy,
  now: number,
  options: { allowCustomRecipientMsg: boolean },
): { deadline: string; expiresAtMs: number; depositAddress: string; depositMemo: string | null; confidentiality: 'basic' | 'advanced' } {
  if (!quote || typeof quote !== 'object' || !quote.quote || !quote.quoteRequest || typeof quote.signature !== 'string') {
    throw new SignerRefused('bad_quote');
  }
  const qr = quote.quoteRequest;
  if (qr.appFees !== undefined && (!Array.isArray(qr.appFees) || qr.appFees.length !== 0)) {
    throw new SignerRefused('bad_quote');
  }
  if (qr.depositMode !== undefined && qr.depositMode !== 'SIMPLE') throw new SignerRefused('bad_quote');
  if (!options.allowCustomRecipientMsg && qr.customRecipientMsg !== undefined) throw new SignerRefused('bad_quote');
  if (qr.confidentiality !== 'basic' && qr.confidentiality !== 'advanced') throw new SignerRefused('bad_quote');
  if (typeof qr.deadline !== 'string') throw new SignerRefused('bad_quote');
  const reqDeadlineMs = Date.parse(qr.deadline);
  if (!Number.isFinite(reqDeadlineMs) || reqDeadlineMs > now + policy.maxQuoteDeadlineMs) throw new SignerRefused('bad_quote');
  const deadline = quote.quote.deadline === undefined ? qr.deadline : String(quote.quote.deadline);
  const expiresAtMs = Date.parse(deadline);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now || expiresAtMs > reqDeadlineMs + MAX_QUOTE_DEADLINE_EXTENSION_MS) {
    throw new SignerRefused('bad_quote');
  }
  const depositAddress = quote.quote.depositAddress;
  if (typeof depositAddress !== 'string' || depositAddress.length === 0) throw new SignerRefused('bad_quote');
  const depositMemo = quote.quote.depositMemo === undefined ? null : String(quote.quote.depositMemo);
  return { deadline, expiresAtMs, depositAddress, depositMemo, confidentiality: qr.confidentiality };
}

function assertSigned(quote: QuoteResponse, sent: Partial<QuoteRequest>, originAsset: string, quoteKey: string): void {
  const check = checkSignedQuote(quote, sent, { signedAssetIds: [originAsset] }, quoteKey);
  if (!check.ok) throw new SignerRefused('bad_quote');
}

export function verifyShieldQuoteAndPayload(
  policy: VerifyPolicy,
  order: TreasuryOrder,
  accountId: string,
  quote: QuoteResponse,
  rawPayload: unknown,
  now: number,
): CheckedIntent {
  const originAsset = `nep141:${order.token}`;
  const env = checkQuoteEnvelope(quote, policy, now, { allowCustomRecipientMsg: false });
  assertSigned(
    quote,
    {
      dry: false,
      swapType: 'EXACT_INPUT',
      slippageTolerance: 0,
      originAsset,
      depositType: 'INTENTS',
      destinationAsset: originAsset,
      amount: order.total,
      refundTo: accountId,
      refundType: 'INTENTS',
      recipient: accountId,
      recipientType: 'CONFIDENTIAL_INTENTS',
      confidentiality: env.confidentiality,
    },
    originAsset,
    policy.quoteKey,
  );
  if (!checkExactInputAmounts(quote, { amount: order.total, slippageTolerance: 0 }).ok) {
    throw new SignerRefused('bad_quote');
  }
  const minOut = BigInt(String(quote.quote.minAmountOut));
  if (minOut + policy.maxShieldFeeUnits < BigInt(order.total)) throw new SignerRefused('fee_too_high');
  verifyTransferPayload(rawPayload, {
    verifyingContract: 'intents.near',
    nonceSaltHex: INTENTS_NEAR_SALT_HEX,
    signerId: accountId,
    deadline: env.deadline,
    depositAddress: env.depositAddress,
    tokenId: originAsset,
    amount: order.total,
  });
  return {
    depositAddress: env.depositAddress,
    depositMemo: env.depositMemo,
    assetId: originAsset,
    amountIn: order.total,
    amountOut: String(quote.quote.amountOut),
    expiresAtMs: env.expiresAtMs,
  };
}

export function verifyLineQuoteAndPayload(
  policy: VerifyPolicy,
  order: TreasuryOrder,
  accountId: string,
  line: IntentsPayoutLine,
  quote: QuoteResponse,
  rawPayload: unknown,
  now: number,
): CheckedIntent {
  const originAsset = `nep141:${order.token}`;
  const env = checkQuoteEnvelope(quote, policy, now, { allowCustomRecipientMsg: false });
  if (line.confidentiality && env.confidentiality !== line.confidentiality) throw new SignerRefused('bad_quote');
  let amountIn: bigint;
  let amountOut: string;
  if (line.recipientType === 'CONFIDENTIAL_INTENTS') {
    assertSigned(
      quote,
      {
        dry: false,
        swapType: 'EXACT_INPUT',
        slippageTolerance: 0,
        originAsset,
        depositType: 'CONFIDENTIAL_INTENTS',
        destinationAsset: line.destinationAsset,
        amount: line.amount,
        refundTo: accountId,
        refundType: 'CONFIDENTIAL_INTENTS',
        recipient: line.recipient,
        recipientType: 'CONFIDENTIAL_INTENTS',
        confidentiality: env.confidentiality,
      },
      originAsset,
      policy.quoteKey,
    );
    if (!checkExactInputAmounts(quote, { amount: line.amount, slippageTolerance: 0 }).ok) {
      throw new SignerRefused('bad_quote');
    }
    if (line.destinationAsset === originAsset) {
      const minOut = BigInt(String(quote.quote.minAmountOut));
      if (minOut + policy.maxConfidentialLossUnits < BigInt(line.amount)) throw new SignerRefused('fee_too_high');
    }
    amountIn = BigInt(line.amount);
    amountOut = String(quote.quote.amountOut);
  } else {
    const slippage = quote.quoteRequest.slippageTolerance;
    if (typeof slippage !== 'number' || !Number.isInteger(slippage) || slippage < 0 || slippage > policy.maxSlippageBps) {
      throw new SignerRefused('bad_quote');
    }
    assertSigned(
      quote,
      {
        dry: false,
        swapType: 'EXACT_OUTPUT',
        originAsset,
        depositType: 'CONFIDENTIAL_INTENTS',
        destinationAsset: line.destinationAsset,
        amount: line.amount,
        refundTo: accountId,
        refundType: 'CONFIDENTIAL_INTENTS',
        recipient: line.recipient,
        recipientType: line.recipientType,
        confidentiality: env.confidentiality,
      },
      originAsset,
      policy.quoteKey,
    );
    if (!checkExactOutputAmounts(quote, { amount: line.amount, slippageTolerance: slippage }).ok) {
      throw new SignerRefused('bad_quote');
    }
    amountIn = BigInt(String(quote.quote.amountIn));
    if (amountIn > BigInt(order.total)) throw new SignerRefused('budget_exceeded');
    if (line.destinationAsset === originAsset) {
      const lineAmount = BigInt(line.amount);
      if (amountIn > lineAmount && amountIn - lineAmount > policy.maxLineFeeUnits) {
        throw new SignerRefused('fee_too_high');
      }
    }
    amountOut = String(quote.quote.amountOut);
  }
  const tokenId = confidentialImtAssetId(originAsset);
  verifyTransferPayload(rawPayload, {
    verifyingContract: 'intents.far',
    nonceSaltHex: INTENTS_FAR_SALT_HEX,
    signerId: accountId,
    deadline: env.deadline,
    depositAddress: env.depositAddress,
    tokenId,
    amount: amountIn.toString(),
  });
  return {
    depositAddress: env.depositAddress,
    depositMemo: env.depositMemo,
    assetId: tokenId,
    amountIn: amountIn.toString(),
    amountOut,
    expiresAtMs: env.expiresAtMs,
  };
}

export function verifyReturnQuoteAndPayload(
  policy: VerifyPolicy,
  business: string,
  order: TreasuryOrder,
  accountId: string,
  returnAmount: string,
  quote: QuoteResponse,
  rawPayload: unknown,
  now: number,
): CheckedIntent {
  if (typeof returnAmount !== 'string' || !UINT_POS.test(returnAmount)) throw new SignerRefused('bad_request');
  if (BigInt(returnAmount) > BigInt(order.total)) throw new SignerRefused('budget_exceeded');
  const originAsset = `nep141:${order.token}`;
  const env = checkQuoteEnvelope(quote, policy, now, { allowCustomRecipientMsg: true });
  const slippage = quote.quoteRequest.slippageTolerance;
  if (typeof slippage !== 'number' || !Number.isInteger(slippage) || slippage < 0 || slippage > policy.maxSlippageBps) {
    throw new SignerRefused('bad_quote');
  }
  assertSigned(
    quote,
    {
      dry: false,
      swapType: 'EXACT_INPUT',
      slippageTolerance: slippage,
      originAsset,
      depositType: 'CONFIDENTIAL_INTENTS',
      destinationAsset: originAsset,
      amount: returnAmount,
      refundTo: accountId,
      refundType: 'CONFIDENTIAL_INTENTS',
      recipient: policy.treasury,
      recipientType: 'DESTINATION_CHAIN',
      confidentiality: env.confidentiality,
      customRecipientMsg: `business:${business}`,
    },
    originAsset,
    policy.quoteKey,
  );
  if (!checkExactInputAmounts(quote, { amount: returnAmount, slippageTolerance: slippage }).ok) {
    throw new SignerRefused('bad_quote');
  }
  const minOut = BigInt(String(quote.quote.minAmountOut));
  if (minOut + policy.maxReturnFeeUnits < BigInt(returnAmount)) throw new SignerRefused('fee_too_high');
  const tokenId = confidentialImtAssetId(originAsset);
  verifyTransferPayload(rawPayload, {
    verifyingContract: 'intents.far',
    nonceSaltHex: INTENTS_FAR_SALT_HEX,
    signerId: accountId,
    deadline: env.deadline,
    depositAddress: env.depositAddress,
    tokenId,
    amount: returnAmount,
  });
  return {
    depositAddress: env.depositAddress,
    depositMemo: env.depositMemo,
    assetId: tokenId,
    amountIn: returnAmount,
    amountOut: String(quote.quote.amountOut),
    expiresAtMs: env.expiresAtMs,
  };
}
