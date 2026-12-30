import { ec, hash } from 'starknet';
import { hexEquals, normalizeHex, splitU256 } from './assets';
import type { StarknetCallPayload } from './types';

export type StarkSignature = [string, string];
export type CouncilAction = 'BEGIN' | 'OBJECT';

export interface CouncilRequest {
  chainId: string;
  council: string;
  action: CouncilAction;
  account: string;
  x: bigint;
  y: bigint;
  nonce: bigint;
}

export interface CouncilAccount {
  guardian: string;
  passkeyX: bigint;
  passkeyY: bigint;
  nonce: bigint;
  waiting: boolean;
  pendingX: bigint;
  pendingY: bigint;
  readyAt: number;
}

export type ContractCall = (address: string, method: string, calldata: string[]) => Promise<string[]>;

export const COUNCIL_DELAY_SECONDS = 43_200;
const short = (s: string) => `0x${Buffer.from(s, 'ascii').toString('hex')}`;
const hex = (n: bigint) => `0x${n.toString(16)}`;

export function councilDigest(c: CouncilRequest): string {
  return hash.computePoseidonHashOnElements([
    short('OBIBA_RECOVERY_V1'), c.chainId, c.council, short(c.action), c.account, ...splitU256(c.x), ...splitU256(c.y), hex(c.nonce),
  ]);
}

export function signCouncil(secret: string, digest: string): StarkSignature {
  const s = ec.starkCurve.sign(digest, secret);
  return [hex(s.r), hex(s.s)];
}

export function councilSignatureValid(publicKey: string, digest: string, signature: StarkSignature): boolean {
  try {
    const [r, s] = signature.map(BigInt) as [bigint, bigint];
    const sig = new ec.starkCurve.Signature(r, s);
    const x = BigInt(publicKey).toString(16).padStart(64, '0');
    return ['02', '03'].some((prefix) => ec.starkCurve.verify(sig, digest.slice(2).padStart(64, '0'), `${prefix}${x}`));
  } catch {
    return false;
  }
}

export async function readCouncilAccount(call: ContractCall, council: string, account: string): Promise<CouncilAccount> {
  const [state, passkey, recovery, nonce] = await Promise.all([
    call(account, 'get_recovery_state', []),
    call(account, 'get_passkey', []),
    call(account, 'get_recovery', []),
    call(council, 'nonce', [account]),
  ]);
  const wide = (felts: string[], at: number) => BigInt(felts[at]!) + (BigInt(felts[at + 1]!) << 128n);
  if (state.length < 5 || passkey.length < 5 || recovery.length < 9 || nonce.length < 1) throw new Error('savings account unreadable');
  return {
    guardian: normalizeHex(state[0]!),
    passkeyX: wide(passkey, 1),
    passkeyY: wide(passkey, 3),
    nonce: BigInt(nonce[0]!),
    waiting: BigInt(recovery[0]!) === 1n,
    pendingX: wide(recovery, 1),
    pendingY: wide(recovery, 3),
    readyAt: Number(BigInt(recovery[5]!)),
  };
}

export function councilBeginCall(council: string, account: string, x: bigint, y: bigint, guardian: StarkSignature, desks: readonly [StarkSignature, StarkSignature]): StarknetCallPayload {
  return {
    contractAddress: council,
    entrypoint: 'begin',
    calldata: [account, ...splitU256(x), ...splitU256(y), ...guardian, '0x2', ...desks.flat()],
  };
}

export function councilObjectCall(council: string, account: string, guardian: StarkSignature): StarknetCallPayload {
  return { contractAddress: council, entrypoint: 'object_as_guardian', calldata: [account, ...guardian] };
}

export function heldByCouncil(state: Pick<CouncilAccount, 'guardian'>, council: string): boolean {
  return hexEquals(state.guardian, council);
}
