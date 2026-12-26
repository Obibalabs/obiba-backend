import { createHash } from 'node:crypto';
import { KeyManagementServiceClient } from '@google-cloud/kms';
import { Inject, Injectable } from '@nestjs/common';
import { verifyEd25519 } from '@obiba/domain';
import { APP_CONFIG, type AppConfig } from '../../config';
import { appError } from '../../errors';
import { kmsEd25519, localEd25519 } from '../../infra/invoice-signer';
import type { ClaimPeriod, IncomeDetail } from './claims';

const DOMAIN = 'OBIBA-FINANCIAL-PROOF-V1\n';

export interface CredentialBody {
  v: 1;
  id: string;
  issuer: 'Obiba';
  assurance: 'ISSUER_ATTESTED';
  network: 'mainnet' | 'testnet';
  claim: { type: string; months: number | null; minimum: number | null };
  result: 'VERIFIED';
  statement: string;
  basis: string;
  period: ClaimPeriod;
  subject: { name: string; tag: string | null };
  preparedFor: string;
  detail?: IncomeDetail;
  link: string;
  issuedAt: string;
  expiresAt: string;
}

export interface SignedCredential {
  payload: string;
  signature: string;
  keyId: string;
}

export const keyIdOf = (publicKey: string) => createHash('sha256').update(publicKey).digest('hex').slice(0, 16);
export const linkHash = (key: string) => createHash('sha256').update(key).digest();
const message = (payload: string) => Buffer.from(DOMAIN + payload, 'utf8');

@Injectable()
export class CredentialIssuer {
  private readonly keys: Map<string, string>;
  private kms: KeyManagementServiceClient | null = null;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    const current = config.FINANCIAL_PROOF_PUBLIC_KEY;
    this.keys = new Map([...(current ? [current] : []), ...config.FINANCIAL_PROOF_RETIRED_KEYS].map((k) => [keyIdOf(k), k]));
  }

  get enabled(): boolean {
    return this.config.FINANCIAL_PROOF_SIGNER !== 'off';
  }

  async sign(body: CredentialBody): Promise<SignedCredential> {
    const publicKey = this.config.FINANCIAL_PROOF_PUBLIC_KEY;
    if (!this.enabled || !publicKey) throw appError('SERVICE_PAUSED');
    const payload = JSON.stringify(body);
    const data = message(payload);
    let signature: Buffer;
    if (this.config.FINANCIAL_PROOF_SIGNER === 'kms') {
      this.kms ??= new KeyManagementServiceClient();
      signature = await kmsEd25519(this.kms, this.config.FINANCIAL_PROOF_KMS_KEY!, data);
    } else {
      signature = localEd25519(this.config.FINANCIAL_PROOF_LOCAL_SEED_HEX!, data);
    }
    if (!verifyEd25519(publicKey, data, signature)) throw new Error('financial proof signature does not match FINANCIAL_PROOF_PUBLIC_KEY');
    return { payload, signature: signature.toString('base64url'), keyId: keyIdOf(publicKey) };
  }

  read(credential: SignedCredential, expected: { id: string; link: string; expiresAt: Date }): { body: CredentialBody; publicKey: string } | null {
    const publicKey = this.keys.get(credential.keyId);
    if (!publicKey || !verifyEd25519(publicKey, message(credential.payload), Buffer.from(credential.signature, 'base64url'))) return null;
    const body = JSON.parse(credential.payload) as CredentialBody;
    if (body.v !== 1 || body.id !== expected.id || body.link !== expected.link || body.expiresAt !== expected.expiresAt.toISOString()) return null;
    return { body, publicKey };
  }
}
