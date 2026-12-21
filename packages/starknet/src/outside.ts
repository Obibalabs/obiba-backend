import { hash } from 'starknet';
import { normalizeHex } from './assets';

export const FIELD_LIMIT = (1n << 251n) + 17n * (1n << 192n) + 1n;
export const ANY_CALLER = '0x' + Buffer.from('ANY_CALLER', 'ascii').toString('hex');
export const OUTSIDE_DOMAIN = '0x' + Buffer.from('OBIBA_OUTSIDE_V1', 'ascii').toString('hex');
export const CALLS_DOMAIN = '0x' + Buffer.from('OBIBA_CALLS_V1', 'ascii').toString('hex');

export interface OutsideCall {
  to: string;
  selector: string;
  calldata: string[];
}

export function felt(value: string): string {
  const result = normalizeHex(value);
  if (BigInt(result) >= FIELD_LIMIT) throw new Error('Invalid outside value');
  return result;
}

export function hashOutsideCalls(calls: OutsideCall[]): string {
  if (calls.length === 0) throw new Error('Invalid outside calls');
  const acc = [CALLS_DOMAIN, '0x' + calls.length.toString(16)];
  for (const call of calls) {
    acc.push(felt(call.to), felt(call.selector), hash.computePoseidonHashOnElements(call.calldata.map(felt)));
  }
  return normalizeHex(hash.computePoseidonHashOnElements(acc));
}

export function outsideExecution(input: {
  chainId: string;
  account: string;
  nonce: string;
  executeAfter: number;
  executeBefore: number;
  calls: OutsideCall[];
}): { digest: string; nonce: string; calldata: string[] } {
  if (!Number.isSafeInteger(input.executeAfter) || input.executeAfter < 0 ||
      !Number.isSafeInteger(input.executeBefore) || input.executeBefore <= input.executeAfter) {
    throw new Error('Invalid outside window');
  }
  const nonce = felt(input.nonce);
  if (nonce === '0x0') throw new Error('Invalid outside nonce');
  const account = felt(input.account);
  const after = '0x' + input.executeAfter.toString(16);
  const before = '0x' + input.executeBefore.toString(16);
  const callsHash = hashOutsideCalls(input.calls);
  const digest = normalizeHex(hash.computePoseidonHashOnElements([
    OUTSIDE_DOMAIN, felt(input.chainId), account, ANY_CALLER, nonce, after, before, callsHash,
  ]));
  const calldata = [ANY_CALLER, nonce, after, before, '0x' + input.calls.length.toString(16)];
  for (const call of input.calls) {
    calldata.push(felt(call.to), felt(call.selector), '0x' + call.calldata.length.toString(16), ...call.calldata.map(felt));
  }
  return { digest, nonce, calldata };
}
