import type { RecoveryDesk } from '@obiba/domain';
import type { SavingsCosigner, StarkSignature } from '@obiba/starknet-service';
import { cloudCaller } from '@obiba/near';
import { GoogleAuth } from 'google-auth-library';

const FELT = /^0x[0-9a-f]{1,64}$/;

function signatureOf(body: unknown): StarkSignature {
  const s = (body as { signature?: unknown } | null)?.signature;
  if (!Array.isArray(s) || s.length !== 2 || !s.every((v) => typeof v === 'string' && FELT.test(v))) throw new Error('savings approval refused');
  return s as StarkSignature;
}

async function post(url: string, body: unknown, headers: Record<string, string> = {}): Promise<unknown> {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000), redirect: 'error' });
  if (!res.ok) throw new Error(`savings approval responded ${res.status}`);
  return res.json();
}

export function deskCosigner(d: RecoveryDesk): SavingsCosigner {
  return {
    publicKey: d.starkKey,
    sign: async ({ account, newKey, savings }) => signatureOf(await post(`${d.url}/v1/savings`, { account, newKey, savings })),
  };
}

export function guardianCosigner(cfg: { url: string; audience?: string; devToken?: string; starkKey: string }): SavingsCosigner {
  const auth = new GoogleAuth();
  return {
    publicKey: cfg.starkKey,
    async sign({ moveId, action }) {
      const url = `${cfg.url}/v1/savings-recovery`;
      const data = { move_id: moveId, action };
      if (cfg.devToken) return signatureOf(await post(url, data, { authorization: `Bearer ${cfg.devToken}` }));
      const client = await cloudCaller(auth, cfg.audience!);
      return signatureOf((await client.request({ url, method: 'POST', data, timeout: 10_000 })).data);
    },
  };
}
