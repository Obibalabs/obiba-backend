import { hash } from 'starknet';
import { STARKNET_SEPOLIA_CHAIN_ID, normalizeHex } from '../src/assets';
import { strk20Pool } from '../src/strk20-pool';
import { STRK20_SEPOLIA_POOL_CLASS } from '../src/strk20-sepolia';
import { Strk20SubmissionRecovery, type Strk20ReplacementQuery } from '../src/strk20-submission-recovery';
import type { StarknetTxReceipt } from '../src/types';

const configured = strk20Pool('0x15f6ee7675ebdcc3fec295d44497733dadd3b98f93b17a056d2d363c286f4dd', STRK20_SEPOLIA_POOL_CLASS);
const account = '0x123';
const original = '0x9001';
const replacement = '0x9002';
const nonce = '0x7';
const proofBlock = { number: 100, hash: '0xaaa' };
const headNumber = 110;
const replacementBlock = 105;
const nullifierExists = hash.getSelectorFromName('nullifier_exists');

type Chain = {
  chainId: string;
  blocks: Map<number, string | null>;
  head: { number: number; hash: string };
  nonces: Map<string, string>;
  invokes: Map<string, string[]>;
  receipts: Map<string, StarknetTxReceipt | null>;
  poolClass: string | null;
  spent: Set<string>;
};

const blockHashFor = (number: number) => number === proofBlock.number ? proofBlock.hash : `0xb${number.toString(16)}`;

function chain(): Chain {
  const blocks = new Map<number, string | null>();
  const nonces = new Map<string, string>();
  for (let number = proofBlock.number; number <= headNumber; number += 1) {
    const blockHash = blockHashFor(number);
    blocks.set(number, blockHash);
    nonces.set(blockHash, number < replacementBlock ? nonce : '0x8');
  }
  return {
    chainId: STARKNET_SEPOLIA_CHAIN_ID,
    blocks,
    head: { number: headNumber, hash: blockHashFor(headNumber) },
    nonces,
    invokes: new Map([[`${blockHashFor(replacementBlock)}:${normalizeHex(account)}:${normalizeHex(nonce)}`, [replacement]]]),
    receipts: new Map<string, StarknetTxReceipt | null>([[normalizeHex(replacement), {
      transactionHash: replacement, blockNumber: replacementBlock, blockHash: blockHashFor(replacementBlock),
      finalityStatus: 'ACCEPTED_ON_L1', executionStatus: 'SUCCEEDED', events: [],
    }]]),
    poolClass: STRK20_SEPOLIA_POOL_CLASS,
    spent: new Set<string>(),
  };
}

function rpc(state: Chain) {
  const numberOf = (block: 'latest' | { block_hash: string }) => typeof block === 'object'
    ? [...state.blocks.entries()].find(([, value]) => value && normalizeHex(value) === normalizeHex(block.block_hash))?.[0]
    : state.head.number;
  return {
    getChainId: async () => state.chainId,
    getL1AcceptedBlock: async () => state.head,
    getBlockHashAt: async (block: number) => state.blocks.get(block) ?? null,
    getNonceAt: async (_address: string, block: 'latest' | { block_hash: string }) => {
      const value = typeof block === 'object' ? state.nonces.get(
        [...state.blocks.values()].find((entry) => entry && normalizeHex(entry) === normalizeHex(block.block_hash)) ?? '',
      ) : state.nonces.get(state.head.hash);
      return value ?? '0x0';
    },
    getL1InvokesAtNonce: async (block: { number: number; hash: string }, sender: string, at: string) =>
      state.invokes.get(`${normalizeHex(block.hash)}:${normalizeHex(sender)}:${normalizeHex(at)}`) ?? [],
    getTransactionReceipt: async (txHash: string) => state.receipts.get(normalizeHex(txHash)) ?? null,
    getClassHashAt: async (_address: string, _block: unknown) => state.poolClass,
    callContractAt: async (contractAddress: string, entrypoint: string, calldata: string[], block: 'latest' | { block_hash: string }) => {
      expect(normalizeHex(contractAddress)).toBe(configured.address);
      expect(entrypoint).toBe(nullifierExists);
      expect(numberOf(block)).toBe(state.head.number);
      return [state.spent.has(normalizeHex(calldata[0]!)) ? '0x1' : '0x0'];
    },
  };
}

const query = (overrides: Partial<Strk20ReplacementQuery> = {}): Strk20ReplacementQuery => ({
  transactionHash: original, account, nonce, proofBlock, reservedNullifiers: ['0x55'], ...overrides,
});

test('accepts a replacement that consumed the same account nonce on an L1-finalized block', async () => {
  const state = chain();
  const found = await new Strk20SubmissionRecovery(rpc(state), rpc(chain()), configured).replacement(query());
  expect(found).toEqual({ transactionHash: normalizeHex(replacement), block: { number: replacementBlock, hash: blockHashFor(replacementBlock) } });
});

test('refuses to construct without two independent providers', () => {
  const shared = rpc(chain());
  expect(() => new Strk20SubmissionRecovery(shared, shared, configured)).toThrow('independent RPC providers');
});

test('refuses to decide when the two providers disagree on chain history', async () => {
  const unresolvable: Array<[string, (state: Chain) => void]> = [
    ['STRK20 recovery block unavailable', (state) => state.blocks.set(replacementBlock, '0xdead')],
    ['STRK20 recovery nonce unavailable', (state) => state.nonces.set(blockHashFor(replacementBlock), '0x7')],
  ];
  for (const [message, mutate] of unresolvable) {
    const right = chain();
    mutate(right);
    await expect(new Strk20SubmissionRecovery(rpc(chain()), rpc(right), configured).replacement(query())).rejects.toThrow(message);
  }
});

test('rejects evidence when the two providers disagree on the replacement itself', async () => {
  const disagreeing: Array<(state: Chain) => void> = [
    (state) => state.invokes.set(
      `${blockHashFor(replacementBlock)}:${normalizeHex(account)}:${normalizeHex(nonce)}`, ['0x9003']),
    (state) => state.receipts.set(normalizeHex(replacement), null),
    (state) => { state.poolClass = '0x1'; },
    (state) => { state.chainId = '0x534e5f4d41494e'; },
  ];
  for (const mutate of disagreeing) {
    const right = chain();
    mutate(right);
    expect(await new Strk20SubmissionRecovery(rpc(chain()), rpc(right), configured).replacement(query())).toBeNull();
  }
});

test('rejects a reorged proof anchor and an end block that moves during the search', async () => {
  const movedAnchor = () => {
    const state = chain();
    state.blocks.set(proofBlock.number, '0xfeed');
    state.nonces.set('0xfeed', nonce);
    return state;
  };
  expect(await new Strk20SubmissionRecovery(rpc(movedAnchor()), rpc(movedAnchor()), configured).replacement(query())).toBeNull();

  const reorging = chain();
  const reorgingRight = chain();
  let reads = 0;
  const unstable = (state: Chain) => ({
    ...rpc(state),
    getBlockHashAt: async (block: number) => {
      reads += 1;
      if (block === headNumber && reads > 2) return '0xc0ffee';
      return state.blocks.get(block) ?? null;
    },
  });
  expect(await new Strk20SubmissionRecovery(unstable(reorging), unstable(reorgingRight), configured).replacement(query())).toBeNull();
});

test('rejects evidence when a reserved input is already spent', async () => {
  const spent = () => {
    const state = chain();
    state.spent.add(normalizeHex('0x55'));
    return state;
  };
  expect(await new Strk20SubmissionRecovery(rpc(spent()), rpc(spent()), configured).replacement(query())).toBeNull();
});

test('rejects a receipt that is not L1-final on the located block', async () => {
  for (const patch of [
    { finalityStatus: 'ACCEPTED_ON_L2' as const },
    { blockNumber: replacementBlock + 1 },
    { blockHash: '0xbad' },
  ]) {
    const build = () => {
      const state = chain();
      state.receipts.set(normalizeHex(replacement), {
        ...state.receipts.get(normalizeHex(replacement))!, ...patch,
      });
      return state;
    };
    expect(await new Strk20SubmissionRecovery(rpc(build()), rpc(build()), configured).replacement(query())).toBeNull();
  }
});

test('rejects malformed queries and a replacement equal to the original submission', async () => {
  const state = () => chain();
  for (const overrides of [
    { transactionHash: '0x0' },
    { account: '0x0' },
    { proofBlock: { number: -1, hash: proofBlock.hash } },
    { proofBlock: { number: 1.5, hash: proofBlock.hash } },
    { reservedNullifiers: ['0x0'] },
    { reservedNullifiers: Array(65).fill('0x55') },
  ]) {
    expect(await new Strk20SubmissionRecovery(rpc(state()), rpc(state()), configured).replacement(query(overrides))).toBeNull();
  }
  const same = () => {
    const current = chain();
    current.invokes.set(`${blockHashFor(replacementBlock)}:${normalizeHex(account)}:${normalizeHex(nonce)}`, [original]);
    return current;
  };
  expect(await new Strk20SubmissionRecovery(rpc(same()), rpc(same()), configured).replacement(query())).toBeNull();
});

test('rejects when the account nonce never advanced past the submission', async () => {
  const stalled = () => {
    const current = chain();
    for (const blockHash of current.blocks.values()) if (blockHash) current.nonces.set(blockHash, nonce);
    return current;
  };
  expect(await new Strk20SubmissionRecovery(rpc(stalled()), rpc(stalled()), configured).replacement(query())).toBeNull();
});

test('rejects when more than one invoke claims the same nonce in the located block', async () => {
  const ambiguous = () => {
    const current = chain();
    current.invokes.set(`${blockHashFor(replacementBlock)}:${normalizeHex(account)}:${normalizeHex(nonce)}`, [replacement, '0x9003']);
    return current;
  };
  expect(await new Strk20SubmissionRecovery(rpc(ambiguous()), rpc(ambiguous()), configured).replacement(query())).toBeNull();
});
