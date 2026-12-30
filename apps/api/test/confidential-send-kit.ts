import { generateKeyPairSync, randomBytes, randomUUID, sign, createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto';
import request from 'supertest';
import { base58Encode, deriveEd25519SignerId, INTENTS_NEAR_SALT_HEX } from './confidential-send-codec';
import { token, type TestEnv } from './setup';

export interface PersonKey {
  publicKey: string;
  signerId: string;
  pkcs8: string;
}

export function newPersonKey(): PersonKey {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const encoded = `ed25519:${base58Encode(publicKey.export({ format: 'der', type: 'spki' }).subarray(-32))}`;
  return { publicKey: encoded, signerId: deriveEd25519SignerId(encoded)!, pkcs8: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64') };
}

export function versionedNonce(saltHex: string, deadlineIso: string): string {
  const buf = randomBytes(32);
  Buffer.from('5628f6c6', 'hex').copy(buf, 0);
  buf[4] = 0;
  Buffer.from(saltHex, 'hex').copy(buf, 5);
  buf.writeBigUInt64LE(BigInt(Date.parse(deadlineIso)) * 1_000_000n, 9);
  buf.writeBigUInt64LE(BigInt(Date.now()) * 1_000_000n, 17);
  return buf.toString('base64');
}

export interface Prepared {
  operationId: string;
  destinationAddress: string;
  amountIn: string;
  minOutUnits: string;
  intentPayload: string;
  signedQuote: string;
}

const PREPARED = '{ operationId destinationAddress amountIn quotedOutUnits minOutUnits intentPayload signedQuote }';

export class Person {
  private readonly privateKey: KeyObject;

  constructor(
    private readonly env: () => TestEnv,
    readonly uid: string,
    readonly key: PersonKey,
  ) {
    this.privateKey = createPrivateKey({ key: Buffer.from(key.pkcs8, 'base64'), format: 'der', type: 'pkcs8' });
    createPublicKey(this.privateKey);
  }

  signText(text: string): string {
    return `ed25519:${base58Encode(sign(null, Buffer.from(text, 'utf8'), this.privateKey))}`;
  }

  async raw(query: string, variables: Record<string, unknown> = {}): Promise<{ data: Record<string, any> | null; code: string | null }> {
    const res = await request(this.env().app.getHttpServer()).post('/graphql').set('content-type', 'application/json').set('authorization', token(this.uid)).send({ query, variables });
    return { data: res.body.data ?? null, code: res.body.errors?.[0]?.extensions?.code ?? (res.body.errors ? String(res.body.errors[0].message) : null) };
  }

  async ask(query: string, variables: Record<string, unknown> = {}): Promise<any> {
    const { data, code } = await this.raw(query, variables);
    if (code) throw new Error(code);
    return Object.values(data!)[0];
  }

  async register(): Promise<void> {
    const challenge = (await this.ask('mutation($k: String!) { requestSavingsEarnSignerChallenge(publicKey: $k) { challenge } }', { k: this.key.publicKey })).challenge as string;
    await this.ask('mutation($i: RegisterSavingsEarnSignerInput!) { registerSavingsEarnSigner(input: $i) { publicKey } }', {
      i: {
        publicKey: this.key.publicKey, challenge, signature: this.signText(challenge),
        passkeyCopy: { copyId: randomUUID(), kind: 'passkey', refId: `cred-${this.uid}`, wrappedKey: 'locked', wrapIv: 'iv' },
      },
    });
  }

  async unlock(): Promise<void> {
    const deadline = new Date(Date.now() + 5 * 60_000).toISOString();
    const payload = JSON.stringify({ signer_id: this.key.signerId, verifying_contract: 'intents.near', deadline, nonce: versionedNonce(INTENTS_NEAR_SALT_HEX, deadline), intents: [] });
    await this.ask('mutation($s: String!) { unlockSavingsEarn(signedDataJson: $s) { authenticated } }', { s: this.signed(payload) });
  }

  signed(payload: string): string {
    return JSON.stringify({ standard: 'raw_ed25519', payload, public_key: this.key.publicKey, signature: this.signText(payload) });
  }

  async balance(): Promise<bigint> {
    const p = await this.ask('{ savingsEarnPosition { balanceUnits needsUnlock } }');
    if (p.balanceUnits === null) throw new Error(p.needsUnlock ? 'locked' : 'unavailable');
    return BigInt(p.balanceUnits);
  }

  async route(tag: string): Promise<{ handle: string | null; displayName: string | null; ref: string | null; ready: boolean }> {
    const r = await this.ask('query($q: String!) { savingsRecipientRoutes(query: $q) { handle displayName routes { providerId accountRef ready } } }', { q: tag });
    const near = r.routes.find((x: { providerId: string }) => x.providerId === 'near-confidential-earn');
    return { handle: r.handle, displayName: r.displayName, ref: near?.accountRef ?? null, ready: near?.ready ?? false };
  }

  prepareSend(ref: string, amountUnits: string, requestKey: string = randomUUID(), moneyRequestId: string | null = null, pendingPaymentId: string | null = null): Promise<Prepared> {
    return this.ask(`mutation($i: PrepareSavingsSendInput!) { prepareSavingsSend(input: $i) ${PREPARED} }`, { i: { recipientAccountRef: ref, amountUnits, requestKey, moneyRequestId, pendingPaymentId } });
  }

  prepareOut(token: string, amountUnits: string, address: string): Promise<Prepared> {
    return this.ask(`mutation($i: PrepareSavingsEarnWithdrawalInput!) { prepareSavingsEarnWithdrawal(input: $i) ${PREPARED} }`, {
      i: { destinationKey: token, shareAmountUnits: amountUnits, destinationAddress: address, requestKey: randomUUID(), from: 'BALANCE' },
    });
  }

  submit(p: Prepared, signed = this.signed(p.intentPayload)): Promise<{ state: string; intentHash: string | null }> {
    return this.ask('mutation($o: ID!, $s: String!) { submitSavingsEarnWithdrawal(operationId: $o, signedDataJson: $s) { state intentHash } }', { o: p.operationId, s: signed });
  }

  check(operationId: string): Promise<{ reconciled: boolean; state: string | null; txRef: string | null; reason: string | null }> {
    return this.ask('mutation($o: ID!) { reconcileSavingsEarnOperation(operationId: $o) { reconciled state txRef reason } }', { o: operationId });
  }

  hold(tag: string, units: string, clientId: string = randomUUID(), moneyRequestId: string | null = null): Promise<{ paymentId: string; expiresAt: number }> {
    return this.ask('mutation($c: String!, $t: String!, $u: String!, $r: ID) { holdSavingsSend(clientId: $c, to: $t, units: $u, moneyRequestId: $r) { paymentId expiresAt } }', { c: clientId, t: tag, u: units, r: moneyRequestId });
  }

  waiting(): Promise<Array<{ paymentId: string; direction: string; state: string; amount: string; counterparty: string | null; rail: string; recipientRef: string | null }>> {
    return this.ask('{ pendingPrivatePayments { paymentId direction state amount counterparty rail recipientRef } }');
  }

  cancel(paymentId: string): Promise<string> {
    return this.ask('mutation($p: String!) { cancelPendingPrivatePayment(paymentId: $p) }', { p: paymentId });
  }

  history(): Promise<Array<{ verb: string; amountUnits: string; state: string; person: string | null }>> {
    return this.ask('{ savingsHistory(limit: 20) { verb amountUnits state person } }');
  }
}
