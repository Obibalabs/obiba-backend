export interface PasskeyResponse {
  authenticatorData: string;
  clientDataJSON: string;
  signature: string;
}

export function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
}

export function compactKey(spki: Uint8Array): string {
  const point = spki.slice(-65);
  if (spki.length !== 91 || point[0] !== 4) throw new Error('This passkey type is not supported.');
  return btoa(String.fromCharCode(2 + (point[64]! & 1), ...point.slice(1, 33)));
}

export async function approveWithPasskey(challenge: string, rpId: string): Promise<PasskeyResponse> {
  const found = (await navigator.credentials.get({
    publicKey: { challenge: fromBase64Url(challenge), rpId, userVerification: 'required', timeout: 120_000 },
  })) as PublicKeyCredential | null;
  if (!found) throw new Error('The passkey was not used.');
  const r = found.response as AuthenticatorAssertionResponse;
  return { authenticatorData: toBase64Url(new Uint8Array(r.authenticatorData)), clientDataJSON: toBase64Url(new Uint8Array(r.clientDataJSON)), signature: toBase64Url(new Uint8Array(r.signature)) };
}

export async function createStaffPasskey(email: string, rpId: string): Promise<string> {
  const made = (await navigator.credentials.create({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      rp: { id: rpId, name: 'Obiba operations' },
      user: { id: crypto.getRandomValues(new Uint8Array(16)), name: email, displayName: email },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      timeout: 120_000,
    },
  })) as PublicKeyCredential | null;
  const spki = made && (made.response as AuthenticatorAttestationResponse).getPublicKey();
  if (!spki) throw new Error('The passkey was not created.');
  return compactKey(new Uint8Array(spki));
}
