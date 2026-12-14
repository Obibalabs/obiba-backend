import { randomBytes } from 'node:crypto';
import { Address, Keypair, Networks, StrKey, authorizeInvocation, xdr } from '@stellar/stellar-sdk';
import type { ChainAccount, PersonalChain } from '../src/personal/chain';
import { PROOF_BYTES } from '../src/personal/validate';
import type { InvocationRequest } from '../src/soroban';

export const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 9));
export const OTHER_TOKEN = StrKey.encodeContract(Buffer.alloc(32, 8));
export const keypair = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n));
export const point = () => randomBytes(64).toString('hex');
export class FakePersonalChain implements PersonalChain {
  ledger = 5_000;
  failing = false;
  calls: string[] = [];
  created = new Set<string>();
  auditors = new Map<number, { point: string; account: string }>();
  allowed = new Set<string>();
  registered = new Map<string, ChainAccount>();
  async latestLedger() { return this.ledger; }
  async accountExists(account: string) { return this.created.has(account); }
  async createAccount(account: string) { this.step(`create:${account}`); this.created.add(account); return 'tx-create'; }
  async auditorAccount(id: number) { return this.auditors.get(id)?.account ?? null; }
  async auditorKey(id: number) { return this.auditors.get(id)?.point ?? null; }
  async bindAuditorKey(id: number, p: string, account: string) { this.step(`bind:${id}`); this.auditors.set(id, { point: p, account }); return 'tx-bind'; }
  async membershipPending(account: string) { return this.allowed.has(account); }
  async allowRegistration(account: string, id: number, group: number) { this.step(`allow:${id}:${group}`); this.allowed.add(account); return 'tx-allow'; }
  async confidentialAccount(account: string) { return this.registered.get(account) ?? null; }
  private step(name: string) {
    if (this.failing) throw new Error('rpc down');
    this.calls.push(name);
  }
}
export const sym = (s: string) => xdr.ScVal.scvSymbol(s);
export const bytes = (n: number) => xdr.ScVal.scvBytes(randomBytes(n));
export const record = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(Object.keys(fields).sort().map((k) => new xdr.ScMapEntry({ key: sym(k), val: fields[k]! })));

export function transferData(opts: { proof?: number; extra?: boolean; short?: string; commitment?: string } = {}): xdr.ScVal {
  const sizes: Record<string, number> = {
    b_tilde: 32, b_tilde_aud_s: 32, c_spend_new: 64, c_transfer: 64, r_e_point: 64, r_tilde_aud_r: 32,
    r_tilde_aud_s: 32, sigma: 32, v_tilde: 32, v_tilde_aud_r: 32, v_tilde_aud_s: 32,
  };
  const payload: Record<string, xdr.ScVal> = {};
  for (const [k, n] of Object.entries(sizes)) payload[k] = bytes(k === opts.short ? n - 1 : n);
  if (opts.commitment) payload.c_transfer = xdr.ScVal.scvBytes(Buffer.from(opts.commitment, 'hex'));
  if (opts.extra) payload.amount = bytes(32);
  return xdr.ScVal.scvBytes(record({ payload: record(payload), proof: bytes(opts.proof ?? PROOF_BYTES) }).toXDR());
}

export function registerData(keys: { spendingKey: string; viewingKey: string }): xdr.ScVal {
  const payload = record({ pvk: xdr.ScVal.scvBytes(Buffer.from(keys.viewingKey, 'hex')), y: xdr.ScVal.scvBytes(Buffer.from(keys.spendingKey, 'hex')) });
  return xdr.ScVal.scvBytes(record({ payload, proof: bytes(PROOF_BYTES) }).toXDR());
}

export const addr = (account: string) => new Address(account).toScVal();

export interface SignOptions { signer?: Keypair; expiry?: number; contract?: string; fn?: string; args?: xdr.ScVal[]; sub?: boolean; unsigned?: boolean }

export async function invocation(kp: Keypair, contract: string, fn: string, args: xdr.ScVal[], o: SignOptions = {}): Promise<InvocationRequest> {
  const call = (c: string, f: string, a: xdr.ScVal[]) => new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: Address.fromString(c).toScAddress(), functionName: f, args: a }),
    ),
    subInvocations: [],
  });
  const root = call(o.contract ?? contract, o.fn ?? fn, o.args ?? args);
  const tree = o.sub ? new xdr.SorobanAuthorizedInvocation({ function: root.function, subInvocations: [call(OTHER_TOKEN, 'transfer', [])] }) : root;
  const signer = o.signer ?? kp;
  let entry = await authorizeInvocation({ signer, validUntilLedgerSeq: o.expiry ?? 5_100, invocation: tree, networkPassphrase: Networks.TESTNET, publicKey: kp.publicKey() });
  if (o.unsigned) {
    const c = entry.credentials;
    if (c.type !== 'sorobanCredentialsAddress' && c.type !== 'sorobanCredentialsAddressV2') throw new Error('unexpected credentials');
    const blank = new xdr.SorobanAddressCredentials({
      address: c.value.address, nonce: c.value.nonce, signatureExpirationLedger: c.value.signatureExpirationLedger, signature: xdr.ScVal.scvVoid(),
    });
    entry = new xdr.SorobanAuthorizationEntry({
      credentials: c.type === 'sorobanCredentialsAddress' ? xdr.SorobanCredentials.sorobanCredentialsAddress(blank) : xdr.SorobanCredentials.sorobanCredentialsAddressV2(blank),
      rootInvocation: entry.rootInvocation,
    });
  }
  return { contract, fn, args: args.map((a) => a.toXDR('base64')), auth: [entry.toXDR('base64')] };
}

export const transfer = (from: Keypair, to: string, o: SignOptions & { data?: xdr.ScVal } = {}) =>
  invocation(from, TOKEN, 'confidential_transfer', [addr(from.publicKey()), addr(to), o.data ?? transferData()], o);
export const register = (kp: Keypair, auditorId: number, keys: { spendingKey: string; viewingKey: string }, o: SignOptions = {}) =>
  invocation(kp, TOKEN, 'register', [addr(kp.publicKey()), xdr.ScVal.scvU32(auditorId), registerData(keys)], o);
