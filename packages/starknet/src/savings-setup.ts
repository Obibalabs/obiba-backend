import { hash } from 'starknet';
import { STARKNET_SEPOLIA_CHAIN_ID } from './assets';
import { felt, outsideExecution } from './outside';

const registerSelector = hash.getSelectorFromName('register_confidential_key');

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
  return outsideExecution({
    chainId: STARKNET_SEPOLIA_CHAIN_ID,
    account: input.account,
    nonce: input.nonce,
    executeAfter: 0,
    executeBefore: input.expires,
    calls: [{ to: input.gateway, selector: registerSelector, calldata: input.proof }],
  });
}

const SESSION_HEADER = 10;
const SESSION_MIN = SESSION_HEADER + 3 + 9;

export function savingsOperationSignature(elements: string[]): string[] {
  if (elements.length > 600) throw new Error('Invalid setup signature');
  if (elements[0] !== '0x3') return savingsWebAuthnSignature(elements);
  if (elements.length < SESSION_MIN) throw new Error('Invalid setup signature');
  const mapped = elements.map(felt);
  if (mapped[SESSION_HEADER - 1] === '0x0' || mapped[1] === '0x0' || mapped[4] === '0x0') {
    throw new Error('Invalid setup signature');
  }
  savingsWebAuthnSignature(elements.slice(SESSION_HEADER + 2));
  return mapped;
}

export function savingsWebAuthnSignature(elements: string[]): string[] {
  if (elements.length < 9 || elements.length > 600 || elements[0] !== '0x2') {
    throw new Error('Invalid setup signature');
  }
  return elements.map(felt);
}
