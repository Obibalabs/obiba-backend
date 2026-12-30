import { Injectable } from '@nestjs/common';
import type { RegistrationResponseJSON } from '@simplewebauthn/server';
import type { PoolClient } from 'pg';
import { ed25519KeyBytes, passkeyFromCose } from '@obiba/domain';
import { appError } from '../errors';
import { parseCeremonyResponse, storedCredential } from './approvals';
import { WebAuthnService, newPrfSalt, newUserHandle, type VerifiedRegistration } from './webauthn';

const WRAPPED = /^[A-Za-z0-9+/]{64}$/;
const IV = /^[A-Za-z0-9+/]{16}$/;
const MAX_LABEL = 80;

export interface NewPasskeyInput {
  responseJson: string;
  devicePublicKey: string;
  wrappedKey: string;
  iv: string;
  label?: string | null;
}

export interface NewPasskey {
  key: string;
  credential: VerifiedRegistration & { prfSalt: string };
  input: NewPasskeyInput;
}

export async function recoverableAccount(c: PoolClient, uid: string): Promise<{ accountId: string; version: number }> {
  const a = (await c.query<{ account_id: string; status: string; contract_version: number }>('select account_id, status, contract_version from chain.accounts where uid = $1', [uid])).rows[0];
  if (!a || !['active', 'frozen'].includes(a.status)) throw appError('FORBIDDEN');
  return { accountId: a.account_id, version: a.contract_version };
}

@Injectable()
export class RecoveryPasskeys {
  constructor(private readonly webauthn: WebAuthnService) {}

  async options(c: PoolClient, uid: string): Promise<{ optionsJson: string; prfSalt: string }> {
    await c.query('insert into identity.webauthn_users(uid, handle) values ($1, $2) on conflict (uid) do nothing', [uid, newUserHandle()]);
    const user = (
      await c.query<{ handle: string; email: string; display_name: string }>('select w.handle, u.email, u.display_name from identity.webauthn_users w join identity.users u on u.uid = w.uid where w.uid = $1', [uid])
    ).rows[0]!;
    const existing = await c.query("select credential_id, public_key, counter, transports from identity.passkeys where uid = $1 and status = 'active'", [uid]);
    const prfSalt = newPrfSalt();
    const options = await this.webauthn.registrationOptions(uid, { handle: user.handle, name: user.email, displayName: user.display_name }, existing.rows.map(storedCredential), prfSalt);
    return { optionsJson: JSON.stringify(options), prfSalt };
  }

  async verify(uid: string, input: NewPasskeyInput): Promise<NewPasskey> {
    try {
      ed25519KeyBytes(input.devicePublicKey);
    } catch {
      throw appError('BAD_INPUT', 'devicePublicKey');
    }
    if (!WRAPPED.test(input.wrappedKey)) throw appError('BAD_INPUT', 'wrappedKey');
    if (!IV.test(input.iv)) throw appError('BAD_INPUT', 'iv');
    const credential = await this.webauthn.verifyRegistration(uid, parseCeremonyResponse<RegistrationResponseJSON>(input.responseJson));
    try {
      return { key: passkeyFromCose(Buffer.from(credential.publicKey, 'base64url')), credential, input };
    } catch {
      throw appError('PASSKEY_REJECTED');
    }
  }

  async save(c: PoolClient, uid: string, passkey: NewPasskey, withDevice: boolean): Promise<void> {
    const { credential: k, input } = passkey;
    const label = (input.label ?? '').replace(/[^A-Za-z0-9 .()'-]/g, '').replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL) || null;
    if (withDevice) await c.query("insert into identity.devices(uid, public_key, initial, status, kind, label) values ($1, $2, false, 'pending', 'passkey', $3)", [uid, input.devicePublicKey, label]);
    await c.query(
      `insert into identity.passkeys(uid, credential_id, public_key, counter, transports, aaguid, backed_up, device_public_key, wrapped_key, wrap_iv, prf_salt, label)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [uid, k.credentialId, k.publicKey, k.counter, k.transports, k.aaguid, k.backedUp, input.devicePublicKey, input.wrappedKey, input.iv, k.prfSalt, label],
    );
  }

  async discard(c: PoolClient, uid: string, devicePublicKey: string): Promise<void> {
    await c.query("update identity.devices set status = 'revoked' where uid = $1 and public_key = $2 and status = 'pending'", [uid, devicePublicKey]);
    await c.query("update identity.passkeys set status = 'revoked', wrapped_key = null, wrap_iv = null, revoked_at = now() where uid = $1 and device_public_key = $2 and status = 'pending'", [uid, devicePublicKey]);
  }
}
