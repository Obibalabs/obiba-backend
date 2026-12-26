import { num, typedData, type TypedData } from 'starknet';
import { normalizeHex } from './assets';
import { strk20Felt } from './strk20-invoke';
import type { StarknetChainClient } from './types';

const ADDRESS_LIMIT = (1n << 251n) - 256n;
const MAX_U128 = (1n << 128n) - 1n;
const VALID_MAGIC = BigInt('0x56414c4944');
const HEX_FELT = /^0x[0-9a-fA-F]{1,64}$/;

export interface BusinessDepositClaimInput {
  chainId: string;
  depositId: string;
  businessId: string;
  senderAddress: string;
  recipientAddress: string;
  assetAddress: string;
  expectedAmountUnits: string;
  expiresAtUnix: number;
}

export function businessDepositScanner(chainId: string): string {
  return `starknet_custody:${normalizeHex(chainId)}`;
}

function chainIdShortString(chainId: string): string {
  const felt = strk20Felt(chainId);
  const digits = felt.slice(2);
  const text = Buffer.from(digits.length % 2 ? '0' + digits : digits, 'hex').toString('utf8');
  if (felt === '0x0' || !/^[\x20-\x7e]{1,31}$/.test(text) || normalizeHex('0x' + Buffer.from(text, 'utf8').toString('hex')) !== felt) {
    throw new Error('Invalid chainId for business deposit claim');
  }
  return text;
}

function checkedAddress(value: string): string {
  const felt = strk20Felt(value, ADDRESS_LIMIT);
  if (felt === '0x0') throw new Error('Invalid address for business deposit claim');
  return felt;
}

function checkedU128(value: string | number): string {
  const n = typeof value === 'number' ? BigInt(Math.trunc(value)) : BigInt(value);
  if (n <= 0n || n > MAX_U128) throw new Error('Invalid u128 for business deposit claim');
  return n.toString();
}

export function buildBusinessDepositClaimTypedData(input: BusinessDepositClaimInput): TypedData {
  if (!input.depositId || !input.businessId) throw new Error('Missing depositId or businessId');
  if (!Number.isSafeInteger(input.expiresAtUnix) || input.expiresAtUnix <= 0) {
    throw new Error('Invalid expiresAtUnix for business deposit claim');
  }
  return {
    domain: {
      name: 'Obiba Business Deposit',
      version: '1',
      chainId: chainIdShortString(input.chainId),
      revision: '1',
    },
    primaryType: 'BusinessDepositClaim',
    types: {
      StarknetDomain: [
        { name: 'name', type: 'shortstring' },
        { name: 'version', type: 'shortstring' },
        { name: 'chainId', type: 'shortstring' },
        { name: 'revision', type: 'shortstring' },
      ],
      BusinessDepositClaim: [
        { name: 'deposit_id', type: 'string' },
        { name: 'business_id', type: 'string' },
        { name: 'sender', type: 'ContractAddress' },
        { name: 'recipient', type: 'ContractAddress' },
        { name: 'asset', type: 'ContractAddress' },
        { name: 'amount_units', type: 'u128' },
        { name: 'expires_at', type: 'u128' },
      ],
    },
    message: {
      deposit_id: input.depositId,
      business_id: input.businessId,
      sender: checkedAddress(input.senderAddress),
      recipient: checkedAddress(input.recipientAddress),
      asset: checkedAddress(input.assetAddress),
      amount_units: checkedU128(input.expectedAmountUnits),
      expires_at: checkedU128(input.expiresAtUnix),
    },
  };
}

export function businessDepositClaimHash(input: BusinessDepositClaimInput): string {
  const td = buildBusinessDepositClaimTypedData(input);
  return normalizeHex(num.toHex(typedData.getMessageHash(td, checkedAddress(input.senderAddress))));
}

export function normalizeClaimSignature(signature: readonly string[]): string[] | null {
  if (!Array.isArray(signature) || signature.length < 1 || signature.length > 16) return null;
  const out: string[] = [];
  for (const part of signature) {
    if (typeof part !== 'string' || !HEX_FELT.test(part.trim())) return null;
    try {
      out.push(strk20Felt(part.trim()));
    } catch {
      return null;
    }
  }
  return out;
}

export async function verifyBusinessDepositSignature(
  chain: Pick<StarknetChainClient, 'callContract'>,
  input: BusinessDepositClaimInput,
  signature: readonly string[],
): Promise<boolean> {
  const normalized = normalizeClaimSignature(signature);
  if (!normalized) return false;
  const digest = businessDepositClaimHash(input);
  const sender = checkedAddress(input.senderAddress);
  const length = '0x' + normalized.length.toString(16);
  const res = await chain.callContract(sender, 'is_valid_signature', [digest, length, ...normalized]);
  if (!res || res.length === 0 || !res[0]) return false;
  try {
    return BigInt(res[0]) === VALID_MAGIC;
  } catch {
    return false;
  }
}
