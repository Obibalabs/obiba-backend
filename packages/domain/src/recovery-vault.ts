import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, type KeyObject } from 'node:crypto';
import { DESK_COUNT, deskSetHash, passkeyBytes } from './account-approvals';
import { DESKS, type Desk } from './recovery-staff';
import { ed25519KeyBytes, sha256, verifyEd25519 } from './encoding';

export interface VaultStatement {
  network: string;
  account: string;
  vaultId: string;
  vaultPub: string;
  passkey: string;
  contactHash: string;
  shares: string[];
  guardianShare: string;
  desks: string[];
}

export interface VaultContact {
  name: string;
  email: string;
  phone: string | null;
  salt: string;
}

export interface SealedBox {
  epk: string;
  iv: string;
  ct: string;
}

export interface VaultAttestation {
  desk: string;
  signature: string;
  at: number;
}

export interface VaultRelease {
  network: string;
  account: string;
  vaultId: string;
  releasePub: string;
  issuedAt: number;
  next: string | null;
}

export const GUARDIAN_ROLE = 'guardian';
export const RELEASE_MAX_AGE_MS = 10 * 60_000;
export const ATTESTATION_MAX_AGE_MS = 24 * 3_600_000;
const BOX_SALT = Buffer.from('obiba/recovery-box/v1');
const X25519_SPKI = Buffer.from('302a300506032b656e032100', 'hex');
const X25519_PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex');
const HEX32 = /^[0-9a-f]{64}$/;
const B64_32 = /^[A-Za-z0-9+/]{43}=$/;

const tagged = (tag: string, ...fields: unknown[]) => sha256(Buffer.from(JSON.stringify([tag, ...fields])));

export function contactHash(vaultId: string, c: VaultContact): string {
  return tagged('obiba-recovery-contact/v2', vaultId, c.salt, c.name, c.email, c.phone).toString('hex');
}

export function shareCommitment(vaultId: string, role: string, share: Uint8Array): string {
  return tagged('obiba-recovery-share/v1', vaultId, role, Buffer.from(share).toString('base64')).toString('hex');
}

export function validStatement(s: VaultStatement): boolean {
  try {
    passkeyBytes(s.passkey);
    deskSetHash(s.desks);
    s.desks.forEach((k) => ed25519KeyBytes(k));
    return (
      /^(mainnet|testnet|sandbox)$/.test(s.network) &&
      /^[a-z0-9._-]{2,64}$/.test(s.account) &&
      /^[0-9a-f]{32}$/.test(s.vaultId) &&
      B64_32.test(s.vaultPub) &&
      HEX32.test(s.contactHash) &&
      HEX32.test(s.guardianShare) &&
      s.shares.length === DESK_COUNT &&
      s.shares.every((x) => HEX32.test(x))
    );
  } catch {
    return false;
  }
}

export function statementHash(s: VaultStatement): string {
  return tagged('obiba-recovery-vault/v1', s.network, s.account, s.vaultId, s.vaultPub, s.passkey, s.contactHash, s.shares, s.guardianShare, s.desks).toString('hex');
}

export function attestationDigest(statement: string, desk: string, at: number): Buffer {
  return tagged('obiba-recovery-ready/v1', statement, desk, at);
}

export function releaseDigest(r: VaultRelease): Buffer {
  return tagged('obiba-recovery-release/v1', r.network, r.account, r.vaultId, r.releasePub, r.issuedAt, r.next);
}

export function validRelease(r: VaultRelease, now: number): boolean {
  return (
    typeof r.vaultId === 'string' &&
    /^[0-9a-f]{32}$/.test(r.vaultId) &&
    B64_32.test(r.releasePub) &&
    Number.isSafeInteger(r.issuedAt) &&
    r.issuedAt <= now + 60_000 &&
    now - r.issuedAt <= RELEASE_MAX_AGE_MS &&
    (r.next === null || HEX32.test(r.next))
  );
}

export function vaultReady(statement: VaultStatement, attestations: readonly VaultAttestation[], now: number): boolean {
  if (!validStatement(statement)) return false;
  const hash = statementHash(statement);
  return statement.desks.every((desk) =>
    attestations.some(
      (a) => a.desk === desk && Number.isSafeInteger(a.at) && a.at <= now + 60_000 && now - a.at <= ATTESTATION_MAX_AGE_MS && verifyEd25519(desk, attestationDigest(hash, desk, a.at), Buffer.from(a.signature, 'base64')),
    ),
  );
}

export function boxPublicKey(secret: Uint8Array): string {
  const key = createPublicKey(boxSecret(secret)).export({ format: 'der', type: 'spki' });
  return key.subarray(-32).toString('base64');
}

function boxSecret(secret: Uint8Array): KeyObject {
  if (secret.length !== 32) throw new Error('box key must be 32 bytes');
  return createPrivateKey({ key: Buffer.concat([X25519_PKCS8, secret]), format: 'der', type: 'pkcs8' });
}

function boxPublic(raw: string): KeyObject {
  if (!B64_32.test(raw)) throw new Error('invalid box key');
  return createPublicKey({ key: Buffer.concat([X25519_SPKI, Buffer.from(raw, 'base64')]), format: 'der', type: 'spki' });
}

function boxKey(shared: Buffer, epk: string, to: string): Buffer {
  return Buffer.from(hkdfSync('sha256', shared, BOX_SALT, Buffer.concat([Buffer.from(epk, 'base64'), Buffer.from(to, 'base64')]), 32));
}

export function sealBox(to: string, plain: Uint8Array, context: string): SealedBox {
  const pair = generateKeyPairSync('x25519');
  const epk = pair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
  const key = boxKey(diffieHellman({ privateKey: pair.privateKey, publicKey: boxPublic(to) }), epk, to);
  return { epk, ...sealWith(key, plain, context) };
}

export function openBox(secret: Uint8Array, box: SealedBox, context: string): Buffer {
  const key = boxKey(diffieHellman({ privateKey: boxSecret(secret), publicKey: boxPublic(box.epk) }), box.epk, boxPublicKey(secret));
  return openWith(key, box, context);
}

export function sealWith(key: Uint8Array, plain: Uint8Array, context: string): { iv: string; ct: string } {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(context));
  return { iv: iv.toString('base64'), ct: Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]).toString('base64') };
}

export function openWith(key: Uint8Array, box: { iv: string; ct: string }, context: string): Buffer {
  const raw = Buffer.from(box.ct, 'base64');
  if (raw.length < 16) throw new Error('sealed data is too short');
  const d = createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64')).setAAD(Buffer.from(context));
  d.setAuthTag(raw.subarray(-16));
  return Buffer.concat([d.update(raw.subarray(0, -16)), d.final()]);
}

export function isSealedBox(v: unknown): v is SealedBox {
  const b = v as SealedBox | null;
  return !!b && typeof b === 'object' && B64_32.test(b.epk) && /^[A-Za-z0-9+/]{16}$/.test(b.iv) && typeof b.ct === 'string' && b.ct.length <= 4096 && /^[A-Za-z0-9+/]+={0,2}$/.test(b.ct);
}

export interface RecoveryDesk {
  desk: Desk;
  url: string;
  publicKey: string;
  boxKey: string;
  starkKey: string;
}

export function parseRecoveryDesks(json: string): RecoveryDesk[] {
  const parsed = JSON.parse(json) as unknown;
  if (!Array.isArray(parsed) || parsed.length !== DESK_COUNT) throw new Error('RECOVERY_DESKS must list the support and security desks');
  const list = parsed.map((v, i) => {
    const { desk, url, publicKey, boxKey, starkKey } = v as Partial<RecoveryDesk>;
    if (desk !== DESKS[i]) throw new Error('RECOVERY_DESKS must list support first, then security');
    if (typeof url !== 'string' || !/^(https:\/\/|http:\/\/(127\.0\.0\.1|localhost)[:/])/.test(`${url}/`)) throw new Error('invalid desk url');
    if (typeof publicKey !== 'string' || typeof boxKey !== 'string' || !B64_32.test(boxKey)) throw new Error('invalid desk key');
    ed25519KeyBytes(publicKey);
    if (typeof starkKey !== 'string' || !/^0x[0-9a-f]{1,64}$/.test(starkKey)) throw new Error('invalid desk key');
    return { desk: DESKS[i]!, url: url.replace(/\/+$/, ''), publicKey, boxKey, starkKey };
  });
  for (const pick of ['url', 'publicKey', 'boxKey', 'starkKey'] as const) {
    if (new Set(list.map((v) => v[pick])).size !== DESK_COUNT) throw new Error('each desk needs its own address and keys');
  }
  return list;
}

export function insecureDesk(desks: readonly RecoveryDesk[]): boolean {
  return desks.some((d) => !d.url.startsWith('https://'));
}

export async function settleBackup(desks: readonly RecoveryDesk[], account: string, attestations: readonly VaultAttestation[]): Promise<void> {
  await Promise.all(
    desks.map((d) =>
      fetch(`${d.url}/v1/enrolments/${account}/settle`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ attestations }), signal: AbortSignal.timeout(8_000), redirect: 'error' }).then(() => undefined, () => undefined),
    ),
  );
}

export async function collectAttestations(desks: readonly RecoveryDesk[], statement: VaultStatement, timeoutMs = 8_000): Promise<VaultAttestation[]> {
  const hash = statementHash(statement);
  const answers = await Promise.all(
    desks.map(async (d) => {
      try {
        const res = await fetch(`${d.url}/v1/enrolments/${statement.account}?hash=${hash}`, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
        const a = (await res.json()) as Partial<VaultAttestation>;
        if (!res.ok || a.desk !== d.publicKey || typeof a.signature !== 'string' || !Number.isSafeInteger(a.at)) return null;
        return { desk: a.desk, signature: a.signature, at: a.at! };
      } catch {
        return null;
      }
    }),
  );
  return answers.filter((a) => a !== null);
}
