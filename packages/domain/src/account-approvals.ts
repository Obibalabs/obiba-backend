import { createPublicKey, verify as nodeVerify } from 'node:crypto';
import { invoicePreimage, ed25519KeyBytes, EncodingError, sha256, type Invoice } from './encoding';

export const ACCOUNT_V2_TAG = 'obiba-account/v2';
const PURPOSES_V2 = ['Payment', 'Change', 'BeginRecovery', 'CancelRecovery', 'Freeze', 'Veto'] as const;
export type PurposeV2 = (typeof PURPOSES_V2)[number];
const KINDS_V2 = ['Transfer', 'PayInvoice', 'Deposit'] as const;
export type OpKindV2 = (typeof KINDS_V2)[number];

export interface OpV2 {
  op_id: string;
  kind: OpKindV2;
  token: string;
  receiver: string;
  amount: string;
  expires_at_ns: string;
  memo: string | null;
}

export interface SignedInvoiceV2 {
  invoice: Invoice;
  signature: string;
}

export type AccountChange =
  | { type: 'limits'; daily_limit: string; max_op_amount: string | null }
  | { type: 'add_passkey' | 'remove_passkey'; passkey: string }
  | { type: 'add_token'; token: string; decimals: number }
  | { type: 'remove_token'; token: string }
  | { type: 'unfreeze' | 'cancel_pending' }
  | { type: 'set_guardian'; public_key: string }
  | { type: 'set_desks'; public_keys: string[] }
  | { type: 'set_recovery_key'; public_key: string | null }
  | { type: 'upgrade'; code_hash: string };

export interface PasskeyApproval {
  key: string;
  authenticator_data: string;
  client_data: string;
  signature: string;
}

export interface TreasuryOrder {
  order_id: string;
  token: string;
  root: string;
  line_count: number;
  total: string;
  route: 'direct' | 'intents';
  accounts: string[];
  first_at_ns: string;
  min_interval_ns: string;
  max_runs: number;
  end_at_ns: string;
  policy_version: number;
}

export type TreasuryAction =
  | { type: 'pause_order' | 'cancel_order' | 'resume_order'; order_id: string }
  | { type: 'set_policy'; members: Array<{ key: string; roles: number }>; threshold: number }
  | { type: 'dispute_recovery' }
  | { type: 'set_limit'; daily_limit: string }
  | { type: 'unfreeze' };

export interface PayoutLine {
  receiver: string;
  amount: string;
}

export interface ProvenLine extends PayoutLine {
  index: number;
  path: string[];
}

export interface IntentsPayoutLine {
  recipientType: 'CONFIDENTIAL_INTENTS' | 'INTENTS' | 'DESTINATION_CHAIN';
  destinationAsset: string;
  recipient: string;
  amount: string;
  confidentiality?: 'basic' | 'advanced';
}

const MAX_LINES = 1024;
const MAX_AUTHENTICATOR_DATA = 512;
const MAX_CLIENT_DATA = 1024;

class Bytes {
  private readonly parts: Buffer[] = [];

  uint(value: bigint | number | string, size: number): this {
    const v = BigInt(value);
    if (v < 0n || v >> BigInt(size * 8) !== 0n) throw new EncodingError('number out of range');
    const b = Buffer.alloc(size);
    for (let i = 0; i < size; i++) b[i] = Number((v >> BigInt(8 * i)) & 0xffn);
    return this.raw(b);
  }
  raw(b: Uint8Array): this {
    this.parts.push(Buffer.from(b));
    return this;
  }
  text(s: string): this {
    const b = Buffer.from(s, 'utf8');
    return this.uint(b.length, 4).raw(b);
  }
  hex(s: string, size: number): this {
    return this.raw(hexBytes(s, size));
  }
  option<T>(v: T | null, write: (v: T) => unknown): this {
    this.uint(v === null ? 0 : 1, 1);
    if (v !== null) write(v);
    return this;
  }
  done(): Buffer {
    return Buffer.concat(this.parts);
  }
}

function hexBytes(s: string, size: number): Buffer {
  if (!new RegExp(`^[0-9a-f]{${size * 2}}$`).test(s)) throw new EncodingError('invalid hex');
  return Buffer.from(s, 'hex');
}

export function passkeyBytes(key: string): Buffer {
  const b = Buffer.from(key, 'base64');
  if (b.length !== 33 || (b[0] !== 2 && b[0] !== 3) || b.toString('base64') !== key) throw new EncodingError('invalid passkey');
  return b;
}

function accountDigest(networkId: string, account: string, purpose: PurposeV2, payload: Buffer): Buffer {
  const b = new Bytes().text(ACCOUNT_V2_TAG).text(networkId).text(account).uint(PURPOSES_V2.indexOf(purpose), 1);
  return sha256(b.uint(payload.length, 4).raw(payload).done());
}

export function paymentDigest(networkId: string, account: string, payContract: string, op: OpV2, invoice: Invoice | null): Buffer {
  const kind = KINDS_V2.indexOf(op.kind);
  if (kind < 0) throw new EncodingError('unknown payment kind');
  if ((op.kind === 'PayInvoice') !== (invoice !== null)) throw new EncodingError('invoice does not match the payment kind');
  const b = new Bytes().text(op.op_id).uint(kind, 1).text(op.token).text(op.receiver).uint(op.amount, 16).uint(op.expires_at_ns, 8);
  b.option(op.memo, (m) => b.text(m));
  b.option(invoice, (i) => b.raw(sha256(invoicePreimage(networkId, payContract, i))));
  return accountDigest(networkId, account, 'Payment', b.done());
}

export function changeDigest(networkId: string, account: string, nonce: string, change: AccountChange): Buffer {
  const b = new Bytes().uint(nonce, 8);
  switch (change.type) {
    case 'limits':
      b.uint(0, 1).uint(change.daily_limit, 16).option(change.max_op_amount, (v) => b.uint(v, 16));
      break;
    case 'add_passkey':
    case 'remove_passkey':
      b.uint(change.type === 'add_passkey' ? 1 : 2, 1).raw(passkeyBytes(change.passkey));
      break;
    case 'add_token':
      b.uint(3, 1).text(change.token).uint(change.decimals, 1);
      break;
    case 'remove_token':
      b.uint(4, 1).text(change.token);
      break;
    case 'unfreeze':
      b.uint(5, 1);
      break;
    case 'set_guardian':
      b.uint(6, 1).raw(ed25519KeyBytes(change.public_key));
      break;
    case 'set_desks':
      b.uint(7, 1).raw(deskKeyBytes(change.public_keys));
      break;
    case 'set_recovery_key':
      b.uint(8, 1).option(change.public_key, (k) => b.raw(ed25519KeyBytes(k)));
      break;
    case 'upgrade':
      b.uint(9, 1).hex(change.code_hash, 32);
      break;
    case 'cancel_pending':
      b.uint(10, 1);
      break;
    default:
      throw new EncodingError('unknown change');
  }
  return accountDigest(networkId, account, 'Change', b.done());
}

export const DESK_COUNT = 2;

export interface DeskProof {
  keys: string[];
  sigs: string[];
}

function deskKeyBytes(keys: readonly string[]): Buffer {
  if (keys.length !== DESK_COUNT || new Set(keys).size !== DESK_COUNT) throw new EncodingError('two different desks are required');
  return Buffer.concat(keys.map((k) => Buffer.from(ed25519KeyBytes(k))));
}

export function deskSetHash(keys: readonly string[]): string {
  return sha256(new Bytes().text('obiba-recovery-desks/v1').raw(deskKeyBytes(keys)).done()).toString('hex');
}

export const RECOVERY_APPROVAL_LIFE_MS = 36 * 3_600_000;

export function recoveryExpiryNs(approvedAtMs: number): string {
  return (BigInt(approvedAtMs + RECOVERY_APPROVAL_LIFE_MS) * 1_000_000n).toString();
}

export function recoveryDigest(networkId: string, account: string, nonce: string, newKey: string, expiresAtNs: string): Buffer {
  return accountDigest(networkId, account, 'BeginRecovery', new Bytes().uint(nonce, 8).raw(passkeyBytes(newKey)).uint(expiresAtNs, 8).done());
}

export function cancelRecoveryDigest(networkId: string, account: string, nonce: string, newKey: string): Buffer {
  return accountDigest(networkId, account, 'CancelRecovery', new Bytes().uint(nonce, 8).raw(passkeyBytes(newKey)).done());
}

export function freezeDigest(networkId: string, account: string, nonce: string, untilNs: string): Buffer {
  return accountDigest(networkId, account, 'Freeze', new Bytes().uint(nonce, 8).uint(untilNs, 8).done());
}

export function vetoDigest(networkId: string, account: string, nonce: string): Buffer {
  return accountDigest(networkId, account, 'Veto', new Bytes().uint(nonce, 8).uint(0, 8).done());
}

function treasuryBytes(tag: string, networkId: string, treasury: string, id: string): Bytes {
  return new Bytes().text(tag).text(networkId).text(treasury).hex(id, 16);
}

export function businessId(networkId: string, treasury: string, founder: string, salt: string): string {
  return sha256(treasuryBytes('obiba-business/v1', networkId, treasury, salt).raw(passkeyBytes(founder)).done()).subarray(0, 16).toString('hex');
}

export function orderDigest(networkId: string, treasury: string, business: string, o: TreasuryOrder): Buffer {
  const b = treasuryBytes('obiba-order/v1', networkId, treasury, business);
  b.hex(o.order_id, 16).text(o.token).hex(o.root, 32).uint(o.line_count, 4).uint(o.total, 16).uint(o.route === 'direct' ? 0 : 1, 1).uint(o.accounts.length, 1);
  for (const a of o.accounts) b.text(a);
  b.uint(o.first_at_ns, 8).uint(o.min_interval_ns, 8).uint(o.max_runs, 4).uint(o.end_at_ns, 8).uint(o.policy_version, 4);
  return sha256(b.done());
}

export function treasuryActionDigest(networkId: string, treasury: string, business: string, nonce: string, action: TreasuryAction): Buffer {
  const b = treasuryBytes('obiba-member/v1', networkId, treasury, business).uint(nonce, 8);
  switch (action.type) {
    case 'pause_order':
    case 'cancel_order':
    case 'resume_order':
      b.uint(['pause_order', 'cancel_order', 'resume_order'].indexOf(action.type), 1).hex(action.order_id, 16);
      break;
    case 'set_policy':
      b.uint(3, 1).uint(action.members.length, 1);
      for (const m of action.members) b.raw(passkeyBytes(m.key)).uint(m.roles, 1);
      b.uint(action.threshold, 1);
      break;
    case 'dispute_recovery':
      b.uint(4, 1);
      break;
    case 'set_limit':
      b.uint(5, 1).uint(action.daily_limit, 16);
      break;
    case 'unfreeze':
      b.uint(6, 1);
      break;
    default:
      throw new EncodingError('unknown action');
  }
  return sha256(b.done());
}

export function treasuryRecoveryDigest(networkId: string, treasury: string, business: string, nonce: string, oldKey: string, newKey: string, expiresAtNs: string | null): Buffer {
  const b = treasuryBytes('obiba-recovery/v2', networkId, treasury, business).uint(nonce, 8);
  return sha256(b.raw(passkeyBytes(oldKey)).raw(passkeyBytes(newKey)).uint(expiresAtNs ?? 0, 8).done());
}

export function treasuryFreezeDigest(networkId: string, treasury: string, business: string, untilNs: string): Buffer {
  return sha256(treasuryBytes('obiba-freeze/v1', networkId, treasury, business).uint(untilNs, 8).done());
}

export function payoutTree(lines: readonly PayoutLine[]): { root: string; total: string; lines: ProvenLine[] } {
  if (lines.length === 0 || lines.length > MAX_LINES) throw new EncodingError('a payout list has 1 to 1024 lines');
  let level = lines.map((l, i) => {
    if (BigInt(l.amount) <= 0n) throw new EncodingError('a payout amount must be positive');
    return sha256(new Bytes().uint(0, 1).uint(i, 4).text(l.receiver).uint(l.amount, 16).done());
  });
  while (level.length & (level.length - 1)) level.push(Buffer.alloc(32));
  const paths = lines.map((): string[] => []);
  for (let depth = 0; level.length > 1; depth++) {
    paths.forEach((p, i) => p.push(level[(i >> depth) ^ 1]!.toString('hex')));
    const next: Buffer[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(sha256(Buffer.concat([Buffer.from([1]), level[i]!, level[i + 1]!])));
    level = next;
  }
  return {
    root: level[0]!.toString('hex'),
    total: lines.reduce((sum, l) => sum + BigInt(l.amount), 0n).toString(),
    lines: lines.map((l, index) => ({ index, receiver: l.receiver, amount: l.amount, path: paths[index]! })),
  };
}

export function intentsLineReceiver(line: IntentsPayoutLine): string {
  if (!line.destinationAsset || !line.recipient) throw new EncodingError('line destination and recipient are required');
  if (line.recipientType === 'CONFIDENTIAL_INTENTS') {
    if (line.confidentiality !== 'basic' && line.confidentiality !== 'advanced') throw new EncodingError('confidentiality mode is required');
  } else if (line.confidentiality !== undefined) {
    throw new EncodingError('confidentiality mode is only valid for confidential recipients');
  }
  return JSON.stringify([line.recipientType, line.destinationAsset, line.recipient, line.confidentiality ?? null]);
}

export function intentsOrderRoot(saltHex: string, treeRootHex: string): string {
  return sha256(new Bytes().text('obiba-intents-root/v1').hex(saltHex, 32).hex(treeRootHex, 32).done()).toString('hex');
}

export function intentsPayoutTree(lines: readonly IntentsPayoutLine[], saltHex: string): { root: string; total: string; lines: ProvenLine[] } {
  const tree = payoutTree(lines.map((line) => ({ receiver: intentsLineReceiver(line), amount: line.amount })));
  return { root: intentsOrderRoot(saltHex, tree.root), total: tree.total, lines: tree.lines };
}

const COSE_P256_HEAD = Buffer.from('a5010203262001215820', 'hex');
const COSE_P256_Y = Buffer.from('225820', 'hex');

export function passkeyFromCose(cose: Uint8Array): string {
  const b = Buffer.from(cose);
  if (b.length !== 77 || !b.subarray(0, 10).equals(COSE_P256_HEAD) || !b.subarray(42, 45).equals(COSE_P256_Y)) throw new EncodingError('passkey is not a P-256 key');
  return Buffer.concat([Buffer.from([2 + (b[76]! & 1)]), b.subarray(10, 42)]).toString('base64');
}

export function rawP256Signature(der: Uint8Array): Buffer {
  const b = Buffer.from(der);
  const bad = () => new EncodingError('invalid passkey signature');
  if (b.length < 8 || b[0] !== 0x30 || b[1] !== b.length - 2) throw bad();
  const out = Buffer.alloc(64);
  let at = 2;
  for (const end of [32, 64]) {
    const length = b[at + 1];
    if (b[at] !== 2 || length === undefined || length === 0 || at + 2 + length > b.length) throw bad();
    let value = b.subarray(at + 2, at + 2 + length);
    if (value[0]! & 0x80) throw bad();
    if (value.length > 1 && value[0] === 0) {
      if (!(value[1]! & 0x80)) throw bad();
      value = value.subarray(1);
    }
    if (value.length > 32) throw bad();
    value.copy(out, end - value.length);
    at += 2 + length;
  }
  if (at !== b.length) throw bad();
  return out;
}

export interface PasskeyResponse {
  authenticatorData: string;
  clientDataJSON: string;
  signature: string;
}

export function passkeyApproval(cose: Uint8Array, response: PasskeyResponse): PasskeyApproval {
  return approvalByKey(passkeyFromCose(cose), response);
}

export function approvalByKey(key: string, response: PasskeyResponse): PasskeyApproval {
  const auth = Buffer.from(response.authenticatorData, 'base64url');
  const client = Buffer.from(response.clientDataJSON, 'base64url');
  if (auth.length < 37 || auth.length > MAX_AUTHENTICATOR_DATA || client.length > MAX_CLIENT_DATA) throw new EncodingError('passkey response is too long');
  return {
    key,
    authenticator_data: auth.toString('base64'),
    client_data: client.toString('base64'),
    signature: rawP256Signature(Buffer.from(response.signature, 'base64url')).toString('base64'),
  };
}

export function verifyPasskeyApproval(cose: Uint8Array, approval: PasskeyApproval, rpId: string, digest: Uint8Array): boolean {
  try {
    return approval.key === passkeyFromCose(cose) && verifyApprovalByKey(approval, rpId, digest);
  } catch {
    return false;
  }
}

const COMPRESSED_P256_SPKI = Buffer.from('3039301306072a8648ce3d020106082a8648ce3d030107032200', 'hex');

export function passkeyPoint(key: string): { x: Buffer; y: Buffer } {
  const jwk = createPublicKey({ key: Buffer.concat([COMPRESSED_P256_SPKI, passkeyBytes(key)]), format: 'der', type: 'spki' }).export({ format: 'jwk' });
  return { x: Buffer.from(jwk.x!, 'base64url'), y: Buffer.from(jwk.y!, 'base64url') };
}

export function verifyApprovalByKey(approval: PasskeyApproval, rpId: string, digest: Uint8Array): boolean {
  try {
    const auth = Buffer.from(approval.authenticator_data, 'base64');
    const client = Buffer.from(approval.client_data, 'base64');
    const signature = Buffer.from(approval.signature, 'base64');
    if (auth.length < 37 || auth.length > MAX_AUTHENTICATOR_DATA || client.length > MAX_CLIENT_DATA || signature.length !== 64) return false;
    if (!auth.subarray(0, 32).equals(sha256(Buffer.from(rpId))) || (auth[32]! & 5) !== 5) return false;
    const said = JSON.parse(client.toString('utf8')) as { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown; topOrigin?: unknown };
    if (said.type !== 'webauthn.get' || said.challenge !== Buffer.from(digest).toString('base64url') || said.origin !== `https://${rpId}`) return false;
    if ((said.crossOrigin !== undefined && said.crossOrigin !== false) || said.topOrigin !== undefined) return false;
    const point = passkeyPoint(approval.key);
    const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: point.x.toString('base64url'), y: point.y.toString('base64url') }, format: 'jwk' });
    return nodeVerify('sha256', Buffer.concat([auth, sha256(client)]), { key, dsaEncoding: 'ieee-p1363' }, signature);
  } catch {
    return false;
  }
}
