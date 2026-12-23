import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';
import { normalizeHex } from './assets';
import type { Strk20KmsCipher } from './strk20-kms';

const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const AAD = Buffer.from('obiba-strk20-viewing-key-at-rest', 'utf8');

export interface Strk20StoredKey {
  accountAddress: string;
  accountId: string;
  ownerUid: string;
  bytes: Uint8Array;
}

export interface Strk20Sealer {
  readonly kekId: string;
  seal(bytes: Uint8Array): Promise<Buffer>;
  open(sealed: Buffer): Promise<Uint8Array>;
}

export interface Strk20KeyStore {
  readonly kekId: string;
  put(accountAddress: string, bytes: Uint8Array): Promise<boolean>;
  get(accountAddress: string, reason?: string): Promise<Strk20StoredKey | null>;
  revoke(accountAddress: string): Promise<boolean>;
  live(): Promise<Array<{ accountAddress: string; accountId: string; ownerUid: string }>>;
}

export function strk20ViewingKek(secret: string | undefined): Buffer {
  if (typeof secret !== 'string' || secret.trim() === '') throw new Error('STRK20 viewing key store unavailable');
  const bytes = Buffer.from(secret.trim(), 'base64');
  if (bytes.length !== KEY_BYTES) throw new Error('STRK20 viewing key store unavailable');
  return bytes;
}

export function strk20KekId(kek: Buffer): string {
  return createHash('sha256').update(AAD).update(kek).digest('hex').slice(0, 16);
}

export function sealStrk20ViewingKey(kek: Buffer, bytes: Uint8Array): Buffer {
  if (bytes.length !== KEY_BYTES) throw new Error('Invalid viewing key');
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', kek, iv);
  cipher.setAAD(AAD);
  const body = Buffer.concat([cipher.update(Buffer.from(bytes)), cipher.final()]);
  return Buffer.concat([iv, body, cipher.getAuthTag()]);
}

export function openStrk20ViewingKey(kek: Buffer, sealed: Buffer): Uint8Array {
  if (sealed.length !== IV_BYTES + KEY_BYTES + TAG_BYTES) throw new Error('STRK20 viewing key unavailable');
  let bytes: Buffer;
  try {
    const decipher = createDecipheriv('aes-256-gcm', kek, sealed.subarray(0, IV_BYTES));
    decipher.setAAD(AAD);
    decipher.setAuthTag(sealed.subarray(IV_BYTES + KEY_BYTES));
    bytes = Buffer.concat([decipher.update(sealed.subarray(IV_BYTES, IV_BYTES + KEY_BYTES)), decipher.final()]);
  } catch {
    throw new Error('STRK20 viewing key unavailable');
  }
  if (bytes.length !== KEY_BYTES) throw new Error('STRK20 viewing key unavailable');
  return Uint8Array.from(bytes);
}

export function createStrk20LocalSealer(secret: string | undefined): Strk20Sealer {
  const kek = strk20ViewingKek(secret);
  return {
    kekId: strk20KekId(kek),
    async seal(bytes) {
      return sealStrk20ViewingKey(kek, bytes);
    },
    async open(sealed) {
      return openStrk20ViewingKey(kek, sealed);
    },
  };
}

const KMS_VERSION = 2;
const WRAPPED_HEADER = 3;

export function createStrk20KmsSealer(cipher: Strk20KmsCipher): Strk20Sealer {
  return {
    kekId: cipher.kekId,
    async seal(bytes) {
      if (bytes.length !== KEY_BYTES) throw new Error('Invalid viewing key');
      const dek = randomBytes(KEY_BYTES);
      try {
        const wrapped = await cipher.wrap(dek, AAD);
        const header = Buffer.alloc(WRAPPED_HEADER);
        header.writeUInt8(KMS_VERSION, 0);
        header.writeUInt16BE(wrapped.length, 1);
        return Buffer.concat([header, wrapped, sealStrk20ViewingKey(dek, bytes)]);
      } finally {
        dek.fill(0);
      }
    },
    async open(sealed) {
      if (sealed.length <= WRAPPED_HEADER || sealed.readUInt8(0) !== KMS_VERSION) {
        throw new Error('STRK20 viewing key unavailable');
      }
      const length = sealed.readUInt16BE(1);
      if (length === 0 || sealed.length !== WRAPPED_HEADER + length + IV_BYTES + KEY_BYTES + TAG_BYTES) {
        throw new Error('STRK20 viewing key unavailable');
      }
      const dek = await cipher.unwrap(sealed.subarray(WRAPPED_HEADER, WRAPPED_HEADER + length), AAD);
      if (dek.length !== KEY_BYTES) throw new Error('STRK20 viewing key unavailable');
      try {
        return openStrk20ViewingKey(dek, sealed.subarray(WRAPPED_HEADER + length));
      } finally {
        dek.fill(0);
      }
    },
  };
}

export function createStrk20KeyStore(db: Pool, sealing: string | undefined | Strk20Sealer): Strk20KeyStore {
  const sealer = typeof sealing === 'object' && sealing !== null ? sealing : createStrk20LocalSealer(sealing);
  const kekId = sealer.kekId;
  return {
    kekId,
    async put(accountAddress, bytes) {
      const address = normalizeHex(accountAddress);
      const sealed = await sealer.seal(bytes);
      try {
        const { rowCount } = await db.query(
          `insert into starknet.strk20_viewing_keys (account_address, account_id, owner_uid, kek_id, sealed, rotated_at, revoked_at)
           select $1, a.id, a.owner_uid, $2, $3, now(), null
             from starknet.accounts a
             join starknet.strk20_background_sync c on c.account_id = a.id and c.enabled
            where starknet.felt_key(a.smart_account_address) = starknet.felt_key($1)
              and a.account_class = 'PERSONAL' and a.status = 'ACTIVE' and not a.frozen
           on conflict (account_address) do update
             set account_id = excluded.account_id, owner_uid = excluded.owner_uid, kek_id = excluded.kek_id,
                 sealed = excluded.sealed, rotated_at = now(), revoked_at = null`,
          [address, kekId, sealed],
        );
        return (rowCount ?? 0) > 0;
      } finally {
        sealed.fill(0);
      }
    },
    async get(accountAddress, reason = 'discovery') {
      const address = normalizeHex(accountAddress);
      const { rows } = await db.query<{ account_id: string; owner_uid: string; kek_id: string; sealed: Buffer }>(
        `select k.account_id, k.owner_uid, k.kek_id, k.sealed
           from starknet.strk20_viewing_keys k
           join starknet.strk20_background_sync c on c.account_id = k.account_id and c.enabled
          where k.account_address = $1 and k.revoked_at is null`,
        [address],
      );
      const row = rows[0];
      if (!row) return null;
      const stored = Buffer.from(row.kek_id, 'utf8');
      const current = Buffer.from(kekId, 'utf8');
      if (stored.length !== current.length || !timingSafeEqual(stored, current)) {
        throw new Error('STRK20 viewing key unavailable');
      }
      await db.query(
        `insert into audit.log (actor, action, target, outcome, details)
         values ('savings-indexer', 'savings.viewing_key.read', $1, 'ALLOWED',
                 jsonb_build_object('reason', $2::text, 'kekId', $3::text))`,
        [row.account_id, reason.slice(0, 32), kekId],
      );
      const bytes = await sealer.open(row.sealed);
      await db
        .query('update starknet.strk20_viewing_keys set last_used_at = now() where account_address = $1', [address])
        .catch(() => undefined);
      return { accountAddress: address, accountId: row.account_id, ownerUid: row.owner_uid, bytes };
    },
    async revoke(accountAddress) {
      const { rowCount } = await db.query(
        `update starknet.strk20_viewing_keys set sealed = decode(repeat('00', 60), 'hex'), revoked_at = now()
          where account_address = $1 and revoked_at is null`,
        [normalizeHex(accountAddress)],
      );
      return (rowCount ?? 0) > 0;
    },
    async live() {
      const { rows } = await db.query<{ account_address: string; account_id: string; owner_uid: string }>(
        `select k.account_address, k.account_id, k.owner_uid
           from starknet.strk20_viewing_keys k
           join starknet.accounts a on a.id = k.account_id
          where k.revoked_at is null and a.status = 'ACTIVE' and not a.frozen and a.account_class = 'PERSONAL'`,
      );
      return rows.map((row) => ({ accountAddress: row.account_address, accountId: row.account_id, ownerUid: row.owner_uid }));
    },
  };
}
