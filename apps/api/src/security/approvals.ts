import { Inject, Injectable } from '@nestjs/common';
import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import type { Pool } from 'pg';
import { withUserTx } from '@obiba/db';
import { approvalByKey, passkeyFromCose, verifyApprovalByKey, type PasskeyApproval } from '@obiba/domain';
import { APP_CONFIG, type AppConfig } from '../config';
import { appError } from '../errors';
import { AuditService } from '../infra/audit';
import { PG_POOL } from '../infra/tokens';
import { identityOf, type ObibaRequest } from './request';
import { WebAuthnService, type StoredCredential } from './webauthn';

const MAX_RESPONSE_CHARS = 16_000;
export const USABLE_PASSKEY = "status = 'active' and (usable_at is null or usable_at <= now())";

export interface CredentialRow {
  id: string;
  credential_id: string;
  public_key: string;
  counter: string;
  transports: string[];
}

export function storedCredential(p: CredentialRow): StoredCredential {
  return { credentialId: p.credential_id, publicKey: p.public_key, counter: Number(p.counter), transports: p.transports };
}

export function accountKey(p: CredentialRow): string | null {
  try {
    return passkeyFromCose(Buffer.from(p.public_key, 'base64url'));
  } catch {
    return null;
  }
}

export function parseCeremonyResponse<T>(raw: string): T {
  if (typeof raw !== 'string' || raw.length > MAX_RESPONSE_CHARS) throw appError('BAD_INPUT', 'responseJson');
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    throw appError('BAD_INPUT', 'responseJson');
  }
  const r = v as { id?: unknown; rawId?: unknown; type?: unknown; response?: unknown };
  if (!r || typeof r !== 'object' || typeof r.id !== 'string' || typeof r.rawId !== 'string' || r.type !== 'public-key' || !r.response || typeof r.response !== 'object') {
    throw appError('BAD_INPUT', 'responseJson');
  }
  return { ...(v as object), clientExtensionResults: {} } as T;
}

@Injectable()
export class Approvals {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly webauthn: WebAuthnService,
    private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async passkeys(uid: string): Promise<CredentialRow[]> {
    const r = await withUserTx(this.pool, uid, (c) =>
      c.query<CredentialRow>(`select id, credential_id, public_key, counter, transports from identity.passkeys where uid = $1 and ${USABLE_PASSKEY}`, [uid]),
    );
    return r.rows;
  }

  async options(uid: string, bound: string): Promise<string | null> {
    const rows = await this.passkeys(uid);
    if (rows.length === 0) return null;
    return JSON.stringify(await this.webauthn.authenticationOptions(uid, rows.map(storedCredential), bound, 'approve'));
  }

  async verify(req: ObibaRequest, uid: string, bound: string, approvalJson: string | null, action: string): Promise<boolean> {
    const passkeys = await this.passkeys(uid);
    if (passkeys.length === 0) return false;
    if (!approvalJson) throw appError('FORBIDDEN', 'approval');
    const response = parseCeremonyResponse<AuthenticationResponseJSON>(approvalJson);
    const expected = await this.webauthn.consume('approve', uid);
    const passkey = passkeys.find((p) => p.credential_id === response.id);
    const deny = async (reason: string) => {
      await this.audit.record({ actor: uid, action, target: passkey?.id, outcome: 'DENIED', requestId: req.requestId, details: { reason } });
      return appError('PASSKEY_REJECTED');
    };
    if (expected.bound !== bound) throw await deny('binding');
    if (!passkey) throw await deny('credential');
    let counter: number;
    try {
      counter = await this.webauthn.verifyAuthentication(expected, response, storedCredential(passkey));
    } catch {
      throw await deny('assertion');
    }
    await withUserTx(this.pool, uid, (c) => c.query('update identity.passkeys set counter = $2, last_used_at = now() where id = $1', [passkey.id, counter]));
    return true;
  }

  async signingOptions(uid: string, bound: string, digest: string, key: string): Promise<string> {
    const rows = (await this.passkeys(uid)).filter((p) => accountKey(p) === key);
    if (rows.length === 0) throw appError('PASSKEY_REJECTED');
    return JSON.stringify(await this.webauthn.authenticationOptions(uid, rows.map(storedCredential), `${bound}|${digest}`, 'approve', new Uint8Array(Buffer.from(digest, 'hex'))));
  }

  async requireSignature(req: ObibaRequest, bound: string, digest: string, key: string, approvalJson: string | null, action: string): Promise<PasskeyApproval> {
    const { uid } = identityOf(req);
    if (!(await this.verify(req, uid, `${bound}|${digest}`, approvalJson, action))) throw appError('PASSKEY_REJECTED');
    const { response } = parseCeremonyResponse<AuthenticationResponseJSON>(approvalJson!);
    const approval = approvalByKey(key, response);
    if (!verifyApprovalByKey(approval, this.webauthn.rpId, Buffer.from(digest, 'hex'))) throw appError('PASSKEY_REJECTED');
    return approval;
  }

  async paymentOptions(req: ObibaRequest, bound: string): Promise<string | null> {
    const { uid } = identityOf(req);
    const options = await this.options(uid, bound);
    if (options === null) {
      await this.requireNoPasskeyEver(uid);
      this.requireFresh(req);
    }
    return options;
  }

  async requirePayment(req: ObibaRequest, bound: string, approvalJson: string | null, action: string): Promise<void> {
    const { uid } = identityOf(req);
    if (await this.verify(req, uid, bound, approvalJson, action)) return;
    await this.requireNoPasskeyEver(uid);
    this.requireFresh(req);
  }

  private async requireNoPasskeyEver(uid: string): Promise<void> {
    const r = await withUserTx(this.pool, uid, (c) => c.query("select 1 from identity.passkeys where uid = $1 and status <> 'pending' limit 1", [uid]));
    if (r.rowCount) throw appError('PASSKEY_REJECTED');
  }

  private requireFresh(req: ObibaRequest): void {
    const age = Math.floor(Date.now() / 1000) - identityOf(req).authTime;
    if (!(age >= 0 && age <= this.config.STEP_UP_MAX_AGE_SECONDS)) throw appError('STEP_UP_REQUIRED');
  }
}
