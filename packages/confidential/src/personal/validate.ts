import { Address, Keypair, buildAuthorizationEntryPreimage, hash, xdr } from '@stellar/stellar-sdk';
import type { InvocationRequest } from '../soroban';

export const PROOF_BYTES = 16224;
export const MAX_AUTH_LEDGERS = 2_000;

export class InvalidPayment extends Error {}

const TRANSFER_FIELDS: Record<string, number> = {
  b_tilde: 32, b_tilde_aud_s: 32, c_spend_new: 64, c_transfer: 64, r_e_point: 64, r_tilde_aud_r: 32,
  r_tilde_aud_s: 32, sigma: 32, v_tilde: 32, v_tilde_aud_r: 32, v_tilde_aud_s: 32,
};
const REGISTER_FIELDS: Record<string, number> = { pvk: 64, y: 64 };
const WITHDRAW_FIELDS: Record<string, number> = {
  b_tilde: 32, b_tilde_aud_s: 32, c_spend_new: 64, r_e_point: 64, r_tilde_aud_s: 32, sigma: 32,
};

function scval(value: string): xdr.ScVal {
  try {
    return xdr.ScVal.fromXDR(value, 'base64');
  } catch {
    throw new InvalidPayment('malformed argument');
  }
}

function address(value: xdr.ScVal): string {
  if (value.type !== 'scvAddress') throw new InvalidPayment('expected an address');
  return Address.fromScVal(value).toString();
}

function struct(value: xdr.ScVal, fields: string[]): Map<string, xdr.ScVal> {
  if (value.type !== 'scvMap') throw new InvalidPayment('expected a record');
  const entries = value.map ?? [];
  const keys = entries.map((e) => (e.key.type === 'scvSymbol' ? e.key.sym.toString() : ''));
  if (keys.length !== fields.length || keys.some((k, i) => k !== fields[i])) throw new InvalidPayment('unexpected record fields');
  return new Map(entries.map((e, i) => [keys[i]!, e.val]));
}

function bytes(value: xdr.ScVal, length: number): Buffer {
  if (value.type !== 'scvBytes') throw new InvalidPayment('expected bytes');
  const b = Buffer.from(value.bytes.value);
  if (b.length !== length) throw new InvalidPayment('wrong byte length');
  return b;
}

function envelope(data: xdr.ScVal, fields: Record<string, number>): Map<string, Buffer> {
  if (data.type !== 'scvBytes') throw new InvalidPayment('expected payment data');
  let decoded: xdr.ScVal;
  try {
    decoded = xdr.ScVal.fromXDR(data.bytes.value);
  } catch {
    throw new InvalidPayment('malformed payment data');
  }
  const outer = struct(decoded, ['payload', 'proof']);
  bytes(outer.get('proof')!, PROOF_BYTES);
  const names = Object.keys(fields).sort();
  const payload = struct(outer.get('payload')!, names);
  return new Map(names.map((n) => [n, bytes(payload.get(n)!, fields[n]!)]));
}

export interface AuthCheck {
  account: string;
  latestLedger: number;
  passphrase: string;
}

function signatureValid(entry: xdr.SorobanAuthorizationEntry, signature: xdr.ScVal, account: string, expiry: number, passphrase: string): boolean {
  if (signature.type !== 'scvVec' || signature.vec?.length !== 1) return false;
  const item = signature.vec[0]!;
  if (item.type !== 'scvMap') return false;
  const fields = new Map((item.map ?? []).map((e) => [e.key.type === 'scvSymbol' ? e.key.sym.toString() : '', e.val]));
  const publicKey = fields.get('public_key');
  const sig = fields.get('signature');
  if (fields.size !== 2 || publicKey?.type !== 'scvBytes' || sig?.type !== 'scvBytes') return false;
  const signer = Keypair.fromPublicKey(account);
  if (!Buffer.from(publicKey.bytes.value).equals(signer.rawPublicKey())) return false;
  const payload = hash(Buffer.from(buildAuthorizationEntryPreimage(entry, expiry, passphrase).toXDR()));
  try {
    return signer.verify(payload, Buffer.from(sig.bytes.value));
  } catch {
    return false;
  }
}

export function checkAuth(request: InvocationRequest, check: AuthCheck, subOk: (subs: xdr.SorobanAuthorizedInvocation[]) => boolean = (subs) => subs.length === 0): void {
  if (request.auth.length !== 1) throw new InvalidPayment('expected one authorization');
  let entry: xdr.SorobanAuthorizationEntry;
  try {
    entry = xdr.SorobanAuthorizationEntry.fromXDR(request.auth[0]!, 'base64');
  } catch {
    throw new InvalidPayment('malformed authorization');
  }
  const credentials = entry.credentials;
  if (credentials.type !== 'sorobanCredentialsAddress' && credentials.type !== 'sorobanCredentialsAddressV2') throw new InvalidPayment('unsupported authorization');
  const signed = credentials.value;
  if (Address.fromScAddress(signed.address).toString() !== check.account) throw new InvalidPayment('authorization from another account');
  const expiry = signed.signatureExpirationLedger;
  if (expiry <= check.latestLedger || expiry > check.latestLedger + MAX_AUTH_LEDGERS) throw new InvalidPayment('authorization expiry out of range');
  if (!signatureValid(entry, signed.signature, check.account, expiry, check.passphrase)) throw new InvalidPayment('authorization signature is not valid');
  const root = entry.rootInvocation;
  if (!subOk(root.subInvocations)) throw new InvalidPayment('authorization covers other calls');
  const fn = root.function;
  if (fn.type !== 'sorobanAuthorizedFunctionTypeContractFn') throw new InvalidPayment('authorization is not a contract call');
  const call = fn.contractFn;
  if (Address.fromScAddress(call.contractAddress).toString() !== request.contract) throw new InvalidPayment('authorization for another contract');
  if (call.functionName.toString() !== request.fn) throw new InvalidPayment('authorization for another function');
  const args = call.args.map((a) => a.toXDR('base64'));
  if (args.length !== request.args.length || args.some((a, i) => a !== scval(request.args[i]!).toXDR('base64'))) {
    throw new InvalidPayment('authorization for other arguments');
  }
}

export interface TransferCheck extends AuthCheck {
  token: string;
  to: string;
}

export function checkTransfer(request: InvocationRequest, check: TransferCheck): string {
  if (request.contract !== check.token || request.fn !== 'confidential_transfer') throw new InvalidPayment('not a private payment');
  if (request.args.length !== 3) throw new InvalidPayment('wrong argument count');
  const [from, to, data] = request.args.map(scval) as [xdr.ScVal, xdr.ScVal, xdr.ScVal];
  if (address(from) !== check.account) throw new InvalidPayment('payment from another account');
  if (address(to) !== check.to) throw new InvalidPayment('payment to another account');
  if (check.to === check.account) throw new InvalidPayment('payment to self');
  const payload = envelope(data, TRANSFER_FIELDS);
  checkAuth(request, check);
  return payload.get('c_transfer')!.toString('hex');
}

export interface MergeCheck extends AuthCheck {
  token: string;
}

export function checkMerge(request: InvocationRequest, check: MergeCheck): void {
  if (request.contract !== check.token || request.fn !== 'merge') throw new InvalidPayment('not a merge');
  if (request.args.length !== 1 || address(scval(request.args[0]!)) !== check.account) throw new InvalidPayment('merge for another account');
  checkAuth(request, check);
}

export interface RegisterCheck extends AuthCheck {
  token: string;
  auditorId: number;
  spendingKey: string;
  viewingKey: string;
}

export function checkRegister(request: InvocationRequest, check: RegisterCheck): void {
  if (request.contract !== check.token || request.fn !== 'register') throw new InvalidPayment('not a registration');
  if (request.args.length !== 3) throw new InvalidPayment('wrong argument count');
  const [account, auditor, data] = request.args.map(scval) as [xdr.ScVal, xdr.ScVal, xdr.ScVal];
  if (address(account) !== check.account) throw new InvalidPayment('registration for another account');
  if (auditor.type !== 'scvU32' || auditor.u32 !== check.auditorId) throw new InvalidPayment('wrong auditor');
  const payload = envelope(data, REGISTER_FIELDS);
  if (payload.get('y')!.toString('hex') !== check.spendingKey || payload.get('pvk')!.toString('hex') !== check.viewingKey) {
    throw new InvalidPayment('keys do not match');
  }
  checkAuth(request, check);
}

export interface ShieldCheck extends AuthCheck {
  token: string;
  underlying: string;
  units: bigint;
}

function i128(value: xdr.ScVal): bigint {
  if (value.type !== 'scvI128') throw new InvalidPayment('expected an amount');
  return (BigInt(value.i128.hi) << 64n) + BigInt.asUintN(64, BigInt(value.i128.lo));
}

export interface WithdrawCheck extends AuthCheck {
  token: string;
  to: string;
  units: bigint;
}

export function checkWithdraw(request: InvocationRequest, check: WithdrawCheck): void {
  if (request.contract !== check.token || request.fn !== 'withdraw') throw new InvalidPayment('not a withdrawal');
  if (request.args.length !== 4) throw new InvalidPayment('wrong argument count');
  if (check.units <= 0n) throw new InvalidPayment('invalid withdrawal amount');
  const [from, to, amount, data] = request.args.map(scval) as [xdr.ScVal, xdr.ScVal, xdr.ScVal, xdr.ScVal];
  if (address(from) !== check.account) throw new InvalidPayment('withdrawal from another account');
  if (address(to) !== check.to) throw new InvalidPayment('withdrawal to wrong destination');
  const units = i128(amount);
  if (units <= 0n || units !== check.units) throw new InvalidPayment('wrong withdrawal amount');
  envelope(data, WITHDRAW_FIELDS);
  checkAuth(request, check);
}

export function checkShield(request: InvocationRequest, check: ShieldCheck): void {
  if (request.contract !== check.token || request.fn !== 'deposit') throw new InvalidPayment('not a deposit');
  if (request.args.length !== 3) throw new InvalidPayment('wrong argument count');
  const [from, to, amount] = request.args.map(scval) as [xdr.ScVal, xdr.ScVal, xdr.ScVal];
  if (address(from) !== check.account || address(to) !== check.account) throw new InvalidPayment('deposit for another account');
  if (i128(amount) !== check.units) throw new InvalidPayment('wrong deposit amount');
  checkAuth(request, check, (subs) => {
    if (subs.length !== 1 || subs[0]!.subInvocations.length !== 0) return false;
    const fn = subs[0]!.function;
    if (fn.type !== 'sorobanAuthorizedFunctionTypeContractFn') return false;
    const call = fn.contractFn;
    if (Address.fromScAddress(call.contractAddress).toString() !== check.underlying || call.functionName.toString() !== 'transfer') return false;
    if (call.args.length !== 3) return false;
    try {
      return address(call.args[0]!) === check.account && address(call.args[1]!) === check.token && i128(call.args[2]!) === check.units;
    } catch {
      return false;
    }
  });
}
