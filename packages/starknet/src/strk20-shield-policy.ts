import { ec, hash } from 'starknet';
import { normalizeHex } from './assets';
import { strk20Felt, strk20ViewingKey } from './strk20-invoke';

const addressLimit = (1n << 251n) - 256n;
const u128 = 1n << 128n;
const notesStorageBase = BigInt(hash.starknetKeccak('notes'));

const CHANNEL_KEY_TAG = 'CHANNEL_KEY_TAG:V1';
const NOTE_ID_TAG = 'NOTE_ID_TAG:V1';
const NULLIFIER_TAG = 'NULLIFIER_TAG:V1';
const SUBCHANNEL_MARKER_TAG = 'SUBCHANNEL_MARKER_TAG:V1';

function tagFelt(tag: string): bigint {
  if (tag.length > 31) throw new Error('Invalid STRK20 domain tag');
  return BigInt('0x' + Buffer.from(tag, 'ascii').toString('hex'));
}

export function strk20Poseidon(tag: string, ...values: bigint[]): string {
  return normalizeHex('0x' + ec.starkCurve.poseidonHashMany([tagFelt(tag), ...values]).toString(16));
}

export function strk20PublicKey(viewingKey: string): string {
  const scalar = BigInt(strk20ViewingKey(viewingKey));
  const bytes = ec.starkCurve.getPublicKey(scalar.toString(16).padStart(64, '0'));
  return normalizeHex('0x' + Buffer.from(bytes.slice(1, 33)).toString('hex'));
}

export function strk20ChannelKey(sender: string, senderViewingKey: string, recipient: string, recipientPublicKey: string): string {
  return strk20Poseidon(CHANNEL_KEY_TAG, BigInt(strk20Felt(sender, addressLimit)), BigInt(strk20ViewingKey(senderViewingKey)),
    BigInt(strk20Felt(recipient, addressLimit)), BigInt(strk20Felt(recipientPublicKey)));
}

export function strk20SelfChannelKey(account: string, viewingKey: string): string {
  return strk20ChannelKey(account, viewingKey, account, strk20PublicKey(viewingKey));
}

export function strk20NoteId(channelKey: string, token: string, index: number): string {
  if (!Number.isSafeInteger(index) || index < 0) throw new Error('Invalid STRK20 note index');
  return strk20Poseidon(NOTE_ID_TAG, BigInt(strk20Felt(channelKey)), BigInt(strk20Felt(token, addressLimit)), BigInt(index), 0n);
}

export function strk20Nullifier(channelKey: string, token: string, index: number, viewingKey: string): string {
  if (!Number.isSafeInteger(index) || index < 0) throw new Error('Invalid STRK20 note index');
  return strk20Poseidon(NULLIFIER_TAG, BigInt(strk20Felt(channelKey)), BigInt(strk20Felt(token, addressLimit)), BigInt(index), 0n,
    BigInt(strk20ViewingKey(viewingKey)));
}

export function strk20SubchannelMarker(channelKey: string, recipient: string, recipientPublicKey: string, token: string): string {
  return strk20Poseidon(SUBCHANNEL_MARKER_TAG, BigInt(strk20Felt(channelKey)), BigInt(strk20Felt(recipient, addressLimit)),
    BigInt(strk20Felt(recipientPublicKey)), BigInt(strk20Felt(token, addressLimit)));
}

export function strk20NoteStorageAddress(noteId: string): string {
  const slot = BigInt(hash.computePedersenHash('0x' + notesStorageBase.toString(16), strk20Felt(noteId))) % addressLimit;
  return normalizeHex('0x' + slot.toString(16));
}

export const STRK20_ACTIONS = ['WriteOnce', 'Append', 'TransferFrom', 'TransferTo', 'EmitViewingKeySet', 'EmitWithdrawal',
  'EmitDeposit', 'EmitOpenNoteCreated', 'EmitEncNoteCreated', 'EmitNoteUsed', 'Invoke', 'InvokeWithComputation'] as const;

export type Strk20ActionName = typeof STRK20_ACTIONS[number];
export type Strk20Action = { name: Strk20ActionName; fields: string[] };
export type Strk20ApplyCall = { actions: Strk20Action[]; screening: string[] | null };

const fixedWidths: Record<Strk20ActionName, number | null> = {
  WriteOnce: null, Append: 4, TransferFrom: 3, TransferTo: 3, EmitViewingKeySet: 5, EmitWithdrawal: 6,
  EmitDeposit: 3, EmitOpenNoteCreated: 5, EmitEncNoteCreated: 2, EmitNoteUsed: 1, Invoke: null, InvokeWithComputation: null,
};

export function decodeStrk20Apply(calldata: string[]): Strk20ApplyCall {
  const felts = calldata.map((value) => strk20Felt(value));
  let at = 0;
  const next = () => {
    if (at >= felts.length) throw new Error('Invalid STRK20 action list');
    return felts[at++]!;
  };
  const count = Number(BigInt(next()));
  if (!Number.isSafeInteger(count) || count < 0 || count > 64) throw new Error('Invalid STRK20 action list');
  const actions: Strk20Action[] = [];
  for (let index = 0; index < count; index++) {
    const variant = Number(BigInt(next()));
    const name = STRK20_ACTIONS[variant];
    if (name === undefined) throw new Error('Invalid STRK20 action list');
    const fixed = fixedWidths[name];
    if (fixed !== null) {
      actions.push({ name, fields: Array.from({ length: fixed }, next) });
      continue;
    }
    const head = next();
    const length = Number(BigInt(next()));
    if (!Number.isSafeInteger(length) || length < 0 || length > 256) throw new Error('Invalid STRK20 action list');
    actions.push({ name, fields: [head, ...Array.from({ length }, next)] });
  }
  const tail = felts.slice(at);
  if (tail.length === 0 || BigInt(tail[0]!) > 1n) throw new Error('Invalid STRK20 action list');
  const screening = BigInt(tail[0]!) === 0n ? tail.slice(1) : null;
  if (screening !== null && screening.length !== 3) throw new Error('Invalid STRK20 action list');
  if (screening === null && tail.length !== 1) throw new Error('Invalid STRK20 action list');
  return { actions, screening };
}

export type Strk20ShieldPolicy = {
  account: string;
  token: string;
  viewingKey: string;
  maxUnits: bigint;
  noteIndexFrom: number;
  noteIndexLookahead?: number;
};

export type Strk20ShieldDecision = { amountUnits: bigint; noteId: string; noteIndex: number };

const forbidden = new Set<Strk20ActionName>(['TransferTo', 'EmitWithdrawal', 'EmitNoteUsed', 'Invoke', 'InvokeWithComputation',
  'EmitOpenNoteCreated', 'EmitViewingKeySet', 'Append']);

export function assertStrk20Shield(calldata: string[], policy: Strk20ShieldPolicy): Strk20ShieldDecision {
  const account = strk20Felt(policy.account, addressLimit);
  const token = strk20Felt(policy.token, addressLimit);
  if (typeof policy.maxUnits !== 'bigint' || policy.maxUnits <= 0n || policy.maxUnits >= u128) {
    throw new Error('Invalid STRK20 shield policy');
  }
  const lookahead = policy.noteIndexLookahead ?? 0;
  if (!Number.isSafeInteger(lookahead) || lookahead < 0 || lookahead > 16) throw new Error('Invalid STRK20 shield policy');

  const { actions } = decodeStrk20Apply(calldata);
  if (actions.length !== 4) throw new Error('STRK20 shield rejected');
  for (const action of actions) if (forbidden.has(action.name)) throw new Error('STRK20 shield rejected');

  const only = (name: Strk20ActionName) => {
    const matched = actions.filter((action) => action.name === name);
    if (matched.length !== 1) throw new Error('STRK20 shield rejected');
    return matched[0]!.fields;
  };
  const transfer = only('TransferFrom');
  const deposit = only('EmitDeposit');
  const write = only('WriteOnce');
  const note = only('EmitEncNoteCreated');

  if (transfer[0] !== account || transfer[1] !== token) throw new Error('STRK20 shield rejected');
  const amountUnits = BigInt(transfer[2]!);
  if (amountUnits <= 0n || amountUnits > policy.maxUnits || amountUnits >= u128) throw new Error('STRK20 shield rejected');
  if (deposit[0] !== account || deposit[1] !== token || BigInt(deposit[2]!) !== amountUnits) throw new Error('STRK20 shield rejected');
  if (write.length !== 2) throw new Error('STRK20 shield rejected');

  const channelKey = strk20SelfChannelKey(account, policy.viewingKey);
  let matchedIndex = -1;
  for (let index = policy.noteIndexFrom; index <= policy.noteIndexFrom + lookahead; index++) {
    if (strk20NoteId(channelKey, token, index) === note[0]) { matchedIndex = index; break; }
  }
  if (matchedIndex < 0) throw new Error('STRK20 shield rejected');
  if (strk20NoteStorageAddress(note[0]!) !== write[0]) throw new Error('STRK20 shield rejected');
  if (write[1] !== note[1]) throw new Error('STRK20 shield rejected');

  return { amountUnits, noteId: note[0]!, noteIndex: matchedIndex };
}

export type Strk20PayoutPolicy = {
  account: string;
  token: string;
  amountUnits: bigint;
};

const payoutForbidden = new Set<Strk20ActionName>(['TransferFrom', 'EmitDeposit', 'EmitViewingKeySet',
  'EmitOpenNoteCreated', 'Invoke', 'InvokeWithComputation']);

function payoutPolicy(policy: Strk20PayoutPolicy) {
  if (typeof policy.amountUnits !== 'bigint' || policy.amountUnits <= 0n || policy.amountUnits >= u128) {
    throw new Error('Invalid STRK20 payout policy');
  }
  return { account: strk20Felt(policy.account, addressLimit), token: strk20Felt(policy.token, addressLimit) };
}

export function assertStrk20Withdraw(calldata: string[], policy: Strk20PayoutPolicy): { amountUnits: bigint } {
  const { account, token } = payoutPolicy(policy);
  const { actions } = decodeStrk20Apply(calldata);
  for (const action of actions) if (payoutForbidden.has(action.name)) throw new Error('STRK20 withdrawal rejected');
  const only = (name: Strk20ActionName) => {
    const matched = actions.filter((action) => action.name === name);
    if (matched.length !== 1) throw new Error('STRK20 withdrawal rejected');
    return matched[0]!.fields;
  };
  const paid = only('TransferTo');
  const emitted = only('EmitWithdrawal');
  if (paid[0] !== account || paid[1] !== token) throw new Error('STRK20 withdrawal rejected');
  const amountUnits = BigInt(paid[2]!);
  if (amountUnits !== policy.amountUnits) throw new Error('STRK20 withdrawal rejected');
  if (emitted[3] !== account || emitted[4] !== token || BigInt(emitted[5]!) !== amountUnits) {
    throw new Error('STRK20 withdrawal rejected');
  }
  return { amountUnits };
}

export function assertStrk20Transfer(calldata: string[]): void {
  const { actions } = decodeStrk20Apply(calldata);
  for (const action of actions) {
    if (payoutForbidden.has(action.name) || action.name === 'TransferTo' || action.name === 'EmitWithdrawal') {
      throw new Error('STRK20 transfer rejected');
    }
  }
}

export async function strk20NextNoteIndex(
  readNoteToken: (noteId: string) => Promise<bigint>,
  channelKey: string,
  token: string,
  limit = 4096,
): Promise<number> {
  if (!Number.isSafeInteger(limit) || limit < 2) throw new Error('Invalid STRK20 note index');
  const present = async (index: number) => (await readNoteToken(strk20NoteId(channelKey, token, index))) !== 0n;
  if (!(await present(0))) return 0;
  let low = 0;
  let high = 1;
  while (high < limit && (await present(high))) {
    low = high;
    high *= 2;
  }
  if (high >= limit) throw new Error('STRK20 note index unavailable');
  while (high - low > 1) {
    const mid = low + ((high - low) >> 1);
    if (await present(mid)) low = mid;
    else high = mid;
  }
  return high;
}
