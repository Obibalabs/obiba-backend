import { hash } from 'starknet';
import { normalizeHex, splitU256, validateAssetAmount } from './assets';
import { outsideExecution, type OutsideCall } from './outside';
import type { StarknetCallPayload, SupportedAsset } from './types';

const approveSelector = hash.getSelectorFromName('approve');
const drawSelector = hash.getSelectorFromName('public_transfer_external_idempotent');

export const DRAW_WINDOW_SECONDS = 86_400;

export interface NetworkDrawRequest {
  chainId: string;
  asset: SupportedAsset;
  gatewayAddress: string;
  accountAddress: string;
  custodyAddress: string;
  opId: string;
  amountUnits: bigint;
  nonce: string;
  executeBefore: number;
}

export function networkDrawKey(nonce: string, scope?: string | null): string {
  const base = 'network-draw:' + normalizeHex(nonce);
  return scope ? `${base}:${scope}` : base;
}

export function networkDrawCalls(input: {
  asset: SupportedAsset;
  gatewayAddress: string;
  custodyAddress: string;
  opId: string;
  amountUnits: bigint;
}): OutsideCall[] {
  const [low, high] = splitU256(input.amountUnits);
  return [
    {
      to: normalizeHex(input.asset.address),
      selector: approveSelector,
      calldata: [normalizeHex(input.gatewayAddress), low, high],
    },
    {
      to: normalizeHex(input.gatewayAddress),
      selector: drawSelector,
      calldata: [normalizeHex(input.opId), normalizeHex(input.custodyAddress), low, high],
    },
  ];
}

export function networkDrawAuthorization(input: NetworkDrawRequest): {
  digest: string;
  nonce: string;
  calldata: string[];
  calls: OutsideCall[];
} {
  validateAssetAmount(input.asset, input.amountUnits, false);
  const account = normalizeHex(input.accountAddress);
  const custody = normalizeHex(input.custodyAddress);
  if (BigInt(custody) === 0n || custody === account || custody === normalizeHex(input.asset.address) ||
      custody === normalizeHex(input.gatewayAddress)) {
    throw new Error('Invalid draw destination');
  }
  const calls = networkDrawCalls({
    asset: input.asset,
    gatewayAddress: input.gatewayAddress,
    custodyAddress: custody,
    opId: input.opId,
    amountUnits: input.amountUnits,
  });
  const { digest, nonce, calldata } = outsideExecution({
    chainId: input.chainId,
    account,
    nonce: input.nonce,
    executeAfter: 0,
    executeBefore: input.executeBefore,
    calls,
  });
  return { digest, nonce, calldata, calls };
}

export function networkDrawPayload(input: {
  accountAddress: string;
  calldata: string[];
  signature: string[];
}): StarknetCallPayload {
  return {
    contractAddress: normalizeHex(input.accountAddress),
    entrypoint: 'execute_from_outside',
    calldata: [...input.calldata, '0x' + input.signature.length.toString(16), ...input.signature],
  };
}
