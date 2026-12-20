import { hash } from 'starknet';
import { normalizeHex, STARKNET_SEPOLIA_CHAIN_ID } from './assets';

const FIELD_LIMIT = (1n << 251n) + 17n * (1n << 192n) + 1n;
const ANY_CALLER = '0x' + Buffer.from('ANY_CALLER', 'ascii').toString('hex');
const OUTSIDE_DOMAIN = '0x' + Buffer.from('OBIBA_OUTSIDE_V1', 'ascii').toString('hex');
const CALLS_DOMAIN = '0x' + Buffer.from('OBIBA_CALLS_V1', 'ascii').toString('hex');
const registerSelector = hash.getSelectorFromName('register_confidential_key');

function felt(value: string): string {
  const result = normalizeHex(value);
  if (BigInt(result) >= FIELD_LIMIT) throw new Error('Invalid setup value');
  return result;
}

export function savingsKeyAuthorization(input: {
  account: string;
  gateway: string;
  proof: string[];
  nonce: string;
  expires: number;
}) {
  if (input.proof.length !== 5 || !Number.isSafeInteger(input.expires) || input.expires <= 0) {
    throw new Error('Invalid setup request');
  }
  const proof = input.proof.map(felt);
  const nonce = felt(input.nonce);
  if (nonce === '0x0') throw new Error('Invalid setup nonce');
  const account = felt(input.account);
  const gateway = felt(input.gateway);
  const expires = '0x' + input.expires.toString(16);
  const callsHash = hash.computePoseidonHashOnElements([
    CALLS_DOMAIN, '0x1', gateway, registerSelector, hash.computePoseidonHashOnElements(proof),
  ]);
  const digest = normalizeHex(hash.computePoseidonHashOnElements([
    OUTSIDE_DOMAIN, STARKNET_SEPOLIA_CHAIN_ID, account, ANY_CALLER, nonce, '0x0', expires, callsHash,
  ]));
  const calldata = [ANY_CALLER, nonce, '0x0', expires, '0x1', gateway, registerSelector, '0x5', ...proof];
  return { digest, nonce, calldata };
}

export function savingsWebAuthnSignature(elements: string[]): string[] {
  if (elements.length < 9 || elements.length > 600 || elements[0] !== '0x2') {
    throw new Error('Invalid setup signature');
  }
  return elements.map(felt);
}
