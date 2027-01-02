import { Inject, Injectable } from '@nestjs/common';
import { cloudCaller } from '@obiba/near';
import { GoogleAuth } from 'google-auth-library';
import type { PasskeyApproval, SealedBox, VaultRelease, VaultStatement } from '@obiba/domain';
import { APP_CONFIG, type AppConfig } from '../config';

export type CosignResponse = { ok: true; signature: string } | { ok: false; reason: string };

export type RecoveryResponse = { ok: true; signature: string; guardianNonce: string } | { ok: false; reason: string };

export type VaultOpenResponse = { ok: true; role: string; box: SealedBox } | { ok: false; reason: string };

export abstract class GuardianClient {
  async vaultCheck(_statement: VaultStatement, _box: SealedBox): Promise<boolean> {
    throw new Error('guardian not configured');
  }
  async vaultOpen(_release: VaultRelease, _approval: PasskeyApproval): Promise<VaultOpenResponse> {
    throw new Error('guardian not configured');
  }
  async approveOrder(_orderId: string, _idToken: string): Promise<CosignResponse> {
    throw new Error('guardian not configured');
  }
  abstract cosign(opId: string, deviceSignature: string, idToken: string): Promise<CosignResponse>;
  abstract approvePayment(opId: string, approval: PasskeyApproval, idToken: string): Promise<CosignResponse>;
  abstract approveChange(callId: string, approval: PasskeyApproval, idToken: string): Promise<CosignResponse>;
  abstract recovery(recoveryId: string, idToken: string, kitSignature: string | null): Promise<RecoveryResponse>;
  abstract deviceChange(callId: string, idToken: string): Promise<RecoveryResponse>;
}

@Injectable()
export class HttpGuardianClient extends GuardianClient {
  private readonly auth = new GoogleAuth();

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    super();
  }

  private async client(): Promise<{ request<T>(opts: { url: string; method: 'POST'; data: unknown; timeout: number }): Promise<{ data: T }> }> {
    const token = this.config.GUARDIAN_DEV_TOKEN;
    if (token) {
      return {
        async request<T>(opts: { url: string; method: 'POST'; data: unknown; timeout: number }) {
          const res = await fetch(opts.url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(opts.data), signal: AbortSignal.timeout(opts.timeout), redirect: 'error' });
          if (!res.ok) throw new Error(`guardian responded ${res.status}`);
          return { data: (await res.json()) as T };
        },
      };
    }
    return cloudCaller(this.auth, this.config.GUARDIAN_AUDIENCE!);
  }

  override async vaultCheck(statement: VaultStatement, box: SealedBox): Promise<boolean> {
    if (!this.config.GUARDIAN_URL || !this.config.GUARDIAN_AUDIENCE) throw new Error('guardian not configured');
    const client = await this.client();
    return (await client.request<{ ok: boolean }>({ url: `${this.config.GUARDIAN_URL}/v1/vault-check`, method: 'POST', data: { statement, box }, timeout: 10_000 })).data.ok === true;
  }

  override async vaultOpen(release: VaultRelease, approval: PasskeyApproval): Promise<VaultOpenResponse> {
    if (!this.config.GUARDIAN_URL || !this.config.GUARDIAN_AUDIENCE) throw new Error('guardian not configured');
    const client = await this.client();
    return (await client.request<VaultOpenResponse>({ url: `${this.config.GUARDIAN_URL}/v1/vault-open`, method: 'POST', data: { release, approval }, timeout: 10_000 })).data;
  }

  override async approveOrder(orderId: string, idToken: string): Promise<CosignResponse> {
    if (!this.config.GUARDIAN_URL || !this.config.GUARDIAN_AUDIENCE) throw new Error('guardian not configured');
    const client = await this.client();
    return (await client.request<CosignResponse>({ url: `${this.config.GUARDIAN_URL}/v1/approve-order`, method: 'POST', data: { order_id: orderId, id_token: idToken }, timeout: 10_000 })).data;
  }

  async cosign(opId: string, deviceSignature: string, idToken: string): Promise<CosignResponse> {
    if (!this.config.GUARDIAN_URL || !this.config.GUARDIAN_AUDIENCE) throw new Error('guardian not configured');
    const client = await this.client();
    const res = await client.request<CosignResponse>({
      url: `${this.config.GUARDIAN_URL}/v1/cosign`,
      method: 'POST',
      data: { op_id: opId, device_signature: deviceSignature, id_token: idToken },
      timeout: 10_000,
    });
    return res.data;
  }

  async approvePayment(opId: string, approval: PasskeyApproval, idToken: string): Promise<CosignResponse> {
    if (!this.config.GUARDIAN_URL || !this.config.GUARDIAN_AUDIENCE) throw new Error('guardian not configured');
    const client = await this.client();
    const res = await client.request<CosignResponse>({
      url: `${this.config.GUARDIAN_URL}/v1/approve-payment`,
      method: 'POST',
      data: { op_id: opId, approval, id_token: idToken },
      timeout: 10_000,
    });
    return res.data;
  }

  async approveChange(callId: string, approval: PasskeyApproval, idToken: string): Promise<CosignResponse> {
    if (!this.config.GUARDIAN_URL || !this.config.GUARDIAN_AUDIENCE) throw new Error('guardian not configured');
    const client = await this.client();
    const res = await client.request<CosignResponse>({
      url: `${this.config.GUARDIAN_URL}/v1/approve-change`,
      method: 'POST',
      data: { call_id: callId, approval, id_token: idToken },
      timeout: 10_000,
    });
    return res.data;
  }

  async recovery(recoveryId: string, idToken: string, kitSignature: string | null): Promise<RecoveryResponse> {
    if (!this.config.GUARDIAN_URL || !this.config.GUARDIAN_AUDIENCE) throw new Error('guardian not configured');
    const client = await this.client();
    const res = await client.request<RecoveryResponse>({
      url: `${this.config.GUARDIAN_URL}/v1/recovery`,
      method: 'POST',
      data: { recovery_id: recoveryId, id_token: idToken, kit_signature: kitSignature },
      timeout: 10_000,
    });
    return res.data;
  }

  async deviceChange(callId: string, idToken: string): Promise<RecoveryResponse> {
    if (!this.config.GUARDIAN_URL || !this.config.GUARDIAN_AUDIENCE) throw new Error('guardian not configured');
    const client = await this.client();
    const res = await client.request<RecoveryResponse>({
      url: `${this.config.GUARDIAN_URL}/v1/device-change`,
      method: 'POST',
      data: { call_id: callId, id_token: idToken },
      timeout: 10_000,
    });
    return res.data;
  }
}
