import { sha256 } from '@noble/hashes/sha2';
import { base58, base58xrp, bech32, bech32m, createBase58check } from '@scure/base';
import { validRefundAddress } from '../index';
import type { WithdrawalChainFamily } from './types';

function checksummed(coder: { decode(value: string): Uint8Array }, value: string): Uint8Array | null {
  try {
    return coder.decode(value);
  } catch {
    return null;
  }
}

function bitcoinOk(address: string, testnet: boolean): boolean {
  if (/^(tb1|bc1)/i.test(address)) {
    if (address !== address.toLowerCase()) return false;
    try {
      const encoded = address as `${string}1${string}`;
      const legacy = address[3] === 'q';
      const decoded = legacy ? bech32.decode(encoded) : bech32m.decode(encoded);
      const program = bech32.fromWords(decoded.words.slice(1));
      const version = decoded.words[0];
      if (decoded.prefix !== (testnet ? 'tb' : 'bc')) return false;
      return version === 0 ? program.length === 20 || program.length === 32 : version === 1 && program.length === 32;
    } catch {
      return false;
    }
  }
  const raw = checksummed(createBase58check(sha256), address);
  return raw?.length === 21 && (testnet ? [0x6f, 0xc4] : [0x00, 0x05]).includes(raw[0]!);
}

function xrpClassicOk(address: string): boolean {
  const raw = checksummed(base58xrp, address);
  if (raw?.length !== 25 || raw[0] !== 0) return false;
  const digest = sha256(sha256(raw.slice(0, 21)));
  return raw.slice(21).every((byte, i) => byte === digest[i]);
}

export function validPayoutAddress(chain: WithdrawalChainFamily, address: string, testnet: boolean): boolean {
  switch (chain) {
    case 'btc':
      return bitcoinOk(address, testnet);
    case 'xrp':
      return xrpClassicOk(address);
    case 'sui':
      return /^0x[0-9a-fA-F]{64}$/.test(address) && !/^0x0{64}$/.test(address);
    case 'near':
      if (/^[0-9a-f]{64}$/.test(address)) return true;
      return validRefundAddress('near', address) && (testnet ? address.endsWith('.testnet') : address.endsWith('.near'));
    case 'solana':
      return validRefundAddress('solana', address) && checksummed(base58, address)?.some((byte) => byte !== 0) === true;
    default:
      return validRefundAddress(chain, address);
  }
}
