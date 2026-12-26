import {
  assertStrk20Registration, assertStrk20Shield, assertStrk20Transfer, assertStrk20Withdraw, decodeStrk20Apply, strk20ChannelKey,
  strk20NoteId, strk20NoteStorageAddress, strk20NextNoteIndex, strk20Nullifier, strk20PublicKey,
  strk20SelfChannelKey, strk20SubchannelMarker,
} from '../src/strk20-shield-policy';

const account = '0x76ea222d7e68da929bf5829bed95cb76acdbd2993a4675ff3c3af29e277fd94';
const token = '0x512feac6339ff7889822cb5aa2a86c848e9d392bb0e3e237c008674feed8343';
const viewingKey = '0x1234567890abcdef1234567890abcdef1234567890abcdef12345678';
const other = '0x2a175d837544a965777ada06d6d1258c6f9e74c9d43129b51600be540808a0d';

const sdkVectors = {
  publicKey: '0xcf4d41f1b04121ec305734bff5052665864e85201e1973f4d295849bfac84f',
  channelKey: '0x3360f69e00f9f090bb639c6c443d5b89200063e22242eb557cdbf717ac6f587',
  subchannelMarker: '0x2fbe3b4557430a49c75eb4559f007a63b9c6d0b9cb16a784d638fc2932d7b22',
  noteId0: '0x16c3c2de210280f2c6ca0521203e6434b70f2aa21db3dbad48521a62bac9903',
  noteId1: '0x4fab734e87f72adf6689bf91a90b447a10d8ba01ec6480e748bcd87091d687b',
  noteId7: '0x363f58560f4287b9c2c49bc725f674e4fdb3e309f0adc5fb7903471f7ef8364',
  nullifier0: '0x7b3a18e66441bae642ba76a4a390a683ade9e4572ea1ae79d27facb42029628',
};

const shieldTx = [
  '0x4',
  '0x2', account, token, '0x186a0',
  '0x6', account, token, '0x186a0',
  '0x0', '0xb049a87b3086ee6457c3aad05b0895dcda837857b92c883cc7c58c93f3685d', '0x1',
  '0x863a1251f0afb05d28d676d037e2032a91058a75cb316f42cbca4fc502644d',
  '0x8', '0x5d04a2a02c6568d2134ef7689a9c3b8f391466e839bdf112f26364ff7e53e17',
  '0x863a1251f0afb05d28d676d037e2032a91058a75cb316f42cbca4fc502644d',
  '0x0', '0x6b2b2115', '0x4ab5e2045321afbf1c26b73a0d5055e28a4ced1359b85af69b9046393ca4b87',
  '0x415f97147b1e039fe8aa216df8741c23803098fe2a2a553fe2c916cc8171e2e',
];

function shieldCalldata(input: {
  amount?: bigint; from?: string; depositFrom?: string; depositToken?: string; depositAmount?: bigint;
  transferToken?: string; noteId?: string; storageAddress?: string; packed?: string; writePacked?: string;
  extra?: string[]; count?: string;
} = {}) {
  const amount = input.amount ?? 100000n;
  const noteId = input.noteId ?? strk20NoteId(strk20SelfChannelKey(account, viewingKey), token, 0);
  const packed = input.packed ?? '0x863a1251f0afb05d28d676d037e2032a91058a75cb316f42cbca4fc502644d';
  return [
    input.count ?? '0x4',
    '0x2', input.from ?? account, input.transferToken ?? token, '0x' + amount.toString(16),
    '0x6', input.depositFrom ?? account, input.depositToken ?? token, '0x' + (input.depositAmount ?? amount).toString(16),
    '0x0', input.storageAddress ?? strk20NoteStorageAddress(noteId), '0x1', input.writePacked ?? packed,
    '0x8', noteId, packed,
    ...(input.extra ?? []),
    '0x1',
  ];
}

const policy = { account, token, viewingKey, maxUnits: 1000000n, noteIndexFrom: 0 };

describe('STRK20 hash derivations match the pool SDK', () => {
  it('reproduces the SDK vectors', () => {
    const publicKey = strk20PublicKey(viewingKey);
    expect(publicKey).toBe(sdkVectors.publicKey);
    expect(strk20ChannelKey(account, viewingKey, account, publicKey)).toBe(sdkVectors.channelKey);
    expect(strk20SelfChannelKey(account, viewingKey)).toBe(sdkVectors.channelKey);
    expect(strk20SubchannelMarker(sdkVectors.channelKey, account, publicKey, token)).toBe(sdkVectors.subchannelMarker);
    expect(strk20NoteId(sdkVectors.channelKey, token, 0)).toBe(sdkVectors.noteId0);
    expect(strk20NoteId(sdkVectors.channelKey, token, 1)).toBe(sdkVectors.noteId1);
    expect(strk20NoteId(sdkVectors.channelKey, token, 7)).toBe(sdkVectors.noteId7);
    expect(strk20Nullifier(sdkVectors.channelKey, token, 0, viewingKey)).toBe(sdkVectors.nullifier0);
  });

  it('derives the note storage slot seen on chain', () => {
    expect(strk20NoteStorageAddress('0x5d04a2a02c6568d2134ef7689a9c3b8f391466e839bdf112f26364ff7e53e17'))
      .toBe('0xb049a87b3086ee6457c3aad05b0895dcda837857b92c883cc7c58c93f3685d');
    expect(strk20NoteStorageAddress('0x381860fef266b68cbaff6f2ce0092086ba495907ff0340ec95a823005270695'))
      .toBe('0x5b7b1e10a49bcafe15a270d8987f90936fd65321f6d8266a955dbc0cc7d9894');
  });

  it('binds a note to its recipient', () => {
    const mine = strk20SelfChannelKey(account, viewingKey);
    const theirs = strk20ChannelKey(account, viewingKey, other, strk20PublicKey(viewingKey));
    expect(strk20NoteId(theirs, token, 0)).not.toBe(strk20NoteId(mine, token, 0));
  });
});

describe('decodeStrk20Apply', () => {
  it('decodes a real shield transaction', () => {
    const { actions, screening } = decodeStrk20Apply(shieldTx);
    expect(actions.map((a) => a.name)).toEqual(['TransferFrom', 'EmitDeposit', 'WriteOnce', 'EmitEncNoteCreated']);
    expect(actions[0]!.fields).toEqual([account, token, '0x186a0']);
    expect(screening).toHaveLength(3);
  });

  it('refuses trailing calldata', () => {
    expect(() => decodeStrk20Apply([...shieldTx, '0x1'])).toThrow();
  });

  it('refuses an unknown action variant', () => {
    expect(() => decodeStrk20Apply(['0x1', '0xc', '0x1'])).toThrow();
  });

  it('refuses a truncated action list', () => {
    expect(() => decodeStrk20Apply(['0x2', '0x2', account, token, '0x1', '0x1'])).toThrow();
  });
});

describe('assertStrk20Shield', () => {
  it('accepts the owner shielding into their own next note', () => {
    const decision = assertStrk20Shield(shieldCalldata(), policy);
    expect(decision.amountUnits).toBe(100000n);
    expect(decision.noteIndex).toBe(0);
  });

  it('accepts a later note index inside the lookahead', () => {
    const noteId = strk20NoteId(strk20SelfChannelKey(account, viewingKey), token, 3);
    const decision = assertStrk20Shield(shieldCalldata({ noteId }), { ...policy, noteIndexLookahead: 4 });
    expect(decision.noteIndex).toBe(3);
  });

  it('refuses a note created for another recipient', () => {
    const theirs = strk20ChannelKey(account, viewingKey, other, strk20PublicKey(viewingKey));
    expect(() => assertStrk20Shield(shieldCalldata({ noteId: strk20NoteId(theirs, token, 0) }), policy))
      .toThrow('STRK20 shield rejected');
  });

  it('refuses a note index outside the lookahead', () => {
    const noteId = strk20NoteId(strk20SelfChannelKey(account, viewingKey), token, 9);
    expect(() => assertStrk20Shield(shieldCalldata({ noteId }), { ...policy, noteIndexLookahead: 4 }))
      .toThrow('STRK20 shield rejected');
  });

  it('refuses a withdrawal', () => {
    const calldata = shieldCalldata({ count: '0x5', extra: ['0x5', '0x1', '0x1', '0x1', account, token, '0x1'] });
    expect(() => assertStrk20Shield(calldata, policy)).toThrow('STRK20 shield rejected');
  });

  it('refuses a transfer to a third party', () => {
    const calldata = shieldCalldata({ count: '0x5', extra: ['0x3', other, token, '0x186a0'] });
    expect(() => assertStrk20Shield(calldata, policy)).toThrow('STRK20 shield rejected');
  });

  it('refuses spending an existing note', () => {
    const calldata = shieldCalldata({ count: '0x5', extra: ['0x9', '0x1'] });
    expect(() => assertStrk20Shield(calldata, policy)).toThrow('STRK20 shield rejected');
  });

  it('refuses an arbitrary invoke', () => {
    const calldata = shieldCalldata({ count: '0x5', extra: ['0xa', other, '0x1', '0x1'] });
    expect(() => assertStrk20Shield(calldata, policy)).toThrow('STRK20 shield rejected');
  });

  it('refuses an amount above the cap', () => {
    expect(() => assertStrk20Shield(shieldCalldata({ amount: 2000000n }), policy)).toThrow('STRK20 shield rejected');
  });

  it('refuses a different token', () => {
    const strk = '0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';
    expect(() => assertStrk20Shield(shieldCalldata({ transferToken: strk, depositToken: strk }), policy))
      .toThrow('STRK20 shield rejected');
  });

  it('refuses a transfer taken from another account', () => {
    expect(() => assertStrk20Shield(shieldCalldata({ from: other }), policy)).toThrow('STRK20 shield rejected');
  });

  it('refuses a deposit event that does not match the transfer', () => {
    expect(() => assertStrk20Shield(shieldCalldata({ depositAmount: 1n }), policy)).toThrow('STRK20 shield rejected');
  });

  it('refuses a write to a slot other than the note', () => {
    expect(() => assertStrk20Shield(shieldCalldata({ storageAddress: '0x1' }), policy)).toThrow('STRK20 shield rejected');
  });

  it('refuses a write whose value is not the emitted note', () => {
    expect(() => assertStrk20Shield(shieldCalldata({ writePacked: '0x2' }), policy)).toThrow('STRK20 shield rejected');
  });
});

describe('strk20NextNoteIndex', () => {
  const channelKey = '0x3360f69e00f9f090bb639c6c443d5b89200063e22242eb557cdbf717ac6f587';

  const reader = (count: number) => {
    const present = new Set(Array.from({ length: count }, (_, index) => strk20NoteId(channelKey, token, index)));
    let calls = 0;
    const read = async (noteId: string) => {
      calls++;
      return present.has(noteId) ? BigInt(token) : 0n;
    };
    return { read, reads: () => calls };
  };

  it('returns zero for a channel with no notes', async () => {
    expect(await strk20NextNoteIndex(reader(0).read, channelKey, token)).toBe(0);
  });

  it('finds the next index for each note count', async () => {
    for (const count of [1, 2, 3, 7, 8, 9, 64, 100]) {
      expect(await strk20NextNoteIndex(reader(count).read, channelKey, token)).toBe(count);
    }
  });

  it('stays logarithmic in the note count', async () => {
    const probe = reader(1000);
    expect(await strk20NextNoteIndex(probe.read, channelKey, token)).toBe(1000);
    expect(probe.reads()).toBeLessThan(32);
  });

  it('refuses a channel beyond the probe limit', async () => {
    await expect(strk20NextNoteIndex(reader(5000).read, channelKey, token, 4096)).rejects.toThrow();
  });
});

const changeNote = strk20NoteId(strk20SelfChannelKey(account, viewingKey), token, 3);
const changePacked = '0x863a1251f0afb05d28d676d037e2032a91058a75cb316f42cbca4fc502644d';

function withdrawCalldata(input: {
  payTo?: string; payToken?: string; payAmount?: bigint; emitTo?: string; emitToken?: string; emitAmount?: bigint;
  amount?: bigint; extra?: string[]; count?: string;
} = {}) {
  const amount = input.amount ?? 100000n;
  const hex = (value: bigint) => '0x' + value.toString(16);
  return [
    input.count ?? '0x5',
    '0x3', input.payTo ?? account, input.payToken ?? token, hex(input.payAmount ?? amount),
    '0x5', '0x11', '0x12', '0x13', input.emitTo ?? account, input.emitToken ?? token, hex(input.emitAmount ?? amount),
    '0x9', strk20Nullifier(strk20SelfChannelKey(account, viewingKey), token, 0, viewingKey),
    '0x0', strk20NoteStorageAddress(changeNote), '0x1', changePacked,
    '0x8', changeNote, changePacked,
    ...(input.extra ?? []),
    '0x1',
  ];
}

describe('a withdrawal may only pay the account that authorized it', () => {
  it('accepts the payout the owner asked for', () => {
    expect(assertStrk20Withdraw(withdrawCalldata(), { account, token, amountUnits: 100000n })).toEqual({ amountUnits: 100000n });
  });

  it('refuses a payout to any other address', () => {
    expect(() => assertStrk20Withdraw(withdrawCalldata({ payTo: other }), { account, token, amountUnits: 100000n }))
      .toThrow('STRK20 withdrawal rejected');
    expect(() => assertStrk20Withdraw(withdrawCalldata({ emitTo: other }), { account, token, amountUnits: 100000n }))
      .toThrow('STRK20 withdrawal rejected');
  });

  it('refuses another amount or another token than the one authorized', () => {
    for (const changed of [{ payAmount: 100001n }, { emitAmount: 100001n }, { payToken: other }, { emitToken: other }]) {
      expect(() => assertStrk20Withdraw(withdrawCalldata(changed), { account, token, amountUnits: 100000n }))
        .toThrow('STRK20 withdrawal rejected');
    }
  });

  it('refuses a second payout or a deposit smuggled into the same actions', () => {
    const second = withdrawCalldata({ count: '0x6', extra: ['0x3', other, token, '0x1'] });
    expect(() => assertStrk20Withdraw(second, { account, token, amountUnits: 100000n })).toThrow('STRK20 withdrawal rejected');
    const deposit = withdrawCalldata({ count: '0x6', extra: ['0x6', account, token, '0x1'] });
    expect(() => assertStrk20Withdraw(deposit, { account, token, amountUnits: 100000n })).toThrow('STRK20 withdrawal rejected');
    const invoke = withdrawCalldata({ count: '0x6', extra: ['0xa', '0x1', '0x1', other] });
    expect(() => assertStrk20Withdraw(invoke, { account, token, amountUnits: 100000n })).toThrow('STRK20 withdrawal rejected');
  });

  it('refuses a withdrawal with no payout at all', () => {
    const none = [
      '0x2',
      '0x9', strk20Nullifier(strk20SelfChannelKey(account, viewingKey), token, 0, viewingKey),
      '0x8', changeNote, changePacked,
      '0x1',
    ];
    expect(() => assertStrk20Withdraw(none, { account, token, amountUnits: 100000n })).toThrow('STRK20 withdrawal rejected');
  });

  it('rejects a policy that is not an amount', () => {
    expect(() => assertStrk20Withdraw(withdrawCalldata(), { account, token, amountUnits: 0n })).toThrow('Invalid STRK20 payout policy');
  });
});

describe('a private transfer may not pay out public money', () => {
  it('accepts actions that only move notes', () => {
    const notesOnly = [
      '0x2',
      '0x9', strk20Nullifier(strk20SelfChannelKey(account, viewingKey), token, 0, viewingKey),
      '0x8', changeNote, changePacked,
      '0x1',
    ];
    expect(() => assertStrk20Transfer(notesOnly)).not.toThrow();
  });

  it('refuses a transfer that also withdraws or deposits', () => {
    expect(() => assertStrk20Transfer(withdrawCalldata())).toThrow('STRK20 transfer rejected');
    expect(() => assertStrk20Transfer(shieldCalldata())).toThrow('STRK20 transfer rejected');
  });
});

describe('registration only opens an account', () => {
  const owner = '0x2a69e83024ed3fa051f15bfc34304287e54f38185879d7395c4cee0929a9214';
  const registration = ['0x8', '0x0', '0x1e536ce7ef4ac367c4505a8bed8d4fadfc771009818a641bfaaa18167daf239', '0x1', '0x3599826b68f16db6ce7f5474869a0725939dd7728b4b1438d6808f857fdf6c0', '0x0', '0x156e68a357cc45be926e36e3ae0b1327abefc46451e6696484652b0ab5a557e', '0x3', '0x70d3b41ffbc547883de498fbc36778926d97a0042cdb976b3a94e78cbbab66a', '0x692ac135f5de7b8605db5b3f858dfcc143e4a6b8a1e0cae7f70b8f2f4f4851', '0x36747d42c20dcfacc8482bb4c0224db6b0fd8c618888c504a4ff6d2d5d6dec8', '0x4', '0x2a69e83024ed3fa051f15bfc34304287e54f38185879d7395c4cee0929a9214', '0x3599826b68f16db6ce7f5474869a0725939dd7728b4b1438d6808f857fdf6c0', '0x70d3b41ffbc547883de498fbc36778926d97a0042cdb976b3a94e78cbbab66a', '0x692ac135f5de7b8605db5b3f858dfcc143e4a6b8a1e0cae7f70b8f2f4f4851', '0x36747d42c20dcfacc8482bb4c0224db6b0fd8c618888c504a4ff6d2d5d6dec8', '0x1', '0x2a69e83024ed3fa051f15bfc34304287e54f38185879d7395c4cee0929a9214', '0x24767998303acbe8ede3b5e260ef1f24354e72bfb0e8d36a59aea4e7d987e90', '0x27476e90e0a08850d4cbf2b425686f892374694565372f2bfc5bef4cd299ba3', '0x334e530f4538c0f0a8e9abf68addf267226c27dce229a75560e6d174495d3e7', '0x0', '0xa3d23d14a87fec7d825fed3d2c1a9641955e3586c9c0049561a6b4f4f94dce', '0x1', '0x1', '0x0', '0x62ef152446b1a4d05fef669d60029c4423a0569ccedb582e34e439d053d3534', '0x2', '0x17964b0264369fb471b16adadc1c2cabef86b3273702378c768a61208ae56a', '0x7c13818bf9e0a900cd8ea79a4184d515be795073dae7b755873a04f92c356ac', '0x0', '0x640c2878da061b64cb121cd6a858f68bbf63fc8c7196acbbb1fc9f6d40c2607', '0x2', '0x74b46c10c1f04191a0160d7d53504b6b2041785c0a23c428745a5b9b1501293', '0xa020f7750d2c291a5b5a122c701e3eef431530bceb6ee3c5764c3b3cb91d61', '0x0', '0x62e145ef338dca3379378bfbb645049091962d19d0caff0c9b9c782ef186856', '0x1', '0x1', '0x1'];
  const auditorPublicKey = registration[7]!;
  const check = (calldata: string[]) => () => assertStrk20Registration(calldata, { account: owner, token, viewingKey, auditorPublicKey });

  it('refuses a registration made with a key the owner does not hold', () => {
    expect(decodeStrk20Apply(registration).actions).toHaveLength(8);
    expect(check(registration)).toThrow('STRK20 registration rejected');
  });

  it('refuses money moving in place of, or beside, a registration', () => {
    expect(check(shieldTx)).toThrow('STRK20 registration rejected');
    const [, ...rest] = registration;
    const tail = rest.pop()!;
    expect(check(['0x9', ...rest, '0x3', other, token, '0x1', tail])).toThrow('STRK20 registration rejected');
  });
});
