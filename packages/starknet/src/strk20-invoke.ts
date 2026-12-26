import { constants, hash, num } from 'starknet';
import { CIRCLE_SEPOLIA_USDC, normalizeHex, SEPOLIA_STRK, splitU256 } from './assets';
import { savingsOperationSignature } from './savings-setup';
import type { Strk20Pool } from './strk20-pool';

const fieldLimit = (1n << 251n) + (17n << 192n) + 1n;
const addressLimit = (1n << 251n) - 256n;
export const STRK20_COMPILE_SELECTOR = hash.getSelectorFromName('compile_actions');
const applySelector = hash.getSelectorFromName('apply_actions');
const approveSelector = hash.getSelectorFromName('approve');
const gasNames = ['l1_gas', 'l1_data_gas', 'l2_gas'] as const;

export type Strk20GasBounds = Record<typeof gasNames[number], { max_amount: string; max_price_per_unit: string }>;
export type Strk20Invoke = {
  type: 'INVOKE';
  version: '0x3';
  sender_address: string;
  calldata: string[];
  signature: string[];
  nonce: string;
  resource_bounds: Strk20GasBounds;
  tip: '0x0';
  paymaster_data: [];
  account_deployment_data: [];
  nonce_data_availability_mode: 'L1';
  fee_data_availability_mode: 'L1';
  proof_facts?: string[];
  proof?: string;
};

export function strk20Felt(value: string, limit = fieldLimit): string {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{1,64}$/i.test(value) || BigInt(value) >= limit) {
    throw new Error('Invalid STRK20 transaction value');
  }
  return normalizeHex(value);
}

export const STARK_CURVE_ORDER = 0x800000000000010ffffffffffffffffb781126dcae7b2321e66a241adc64d2fn;
export const STRK20_VIEWING_KEY_LIMIT = STARK_CURVE_ORDER / 2n;

export function strk20ViewingKey(value: string): string {
  const viewer = strk20Felt(value);
  const scalar = BigInt(viewer);
  if (scalar === 0n || scalar >= STRK20_VIEWING_KEY_LIMIT) throw new Error('Invalid STRK20 viewing key');
  return viewer;
}

function address(value: string, pool: Strk20Pool): string {
  const normalized = strk20Felt(value, addressLimit);
  if (normalized === '0x0' || normalized === pool.address) throw new Error('Invalid STRK20 account');
  return normalized;
}

export function prepareInvoke(sender: string, calldata: string[], nonce: string, bounds: Strk20GasBounds, maxGasFee: bigint): Strk20Invoke {
  let maximumFee = 0n;
  const resource_bounds = { ...bounds };
  for (const name of gasNames) {
    const max_amount = strk20Felt(bounds[name].max_amount, 1n << 64n);
    const max_price_per_unit = strk20Felt(bounds[name].max_price_per_unit, 1n << 128n);
    maximumFee += BigInt(max_amount) * BigInt(max_price_per_unit);
    resource_bounds[name] = { max_amount, max_price_per_unit };
  }
  if (maximumFee > maxGasFee) throw new Error('STRK20 fee exceeds authorization');
  return {
    type: 'INVOKE', version: '0x3', sender_address: sender, calldata: calldata.map((x) => strk20Felt(x)),
    signature: [], nonce: strk20Felt(nonce), resource_bounds, tip: '0x0', paymaster_data: [],
    account_deployment_data: [], nonce_data_availability_mode: 'L1', fee_data_availability_mode: 'L1',
  };
}

export function strk20InvokeDigest(tx: Strk20Invoke): string {
  if (tx.type !== 'INVOKE' || tx.version !== '0x3' || tx.tip !== '0x0' || tx.paymaster_data.length ||
      tx.account_deployment_data.length || tx.nonce_data_availability_mode !== 'L1' || tx.fee_data_availability_mode !== 'L1') {
    throw new Error('Invalid STRK20 invocation');
  }
  const canonical = prepareInvoke(strk20Felt(tx.sender_address, addressLimit), tx.calldata, tx.nonce, tx.resource_bounds, 3n << 192n);
  const gas = (name: typeof gasNames[number]) => ({
    max_amount: BigInt(canonical.resource_bounds[name].max_amount),
    max_price_per_unit: BigInt(canonical.resource_bounds[name].max_price_per_unit),
  });
  const resourceBounds = { l1_gas: gas('l1_gas'), l1_data_gas: gas('l1_data_gas'), l2_gas: gas('l2_gas') };
  return strk20Felt(hash.calculateInvokeTransactionHash({
    senderAddress: canonical.sender_address, compiledCalldata: canonical.calldata, version: '0x3',
    chainId: constants.StarknetChainId.SN_SEPOLIA,
    nonce: canonical.nonce, resourceBounds, tip: 0n, paymasterData: [], accountDeploymentData: [],
    nonceDataAvailabilityMode: 0, feeDataAvailabilityMode: 0, proofFacts: tx.proof_facts?.map((x) => strk20Felt(x)),
  }));
}

export function prepareStrk20ProofInvoke(account: string, viewingKey: string, clientActions: string[], poolNonce: string, bounds: Strk20GasBounds, pool: Strk20Pool) {
  const viewer = strk20ViewingKey(viewingKey);
  if (clientActions.length < 2 || BigInt(strk20Felt(clientActions[0]!)) === 0n) {
    throw new Error('Invalid STRK20 proof invocation');
  }
  const inner = [address(account, pool), viewer, ...clientActions];
  return prepareInvoke(pool.address, ['0x1', pool.address, STRK20_COMPILE_SELECTOR, num.toHex(inner.length), ...inner], poolNonce, bounds, 0n);
}

export type Strk20AllowanceCall = { asset: 'USDC' | 'STRK'; allowance: bigint; maximumAllowance: bigint };

function approveCall(input: Strk20AllowanceCall, pool: Strk20Pool): string[] {
  if ((input.asset !== 'USDC' && input.asset !== 'STRK') || input.allowance < 0n ||
      input.allowance > input.maximumAllowance || input.allowance >= 1n << 128n) throw new Error('Invalid STRK20 allowance');
  const asset = input.asset === 'USDC' ? CIRCLE_SEPOLIA_USDC.address : SEPOLIA_STRK.address;
  return [asset, approveSelector, '0x3', pool.address, ...splitU256(input.allowance)];
}

export function prepareStrk20Allowance(input: {
  account: string; nonce: string; bounds: Strk20GasBounds; maxGasFee: bigint;
  asset: 'USDC' | 'STRK'; allowance: bigint; maximumAllowance: bigint; pool: Strk20Pool;
}) {
  return prepareInvoke(address(input.account, input.pool), ['0x1', ...approveCall(input, input.pool)],
    input.nonce, input.bounds, input.maxGasFee);
}

export function prepareStrk20Submission(input: {
  account: string; nonce: string; bounds: Strk20GasBounds; maxGasFee: bigint;
  applyCalldata: string[]; proofFacts: string[]; proof: string; pool: Strk20Pool;
  allowance?: Strk20AllowanceCall;
}) {
  if (input.applyCalldata.length < 2 || input.proofFacts.length === 0 || !input.proof) throw new Error('Missing STRK20 proof');
  const pool = input.pool;
  const apply = [pool.address, applySelector, num.toHex(input.applyCalldata.length), ...input.applyCalldata];
  const calls = input.allowance ? [approveCall(input.allowance, pool), apply] : [apply];
  const calldata = [num.toHex(calls.length), ...calls.flat()];
  const tx = prepareInvoke(address(input.account, pool), calldata, input.nonce, input.bounds, input.maxGasFee);
  return { ...tx, proof_facts: input.proofFacts.map((x) => strk20Felt(x)), proof: input.proof };
}

const sessionSignature = 0x3n;
const transferOperation = BigInt('0x' + Buffer.from('TRANSFER').toString('hex'));

export function strk20SignatureRevealsAmount(signature: readonly string[]): boolean {
  return signature.length > 6 && BigInt(signature[0]!) === sessionSignature &&
    BigInt(signature[3]!) === transferOperation && BigInt(signature[6]!) !== 0n;
}

export function strk20Signature(elements: string[]): string[] {
  if (elements.length !== 2) return savingsOperationSignature(elements);
  const signature = elements.map((element) => strk20Felt(element));
  if (signature.includes('0x0')) throw new Error('Invalid STRK20 signature');
  return signature;
}

export async function authorizeStrk20Invoke(
  tx: Strk20Invoke,
  expectedDigest: string,
  signature: string[],
  verifyPasskey: (digest: string, signature: string[]) => Promise<boolean>,
): Promise<Strk20Invoke> {
  const snapshot = structuredClone(tx);
  if (snapshot.signature.length || strk20InvokeDigest(snapshot) !== strk20Felt(expectedDigest)) {
    throw new Error('STRK20 authorization changed');
  }
  const validated = strk20Signature(signature);
  if (strk20SignatureRevealsAmount(validated)) throw new Error('STRK20 authorization reveals the amount');
  if (!(await verifyPasskey(expectedDigest, [...validated]))) throw new Error('STRK20 authorization rejected');
  return { ...snapshot, signature: validated };
}

export function strk20GasRequirement(bounds: Strk20GasBounds, maxGasFee: bigint): bigint {
  const ceiling = gasNames.reduce((total, name) =>
    total + BigInt(bounds[name].max_amount) * BigInt(bounds[name].max_price_per_unit), 0n);
  const padded = (ceiling * 5n + 3n) / 4n;
  return padded < maxGasFee ? padded : maxGasFee;
}
