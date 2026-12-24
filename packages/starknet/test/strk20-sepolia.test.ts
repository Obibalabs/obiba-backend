import { hash } from 'starknet';
import { CIRCLE_SEPOLIA_USDC, STARKNET_SEPOLIA_CHAIN_ID } from '../src/assets';
import type { StarknetAccountService } from '../src/accounts';
import { StarknetReconciler } from '../src/reconciler';
import { verifyReceiptConfirmed } from '../src/rpc';
import type { StarknetStore } from '../src/store';
import { strk20Pool } from '../src/strk20-pool';
import { Strk20SepoliaPool, strk20NoteReceiptAccepted } from '../src/strk20-sepolia';
import { EVENT_KEYS } from '../src/selectors';
import type { StarknetChainClient, StarknetDeploymentConfig, StarknetTxReceipt } from '../src/types';

const tx = '0x123';
const source = '0x456';
const amount = 10_000_000_000n;
const usdc = CIRCLE_SEPOLIA_USDC.address;
const amountFelt = `0x${amount.toString(16)}`;
const blockHash = '0x1001';
const expectedClass = '0x6d163f2b27df0f53c5b0d019366261ba8034af1bef949dee920a60fe58bcf83';
const configured = strk20Pool('0x15f6ee7675ebdcc3fec295d44497733dadd3b98f93b17a056d2d363c286f4dd', expectedClass);
const events = [
  { fromAddress: usdc, keys: [EVENT_KEYS.Transfer, source, configured.address], data: [amountFelt, '0x0'] },
  { fromAddress: configured.address, keys: [hash.getSelectorFromName('Deposit'), source, usdc], data: [amountFelt] },
  { fromAddress: configured.address, keys: [hash.getSelectorFromName('EncNoteCreated'), '0x789'], data: ['0xabc'] },
];

function provider(receiptOverrides: Partial<StarknetTxReceipt>) {
  return {
    getChainId: jest.fn(async () => STARKNET_SEPOLIA_CHAIN_ID),
    getBlockNumber: jest.fn(async () => 150),
    getBlockHashAt: jest.fn(async () => blockHash),
    getBlockTime: jest.fn(async (block: number) => 1_000_000 + block * 2),
    getClassHashAt: jest.fn(async () => expectedClass),
    callContractAt: jest.fn(async () => ['0x0']),
    getTransactionReceipt: jest.fn(async (): Promise<StarknetTxReceipt | null> => ({
      transactionHash: tx, blockNumber: 123, blockHash, finalityStatus: 'ACCEPTED_ON_L2', executionStatus: 'SUCCEEDED', events,
      ...receiptOverrides,
    })),
  };
}

function setup(receiptOverrides: Partial<StarknetTxReceipt> = {}, independentOverrides = receiptOverrides) {
  const chain = provider(receiptOverrides);
  const independent = provider(independentOverrides);
  return { chain, independent, pool: new Strk20SepoliaPool(chain, independent, configured) };
}

test('checks registration against the expected pool class at a fixed Sepolia block', async () => {
  const { chain, independent, pool } = setup();
  await expect(pool.getRegisteredViewingPublicKey(source)).resolves.toBeNull();
  expect(chain.getBlockHashAt).toHaveBeenCalledWith(150);
  expect(chain.getClassHashAt).toHaveBeenCalledWith(configured.address, { block_hash: blockHash });
  expect(chain.callContractAt).toHaveBeenCalledWith(configured.address, hash.getSelectorFromName('get_public_key'), [source], { block_hash: blockHash });
  chain.callContractAt.mockResolvedValueOnce(['0x001']);
  independent.callContractAt.mockResolvedValueOnce(['0x1']);
  await expect(pool.getRegisteredViewingPublicKey(source)).resolves.toBe('0x1');
  independent.callContractAt.mockResolvedValueOnce(['0x2']);
  await expect(pool.getRegisteredViewingPublicKey(source)).rejects.toThrow('STRK20 pool state unavailable');
});

test('checks pool pause and upgrade settings at the same block with both providers', async () => {
  const { chain, independent, pool } = setup();
  independent.getBlockNumber.mockResolvedValueOnce(149);
  await expect(pool.inspectDeployment()).resolves.toMatchObject({ blockNumber: 149, blockHash, paused: false, upgradeDelay: '0' });
  expect(chain.callContractAt).toHaveBeenCalledWith(configured.address, hash.getSelectorFromName('get_upgrade_delay'), [], { block_hash: blockHash });
  expect(independent.callContractAt).toHaveBeenCalledWith(configured.address, hash.getSelectorFromName('is_paused'), [], { block_hash: blockHash });
  independent.callContractAt.mockResolvedValueOnce(['0x1']);
  await expect(pool.inspectDeployment()).rejects.toThrow('STRK20 pool state unavailable');
});

test('verifies the public USDC ingress and observes encrypted output events at the receipt block', async () => {
  const { chain, pool } = setup();
  await expect(pool.verifyPublicUsdcShield(tx, source, amount)).resolves.toEqual({
    transactionHash: tx, blockNumber: 123, blockHash, finalityStatus: 'ACCEPTED_ON_L2', encryptedOutputs: 1,
  });
  expect(chain.getBlockHashAt).toHaveBeenCalledWith(123);
  expect(chain.getClassHashAt).toHaveBeenCalledWith(configured.address, { block_hash: blockHash });
});

test.each<Partial<StarknetTxReceipt>>([
  { finalityStatus: 'RECEIVED' }, { executionStatus: 'REVERTED' }, { transactionHash: '0x999' },
  { events: [events[0]!, events[2]!] }, { events: [events[1]!, events[2]!] },
  { events: [events[0]!, events[1]!] }, { events: [...events, events[1]!] },
  { events: [...events, { ...events[1]!, data: ['0x1'] }] },
  { events: [...events, { ...events[0]!, data: ['0x1', '0x0'] }] },
  { events: [...events, events[2]!] }, { blockHash: null },
  { events: [{ ...events[0]!, fromAddress: '0x999' }, { ...events[1]!, keys: [events[1]!.keys[0]!, source, '0x999'] }, events[2]!] },
  { events: [events[0]!, events[1]!, { ...events[2]!, data: ['0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff'] }] },
])('rejects an incomplete or ambiguous public shield receipt %#', async (overrides) => {
  await expect(setup(overrides).pool.verifyPublicUsdcShield(tx, source, amount)).resolves.toBeNull();
});

test('requires independent RPC agreement and revalidates the canonical block', async () => {
  const { chain, independent, pool } = setup({}, { finalityStatus: 'ACCEPTED_ON_L1' });
  await expect(pool.verifyPublicUsdcShield(tx, source, amount)).resolves.toMatchObject({ finalityStatus: 'ACCEPTED_ON_L2' });
  independent.getTransactionReceipt.mockResolvedValueOnce(null);
  await expect(pool.verifyPublicUsdcShield(tx, source, amount)).resolves.toBeNull();
  await expect(setup({}, { blockHash: '0x1002' }).pool.verifyPublicUsdcShield(tx, source, amount)).resolves.toBeNull();
  await expect(setup({}, { events: events.slice(0, 2) }).pool.verifyPublicUsdcShield(tx, source, amount)).resolves.toBeNull();
  independent.getBlockHashAt.mockResolvedValueOnce('0x1002');
  await expect(pool.verifyPublicUsdcShield(tx, source, amount)).rejects.toThrow('STRK20 block unavailable');
  expect(() => new Strk20SepoliaPool(chain, chain, configured)).toThrow('STRK20 requires independent RPC providers');
});

test('keeps untrusted provider diagnostics out of operation failure codes', () => {
  const receipt: StarknetTxReceipt = {
    transactionHash: tx, blockNumber: 123, blockHash, finalityStatus: 'ACCEPTED_ON_L2', executionStatus: 'REVERTED',
    revertReason: 'example provider diagnostic with call data', events: [],
  };
  expect(verifyReceiptConfirmed(receipt, null)).toEqual({ confirmed: false, reverted: true, reason: 'REVERTED' });
});

test('keeps a submitted operation pending when the RPC returns another transaction receipt', async () => {
  const expectedHash = '0x321';
  const store = {
    listSubmittedOperations: jest.fn(async () => [{ txHash: expectedHash }]),
    getAccountById: jest.fn(),
    updateOperation: jest.fn(),
  };
  const chain = provider({ transactionHash: tx });
  const reconciler = new StarknetReconciler(
    store as unknown as StarknetStore,
    chain as unknown as StarknetChainClient,
    {} as StarknetAccountService,
    {} as StarknetDeploymentConfig,
  );
  await expect(reconciler.reconcileSubmittedOperations()).resolves.toMatchObject({ confirmed: 0, pending: 1, anomalies: 1 });
  expect(chain.getTransactionReceipt).toHaveBeenCalledWith(expectedHash);
  expect(store.getAccountById).not.toHaveBeenCalled();
  expect(store.updateOperation).not.toHaveBeenCalled();
});

test('verifies only the public withdrawal and note-use evidence for the exact account and amount', async () => {
  const withdrawal = [
    { fromAddress: usdc, keys: [EVENT_KEYS.Transfer, configured.address, source], data: [amountFelt, '0x0'] },
    { fromAddress: configured.address, keys: [hash.getSelectorFromName('Withdrawal'), source, usdc], data: ['0x1', '0x2', '0x3', amountFelt] },
    { fromAddress: configured.address, keys: [hash.getSelectorFromName('NoteUsed'), '0x789'], data: [] },
  ];
  const { pool } = setup({ events: withdrawal, finalityStatus: 'ACCEPTED_ON_L1' });
  await expect(pool.verifyPublicUsdcWithdrawal(tx, source, amount)).resolves.toEqual({
    transactionHash: tx, blockNumber: 123, blockHash, finalityStatus: 'ACCEPTED_ON_L1', usedNotes: 1,
  });
  await expect(pool.verifyPublicUsdcWithdrawal(tx, '0x999', amount)).resolves.toBeNull();
  await expect(pool.verifyPublicUsdcWithdrawal(tx, source, amount + 1n)).resolves.toBeNull();
  await expect(setup({ events: withdrawal.slice(0, 2) }).pool.verifyPublicUsdcWithdrawal(tx, source, amount)).resolves.toBeNull();
});

test('rejects a wrong source, amount, network or pool class', async () => {
  const { chain, pool } = setup();
  await expect(pool.verifyPublicUsdcShield(tx, '0x999', amount)).resolves.toBeNull();
  await expect(pool.verifyPublicUsdcShield(tx, source, amount + 1n)).resolves.toBeNull();
  chain.getClassHashAt.mockResolvedValueOnce('0x999');
  await expect(pool.verifyPublicUsdcShield(tx, source, amount)).rejects.toThrow('Unexpected STRK20 pool class');
  chain.getChainId.mockResolvedValueOnce('0x534e5f4d41494e');
  await expect(pool.verifyPublicUsdcShield(tx, source, amount)).rejects.toThrow('STRK20 requires Starknet Sepolia');
});

test('reconciles exact nullifiers and encrypted outputs only after L1 and checks actual gas', async () => {
  const spentKey = hash.getSelectorFromName('NoteUsed');
  const outputKey = hash.getSelectorFromName('EncNoteCreated');
  const privateEvents = [
    { fromAddress: configured.address, keys: [spentKey, '0x71'], data: [] },
    { fromAddress: configured.address, keys: [outputKey, '0x21'], data: ['0x11'] },
    { fromAddress: configured.address, keys: [outputKey, '0x22'], data: ['0x12'] },
  ];
  const receipt = { executionStatus: 'SUCCEEDED' as const, finalityStatus: 'ACCEPTED_ON_L1' as const,
    actualFee: { amount: '0x9', unit: 'FRI' as const }, events: privateEvents };
  const one = provider(receipt);
  const two = provider(receipt);
  for (const rpc of [one, two]) rpc.callContractAt.mockImplementation(async (...args: unknown[]) =>
    args[1] === hash.getSelectorFromName('nullifier_exists') ? ['0x1'] : ['0x0']);
  const service = new Strk20SepoliaPool(one, two, configured);
  const expectation = { direction: 'TRANSFER' as const, transactionHash: tx, account: source, amountUnits: 500n,
    outputNotes: ['0x21', '0x22'], consumedNullifiers: ['0x71'], maxPoolFee: 0n, maxGasFee: 9n };
  await expect(service.verifySettlement(expectation)).resolves.toMatchObject({ gasFee: 9n, poolFee: 0n });
  await expect(service.verifySettlement({ ...expectation, maxGasFee: 8n })).resolves.toBeNull();
  await expect(service.verifySettlement({ ...expectation, outputNotes: ['0x21', '0x23'] })).resolves.toBeNull();
  await expect(service.verifySettlement({ ...expectation, consumedNullifiers: ['0x72'] })).resolves.toBeNull();
  const l2 = provider({ ...receipt, finalityStatus: 'ACCEPTED_ON_L2' });
  await expect(new Strk20SepoliaPool(one, l2, configured).verifySettlement(expectation)).resolves.toBeNull();
});

function funding(allowances: string[][]) {
  const balance = ['0xffffffffffffffff', '0x0'];
  const reads = { blocks: [] as string[] };
  const answer = (contract: string, selector: string, _calldata: string[], block: { block_hash: string }) => {
    reads.blocks.push(block.block_hash);
    if (selector === hash.getSelectorFromName('balanceOf')) return balance;
    return allowances.shift() ?? ['0x0', '0x0'];
  };
  const chain = { ...provider({}), callContractAt: jest.fn(async (...args: Parameters<typeof answer>) => answer(...args)) };
  const independent = { ...provider({}), callContractAt: jest.fn(async (...args: Parameters<typeof answer>) => answer(...args)) };
  const waits: number[] = [];
  const pool = new Strk20SepoliaPool(chain, independent, configured, async (ms) => { waits.push(ms); });
  return { chain, independent, pool, waits, reads };
}

test('checks shield funding against the current head, not the older proof block', async () => {
  const { chain, pool, reads } = funding([['0x1e8480', '0x0'], ['0x1e8480', '0x0']]);
  await expect(pool.requireFunding(source, 2_000_000n, 0n, 12_000_000_000_000_000_000n)).resolves.toBeUndefined();
  expect(chain.getBlockNumber).toHaveBeenCalled();
  expect(new Set(reads.blocks)).toEqual(new Set([blockHash]));
  expect(chain.callContractAt).toHaveBeenCalledWith(usdc, hash.getSelectorFromName('allowance'), [source, configured.address], { block_hash: blockHash });
});

test('waits for a freshly approved allowance to appear before refusing a shield', async () => {
  const stale = ['0xf4240', '0x0'];
  const exact = ['0x1e8480', '0x0'];
  const { pool, waits } = funding([stale, stale, exact, exact]);
  await expect(pool.requireFunding(source, 2_000_000n, 0n, 0n)).resolves.toBeUndefined();
  expect(waits).toEqual([2_000]);
});

test('refuses a shield when the allowance never matches the amount', async () => {
  const { pool, waits } = funding([]);
  await expect(pool.requireFunding(source, 2_000_000n, 0n, 0n)).rejects.toThrow('STRK20 allowance requires exact approval');
  expect(waits).toHaveLength(5);
});

const noteCandidate = { transactionHash: tx, blockNumber: 123 };
const noteReceipt = (over: Partial<StarknetTxReceipt>): StarknetTxReceipt => ({
  transactionHash: tx, blockNumber: 123, blockHash, finalityStatus: 'ACCEPTED_ON_L2',
  executionStatus: 'SUCCEEDED', events: [], ...over,
});

test('counts a shielded note once Starknet accepts it, without waiting for L1 settlement', () => {
  expect(strk20NoteReceiptAccepted(noteReceipt({}), noteCandidate)).toBe(true);
  expect(strk20NoteReceiptAccepted(noteReceipt({ finalityStatus: 'ACCEPTED_ON_L1' }), noteCandidate)).toBe(true);
  expect(strk20NoteReceiptAccepted(noteReceipt({ finalityStatus: 'RECEIVED' }), noteCandidate)).toBe(false);
  expect(strk20NoteReceiptAccepted(noteReceipt({ finalityStatus: 'REJECTED' }), noteCandidate)).toBe(false);
  expect(strk20NoteReceiptAccepted(noteReceipt({ executionStatus: 'REVERTED' }), noteCandidate)).toBe(false);
  expect(strk20NoteReceiptAccepted(noteReceipt({ blockNumber: 124 }), noteCandidate)).toBe(false);
  expect(strk20NoteReceiptAccepted(noteReceipt({ blockHash: null }), noteCandidate)).toBe(false);
  expect(strk20NoteReceiptAccepted(null, noteCandidate)).toBe(false);
});

test('reuses governance reads for a short while but checks the pause and the chain every time', async () => {
  const chain = provider({});
  const independent = provider({});
  let now = 1_000;
  const pool = new Strk20SepoliaPool(chain, independent, configured, async () => undefined, 10_000, () => now);

  await expect(pool.inspectDeployment()).resolves.toMatchObject({ paused: false, poolFeeFri: '0' });
  const firstReads = chain.callContractAt.mock.calls.length;
  const firstChainIds = chain.getChainId.mock.calls.length;
  expect(firstReads).toBe(7);

  now += 1_000;
  await expect(pool.inspectDeployment()).resolves.toMatchObject({ paused: false });
  expect(chain.callContractAt.mock.calls.length).toBe(firstReads + 1);
  expect(chain.getChainId.mock.calls.length).toBe(firstChainIds + 1);
  expect(chain.callContractAt).toHaveBeenLastCalledWith(
    configured.address, hash.getSelectorFromName('is_paused'), [], { block_hash: blockHash });

  now += 10_000;
  await expect(pool.inspectDeployment()).resolves.toMatchObject({ paused: false });
  expect(chain.callContractAt.mock.calls.length).toBe(firstReads + 1 + 7);
});

test('still refuses a paused pool and a swapped network while governance reads are cached', async () => {
  const chain = provider({});
  const independent = provider({});
  let now = 1_000;
  const pool = new Strk20SepoliaPool(chain, independent, configured, async () => undefined, 10_000, () => now);
  await expect(pool.inspectDeployment()).resolves.toMatchObject({ paused: false });

  now += 1_000;
  chain.callContractAt.mockResolvedValueOnce(['0x1']);
  independent.callContractAt.mockResolvedValueOnce(['0x1']);
  await expect(pool.inspectDeployment()).resolves.toMatchObject({ paused: true });

  now += 1_000;
  independent.callContractAt.mockResolvedValueOnce(['0x1']);
  await expect(pool.inspectDeployment()).rejects.toThrow('STRK20 pool state unavailable');

  now += 1_000;
  independent.getChainId.mockResolvedValueOnce('0x534e5f4d41494e');
  await expect(pool.inspectDeployment()).rejects.toThrow('STRK20 requires Starknet Sepolia');
});

test('drops the cached governance reads on demand', async () => {
  const chain = provider({});
  const independent = provider({});
  const pool = new Strk20SepoliaPool(chain, independent, configured, async () => undefined, 10_000, () => 1_000);
  await pool.inspectDeployment();
  const reads = chain.callContractAt.mock.calls.length;
  await pool.inspectDeployment();
  expect(chain.callContractAt.mock.calls.length).toBe(reads + 1);
  pool.forgetPoolSettings();
  await pool.inspectDeployment();
  expect(chain.callContractAt.mock.calls.length).toBe(reads + 1 + 7);
});

test('refuses a cache window that is not a sane duration', () => {
  const chain = provider({});
  const independent = provider({});
  expect(() => new Strk20SepoliaPool(chain, independent, configured, async () => undefined, -1)).toThrow('Invalid STRK20 pool cache');
  expect(() => new Strk20SepoliaPool(chain, independent, configured, async () => undefined, 120_000)).toThrow('Invalid STRK20 pool cache');
});

const ACCOUNT_CLASS = '0x111';
const SESSION_CLASS = '0x75150a2c3de08b7bb926b36799228ce227cbeec9ff7c0d1bfcf3a100169176d';
const webauthn = ['0x2', ...Array.from({ length: 10 }, (_, i) => '0x' + (i + 1).toString(16))];
const sessionSig = [
  '0x3', configured.address, '0x77', '0x534849454c44', usdc, '0x0', '0x186a0', '0x4000', '0x9001', '0x5',
  '0x6', '0x7', ...webauthn,
];

function accountProvider(deployedClass: string, valid = true) {
  return {
    getChainId: jest.fn(async () => STARKNET_SEPOLIA_CHAIN_ID),
    getBlockNumber: jest.fn(async () => 150),
    getBlockHashAt: jest.fn(async () => blockHash),
    getBlockTime: jest.fn(async (block: number) => 1_000_000 + block * 2),
    getClassHashAt: jest.fn(async () => deployedClass),
    callContractAt: jest.fn(async () => [valid ? '0x' + Buffer.from('VALID').toString('hex') : '0x0']),
    getTransactionReceipt: jest.fn(async () => null),
  };
}

function accountPool(deployedClass: string, sessionClass: string | null, valid = true) {
  const chain = accountProvider(deployedClass, valid);
  const independent = accountProvider(deployedClass, valid);
  return {
    chain,
    pool: new Strk20SepoliaPool(chain, independent, configured, undefined, undefined, undefined, sessionClass),
  };
}

test('a session signature is refused unless the deployed class is the one that enforces the scope', async () => {
  const account = '0x76ea222d7e68da929bf5829bed95cb76acdbd2993a4675ff3c3af29e277fd94';

  const unconfigured = accountPool(SESSION_CLASS, null);
  await expect(unconfigured.pool.verifyPasskey(account, ACCOUNT_CLASS, blockHash, '0x1234', sessionSig)).resolves.toBe(false);
  expect(unconfigured.chain.callContractAt).not.toHaveBeenCalled();

  const older = accountPool(ACCOUNT_CLASS, SESSION_CLASS);
  await expect(older.pool.verifyPasskey(account, ACCOUNT_CLASS, blockHash, '0x1234', sessionSig)).resolves.toBe(false);
  expect(older.chain.callContractAt).not.toHaveBeenCalled();

  const session = accountPool(SESSION_CLASS, SESSION_CLASS);
  await expect(session.pool.verifyPasskey(account, ACCOUNT_CLASS, blockHash, '0x1234', sessionSig)).resolves.toBe(true);
  expect(session.chain.callContractAt).toHaveBeenCalled();
});

test('a passkey assertion still works on both classes, so the two-tap path stays available', async () => {
  const account = '0x76ea222d7e68da929bf5829bed95cb76acdbd2993a4675ff3c3af29e277fd94';
  const older = accountPool(ACCOUNT_CLASS, SESSION_CLASS);
  await expect(older.pool.verifyPasskey(account, ACCOUNT_CLASS, blockHash, '0x1234', webauthn)).resolves.toBe(true);
  const session = accountPool(SESSION_CLASS, SESSION_CLASS);
  await expect(session.pool.verifyPasskey(account, ACCOUNT_CLASS, blockHash, '0x1234', webauthn)).resolves.toBe(true);
});

test('a session signature that is too short never reaches the chain', async () => {
  const account = '0x76ea222d7e68da929bf5829bed95cb76acdbd2993a4675ff3c3af29e277fd94';
  const session = accountPool(SESSION_CLASS, SESSION_CLASS);
  await expect(session.pool.verifyPasskey(account, ACCOUNT_CLASS, blockHash, '0x1234', ['0x3', '0x1', '0x2']))
    .resolves.toBe(false);
  expect(session.chain.callContractAt).not.toHaveBeenCalled();
});

test('one approval ends inside the window the account accepts, counted from the proof block', async () => {
  const { chain, independent, pool } = setup();
  const deadline = await pool.sessionDeadline(100);
  expect(deadline - (1_000_000 + 200)).toBe(115);
  expect(chain.getBlockTime).toHaveBeenCalledWith(100);
  expect(independent.getBlockTime).toHaveBeenCalledWith(100);

  await expect(pool.sessionOpen(deadline, 149)).resolves.toBe(true);
  await expect(pool.sessionOpen(deadline, 150)).resolves.toBe(false);
});

test('no approval window is offered when the two providers disagree on the block time', async () => {
  const { independent, pool } = setup();
  independent.getBlockTime.mockResolvedValueOnce(5);
  await expect(pool.sessionDeadline(100)).rejects.toThrow('STRK20 block unavailable');
});
