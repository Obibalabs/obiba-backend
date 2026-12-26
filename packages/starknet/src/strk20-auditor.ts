import { ec } from 'starknet';
import { normalizeHex } from './assets';
import { strk20Felt, strk20ViewingKey } from './strk20-invoke';
import { strk20Poseidon, strk20PublicKey } from './strk20-shield-policy';

const ENC_PRIVATE_KEY_TAG = 'ENC_PRIVATE_KEY_TAG:V1';
const FIELD_PRIME = 2n ** 251n + 17n * 2n ** 192n + 1n;

type AuditChain = { callContract(address: string, entrypoint: string, calldata: string[]): Promise<string[]> };

export type Strk20SealedKey = { auditorPublicKey: string; ephemeralPublicKey: string; sealedKey: string };

const scalar = (key: string) => BigInt(key).toString(16).padStart(64, '0');
const unavailable = () => new Error('STRK20 audit unavailable');

export function strk20AuditorPublicKey(auditorKey: string): string {
  try {
    return normalizeHex('0x' + Buffer.from(ec.starkCurve.getPublicKey(scalar(auditorKey)).slice(1, 33)).toString('hex'));
  } catch {
    throw unavailable();
  }
}

export function openStrk20SealedKey(sealed: Strk20SealedKey, auditorKey: string): string {
  if (strk20Felt(sealed.auditorPublicKey) !== strk20AuditorPublicKey(auditorKey)) throw unavailable();
  try {
    const point = '02' + BigInt(sealed.ephemeralPublicKey).toString(16).padStart(64, '0');
    const shared = BigInt('0x' + Buffer.from(ec.starkCurve.getSharedSecret(scalar(auditorKey), point).slice(1, 33)).toString('hex'));
    const mask = BigInt(strk20Poseidon(ENC_PRIVATE_KEY_TAG, shared));
    return strk20ViewingKey('0x' + ((BigInt(sealed.sealedKey) - mask + FIELD_PRIME) % FIELD_PRIME).toString(16));
  } catch {
    throw unavailable();
  }
}

export async function auditStrk20ViewingKey(chain: AuditChain, pool: string, account: string, auditorKey: string): Promise<string> {
  const owner = strk20Felt(account);
  const [sealed, registered] = await Promise.all([
    chain.callContract(pool, 'get_enc_private_key', [owner]),
    chain.callContract(pool, 'get_public_key', [owner]),
  ]);
  if (sealed.length !== 3 || registered.length !== 1 || BigInt(registered[0]!) === 0n) throw unavailable();
  const viewingKey = openStrk20SealedKey(
    { auditorPublicKey: sealed[0]!, ephemeralPublicKey: sealed[1]!, sealedKey: sealed[2]! }, auditorKey);
  if (strk20PublicKey(viewingKey) !== strk20Felt(registered[0]!)) throw unavailable();
  return viewingKey;
}
