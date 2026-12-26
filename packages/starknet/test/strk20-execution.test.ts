import { realBusiness } from './business-fixture';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { constants, ec, hash, Signer } from 'starknet';
import { CIRCLE_SEPOLIA_USDC, normalizeHex } from '../src/assets';
import { authorizeStrk20Invoke, strk20SignatureRevealsAmount, prepareStrk20Allowance, prepareStrk20ProofInvoke, prepareStrk20Submission,
  strk20InvokeDigest, type Strk20GasBounds } from '../src/strk20-invoke';
import { Strk20Operations, type Strk20Intent } from '../src/strk20-operations';
import { Strk20SepoliaProver } from '../src/strk20-prover';
import { strk20Pool } from '../src/strk20-pool';
import { STRK20_SEPOLIA_POOL_CLASS } from '../src/strk20-sepolia';

const pool = strk20Pool('0x15f6ee7675ebdcc3fec295d44497733dadd3b98f93b17a056d2d363c286f4dd', STRK20_SEPOLIA_POOL_CLASS);
const poolAddress = pool.address;
const poolClass = pool.classHash;
const bounds: Strk20GasBounds = {
  l1_gas: { max_amount: '0x1', max_price_per_unit: '0x0' },
  l1_data_gas: { max_amount: '0x1', max_price_per_unit: '0x0' },
  l2_gas: { max_amount: '0x10', max_price_per_unit: '0x0' },
};
const block = { number: 100, hash: '0xabc' };
const words = ['0x2', ...Array(10).fill('0x1')];
const compile = () => prepareStrk20ProofInvoke('0x123', '0x234', ['0x1', '0x4'], '0x5', bounds, pool);
const facts = ['0x1', '0x2'];

test('STRK20 virtual invocation digest agrees with the official Starknet signing implementation', async () => {
  const tx = compile();
  const key = '0x12345';
  const signer = new Signer(key);
  const [,, , , ...inner] = tx.calldata;
  const signature = await signer.signTransaction([{ contractAddress: poolAddress, entrypoint: 'compile_actions', calldata: inner }], {
    walletAddress: poolAddress, cairoVersion: '1', chainId: constants.StarknetChainId.SN_SEPOLIA, version: '0x3',
    nonce: 5n, accountDeploymentData: [], paymasterData: [], tip: 0n, nonceDataAvailabilityMode: 'L1', feeDataAvailabilityMode: 'L1',
    resourceBounds: { l1_gas: { max_amount: 1n, max_price_per_unit: 0n }, l1_data_gas: { max_amount: 1n, max_price_per_unit: 0n },
      l2_gas: { max_amount: 16n, max_price_per_unit: 0n } },
  });
  expect(ec.starkCurve.verify(signature as ReturnType<typeof ec.starkCurve.sign>, strk20InvokeDigest(tx), ec.starkCurve.getPublicKey(key))).toBe(true);
});

test('exact passkey digest covers sender, nonce, amounts, recipient calldata and proof facts', async () => {
  const tx = prepareStrk20Submission({ account: '0x123', nonce: '0x4', bounds, maxGasFee: 1n,
    applyCalldata: ['0x1', '0x2', '0x3', '0x4'], proofFacts: facts, proof: 'YWJj', pool });
  const digest = strk20InvokeDigest(tx);
  const verify = jest.fn(async () => true);
  const signed = await authorizeStrk20Invoke(tx, digest, words, verify);
  expect(signed.signature).toEqual(words);
  expect(verify).toHaveBeenCalledWith(digest, words);
  for (const changed of [{ ...tx, sender_address: '0x124' }, { ...tx, nonce: '0x5' },
    { ...tx, calldata: tx.calldata.map((value, i) => i === 6 ? '0x8' : value) }, { ...tx, calldata: tx.calldata.map((value, i) => i === 5 ? '0x9' : value) },
    { ...tx, proof_facts: ['0x1', '0x3'] }]) {
    await expect(authorizeStrk20Invoke(changed, digest, words, verify)).rejects.toThrow('authorization changed');
  }
  await expect(authorizeStrk20Invoke(signed, digest, words, verify)).rejects.toThrow('authorization changed');
  await expect(authorizeStrk20Invoke(tx, digest, words, async () => false)).rejects.toThrow('authorization rejected');
  expect(verify).toHaveBeenCalledTimes(1);
});

test('allowance uses only the supported asset and pool with the exact authorized limits', () => {
  const input = { account: '0x123', nonce: '0x4', bounds, maxGasFee: 10n,
    asset: 'USDC' as const, allowance: 10n, maximumAllowance: 10n, pool };
  expect(prepareStrk20Allowance(input).calldata.slice(1)).toEqual([
    normalizeHex(CIRCLE_SEPOLIA_USDC.address), hash.getSelectorFromName('approve'), '0x3', poolAddress, '0xa', '0x0',
  ]);
  expect(() => prepareStrk20Allowance({ ...input, allowance: 11n })).toThrow('allowance');
  expect(() => prepareStrk20Allowance({ ...input, bounds: { ...bounds,
    l2_gas: { max_amount: '0x10', max_price_per_unit: '0x1' } } })).toThrow('fee exceeds');
});

test('a deposit carries its allowance and the pool call under one signature', () => {
  const input = { account: '0x123', nonce: '0x4', bounds, maxGasFee: 10n,
    applyCalldata: ['0x1', '0x2'], proofFacts: facts, proof: 'YWJj', pool };
  const alone = prepareStrk20Submission(input);
  const together = prepareStrk20Submission({ ...input, allowance: { asset: 'USDC' as const, allowance: 10n, maximumAllowance: 10n } });

  expect(alone.calldata).toEqual(['0x1', poolAddress, hash.getSelectorFromName('apply_actions'), '0x2', '0x1', '0x2']);
  expect(together.calldata).toEqual([
    '0x2',
    normalizeHex(CIRCLE_SEPOLIA_USDC.address), hash.getSelectorFromName('approve'), '0x3', poolAddress, '0xa', '0x0',
    poolAddress, hash.getSelectorFromName('apply_actions'), '0x2', '0x1', '0x2',
  ]);
  expect(strk20InvokeDigest(together)).not.toBe(strk20InvokeDigest(alone));
  expect(together.proof_facts).toEqual(alone.proof_facts);
  expect(() => prepareStrk20Submission({ ...input, allowance: { asset: 'USDC' as const, allowance: 11n, maximumAllowance: 10n } }))
    .toThrow('allowance');
  expect(() => prepareStrk20Submission({ ...input, allowance: { asset: 'XLM' as unknown as 'USDC', allowance: 10n, maximumAllowance: 10n } }))
    .toThrow('allowance');
});

function fixture(override: (response: any) => void = () => {}) {
  const actions = ['0x1', '0x99'];
  const output = [poolClass, ...actions];
  const request = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    const response = { jsonrpc: '2.0', id: body.id, result: { proof: 'YWJj',
      proof_facts: ['0x1', '0x' + Buffer.from('VIRTUAL_SNOS').toString('hex'), '0x2',
        '0x' + Buffer.from('VIRTUAL_SNOS0').toString('hex'), '0x64', block.hash, '0x3', '0x1',
        hash.computePoseidonHashOnElements([poolAddress, '0x0', output.length, ...output])],
      l2_to_l1_messages: [{ from_address: poolAddress, to_address: '0x0', payload: [...output] }],
      additional_data: { signature: { issued_at: 100, sig_r: '0x4', sig_s: '0x5' } },
    } };
    override(response);
    return Response.json(response);
  });
  const prover = new Strk20SepoliaProver('https://screened.example.test/rpc', async () => ({ authorization: 'Bearer fixture' }), pool, request);
  return { actions, request, prove: () => prover.prove({ ...compile(), signature: words }, block, true, actions) };
}

test('screened provider adapter submits exact pinned JSON-RPC and requires screened proof output', async () => {
  const { prove, request } = fixture();
  const result = await prove();
  expect(result.screening).toEqual({ issued_at: 100, sig_r: '0x4', sig_s: '0x5' });
  const [url, init] = request.mock.calls[0]!;
  expect(String(url)).toBe('https://screened.example.test/rpc');
  expect(init).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store' });
  expect(JSON.parse(String(init?.body))).toMatchObject({ method: 'starknet_proveTransaction',
    params: { block_id: { block_hash: block.hash }, transaction: { ...compile(), signature: words } } });
});

test.each([
  ['missing screening', (r: any) => { delete r.result.additional_data; }],
  ['stale proof', (r: any) => { r.result.proof_facts[4] = '0x60'; }],
  ['different pinned block', (r: any) => { r.result.proof_facts[5] = '0xabd'; }],
  ['missing proof facts', (r: any) => { r.result.proof_facts = []; }],
  ['changed message commitment', (r: any) => { r.result.proof_facts[8] = '0x8'; }],
  ['changed compiled actions', (r: any) => { r.result.l2_to_l1_messages[0].payload[2] = '0x88'; }],
  ['wrong pool class', (r: any) => { r.result.l2_to_l1_messages[0].payload[0] = '0x42'; }],
  ['unexpected RPC reply', (r: any) => { r.id = 'other'; }],
  ['provider error containing private payload', (r: any) => { r.error = { message: 'sensitive payload fixture' }; }],
])('fails closed with a fixed error on %s', async (_name, override) => {
  await expect(fixture(override).prove()).rejects.toThrow(/^STRK20 proof unavailable$/);
});

test('insecure or credential-bearing endpoints and missing access fail before proving', async () => {
  const send = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
  expect(() => new Strk20SepoliaProver('http://prover.example.test', async () => ({}), pool, send)).toThrow('endpoint');
  expect(() => new Strk20SepoliaProver('https://secret@prover.example.test', async () => ({}), pool, send)).toThrow('endpoint');
  const provider = new Strk20SepoliaProver('https://prover.example.test', async () => ({}), pool, send);
  await expect(provider.prove({ ...compile(), signature: words }, block, true, ['0x1', '0x2'])).rejects.toThrow('proof unavailable');
  expect(send).not.toHaveBeenCalled();
});

const pgUrl = process.env.STARKNET_PG_TEST_URL;
const describePg = pgUrl ? describe : describe.skip;

describePg('STRK20 PostgreSQL reservations', () => {
  const admin = new Pool({ connectionString: pgUrl });
  const worker = new Pool({ connectionString: pgUrl, options: '-c role=obiba_worker' });
  const app = new Pool({ connectionString: pgUrl, options: '-c role=obiba_app' });
  const db = new Strk20Operations(worker);
  let alice: string;
  let bob: string;
  let business: string;

  const intent = (change: Partial<Strk20Intent> = {}): Strk20Intent => ({
    uid: 'alice', accountId: alice, requestKey: randomUUID(), direction: 'TRANSFER', amountUnits: 500n,
    recipientId: bob, maxPoolFee: 100n, maxGasFee: 1000n, ...change,
  });

  beforeEach(async () => {
    await admin.query('truncate starknet.accounts cascade');
    alice = randomUUID();
    bob = randomUUID();
    business = randomUUID();
    for (const [id, uid, businessId, accountClass, addr] of [
      [alice, 'alice', null, 'PERSONAL', '0x55'], [bob, 'bob', null, 'PERSONAL', '0x56'],
      [business, 'alice', await realBusiness(admin), 'BUSINESS', '0x57'],
    ]) {
      await admin.query(`insert into starknet.accounts(id,owner_uid,business_id,account_class,smart_account_address,stark_public_key,
        asset_contract,gateway_contract,ledger_contract,passkey_enabled,can_receive,status,public_balance_units)
        values ($1,$2,$3,$4,$5,'0x0',$6,'0x66','0x67',true,true,'ACTIVE',1000)`,
      [id, uid, businessId, accountClass, addr, normalizeHex(CIRCLE_SEPOLIA_USDC.address)]);
    }
    await admin.query(`insert into starknet.strk20_notes(note_id,account_id,nullifier,amount_units,created_block,verified_block,verified_block_hash)
      values ('0x11',$1,'0x71',700,90,100,'0xabc'),('0x12',$1,'0x72',900,91,100,'0xabc'),('0x13',$2,'0x73',1000,80,100,'0xabc')`, [alice, bob]);
  });

  afterAll(async () => { await Promise.all([admin.end(), worker.end(), app.end()]); });

  test('coalesces concurrent duplicate intents, rejects changes and reserves mature notes owned by the sender only', async () => {
    const request = intent();
    const [first, second] = await Promise.all([db.reserve(request, block), db.reserve(request, block)]);
    expect(second).toEqual(first);
    expect(first.notes).toEqual(['0x11']);
    await expect(db.reserve({ ...request, amountUnits: 501n }, block)).rejects.toThrow('request changed');
    await expect(db.reserve({ ...request, maxPoolFee: 101n }, block)).rejects.toThrow('request changed');
    await expect(db.reserve(intent({ uid: 'bob' }), block)).rejects.toThrow('account unavailable');
    await expect(db.reserve(intent({ accountId: business }), block)).rejects.toThrow('account unavailable');
    await expect(app.query('select * from starknet.strk20_notes')).rejects.toMatchObject({ code: '42501' });
  });

  test('reports when a submission reached L2 so discovery can start without waiting for the worker', async () => {
    const reserved = await db.reserve(intent({ direction: 'SHIELD', amountUnits: 400n, recipientId: undefined }), block);
    expect(await db.l2ConfirmedAt(reserved.id)).toBeNull();
    await admin.query(
      `update starknet.strk20_operations set state = 'SUBMITTED', transaction_hash = '0x99', l2_confirmed_at = now() where id = $1`,
      [reserved.id],
    );
    const confirmed = await db.l2ConfirmedAt(reserved.id);
    expect(confirmed).toBeInstanceOf(Date);
    expect(await db.l2ConfirmedAt(randomUUID())).toBeNull();
  });

  test('denies immature, unverified or reorged note funds', async () => {
    await expect(db.reserve(intent({ amountUnits: 701n }), block)).rejects.toThrow('Insufficient verified');
    await expect(db.reserve(intent(), { ...block, hash: '0xbbb' })).rejects.toThrow('Insufficient verified');
    await admin.query(`update starknet.strk20_notes set spent_block = 99 where note_id = '0x11'`);
    await expect(db.reserve(intent(), block)).rejects.toThrow('Insufficient verified');
  });

  test('does not release a reservation on a worker restart or after uncertain broadcast expiry', async () => {
    const request = intent();
    const operation = await db.reserve(request, block);
    await db.recordSubmission(operation.id, alice, '0x123', '0x1', block);
    await db.recordSubmission(operation.id, alice, '0x123', '0x1', block);
    await expect(db.recordSubmission(operation.id, alice, '0x124', '0x1', block)).rejects.toThrow('submission unavailable');
    await admin.query(`update starknet.strk20_operations set reservation_expires_at = now() - interval '1 second' where id = $1`, [operation.id]);
    const restarted = new Strk20Operations(worker);
    await expect(restarted.reserve(intent(), block)).rejects.toThrow('already in progress');
    expect(await restarted.reserve(request, block)).toMatchObject({ state: 'SUBMISSION_UNKNOWN', notes: ['0x11'] });
    await restarted.confirmSubmission(operation.id, '0x123');
    expect(await restarted.reserve(request, block)).toMatchObject({ state: 'SUBMITTED' });
  });

  test('releases an expired unsigned reservation and independently limits public funding', async () => {
    const held = await db.reserve(intent(), block);
    await admin.query(`update starknet.strk20_operations set reservation_expires_at = now() - interval '1 second' where id = $1`, [held.id]);
    await expect(db.reserve(intent({ direction: 'SHIELD', recipientId: undefined, amountUnits: 1001n }))).rejects.toThrow('Insufficient public');
    expect(await db.reserve(intent(), block)).toMatchObject({ notes: ['0x11'], state: 'PREPARED' });
    await expect(db.recordSubmission(held.id, alice, '0x124', '0x1', block)).rejects.toThrow('submission unavailable');
  });
  test('serves only owner balances and history and distinguishes pending funds from available', async () => {
    await admin.query("insert into starknet.strk20_note_snapshots(account_id,block_number,block_hash) values ($1,100,'0xabc')", [alice]);
    const request = intent();
    const held = await db.reserve(request, block);
    await expect(db.openExecution(held.id, 'bob', '0xaa')).rejects.toThrow('operation unavailable');
    expect(await db.openExecution(held.id, 'alice', '0xaa')).toMatchObject({ intent: request });
    const client = await app.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('obiba.uid','alice',true)");
      const balance = await client.query('select available_units, pending_units from starknet.strk20_savings_balance($1)', [alice]);
      expect(balance.rows).toEqual([{ available_units: '0', pending_units: '1600' }]);
      const history = await client.query('select id, state from starknet.strk20_savings_history($1)', [alice]);
      expect(history.rows).toEqual([{ id: held.id, state: 'PREPARED' }]);
      await client.query("select set_config('obiba.uid','bob',true)");
      expect((await client.query('select * from starknet.strk20_savings_balance($1)', [alice])).rows).toEqual([]);
      expect((await client.query('select * from starknet.strk20_savings_history($1)', [alice])).rows).toEqual([]);
      expect((await client.query('select * from starknet.strk20_savings_history($1)', [bob])).rows).toEqual([]);
    } finally {
      await client.query('rollback');
      client.release();
    }
  });

  test('releases reserved notes after a confirmed revert and accounts only for charged gas', async () => {
    const held = await db.reserve(intent(), block);
    await db.recordSubmission(held.id, alice, '0x456', '0x1', block);
    const verifySettlement = jest.fn();
    const discovery = jest.fn();
    expect(await db.reconcile(held.id, { verifySettlement, finalizedOperation: async () => ({ block, status: 'REVERTED', gasFee: 4n }) }, discovery)).toBe('REVERTED');
    expect(verifySettlement).not.toHaveBeenCalled();
    expect(discovery).not.toHaveBeenCalled();
    expect((await admin.query('select entry_kind, units from starknet.strk20_ledger_entries')).rows).toEqual([{ entry_kind: 'GAS_FRI', units: '-4' }]);
    expect(await db.reserve(intent(), block)).toMatchObject({ notes: ['0x11'] });
  });

  test('reconciles a transfer only after finding recipient and change and settles its ledger exactly once', async () => {
    const operation = await db.reserve(intent(), block);
    await db.recordSubmission(operation.id, alice, '0x123', '0x1', block);
    const settled = { number: 110, hash: '0xccc' };
    const finalizedOperation = jest.fn(async () => ({ block: settled, status: 'SUCCEEDED' as const, gasFee: 0n }));
    const verifySettlement = jest.fn(async () => ({ transactionHash: '0x123', blockNumber: settled.number,
      blockHash: settled.hash, gasFee: 10n, poolFee: 3n }));
    const settlement = { finalizedOperation, verifySettlement };
    const change = { id: '0x21', nullifier: '0x81', amountUnits: '200', createdBlock: 110, transactionHash: '0x123' };
    const credit = { id: '0x22', nullifier: '0x82', amountUnits: '500', createdBlock: 110, transactionHash: '0x123' };
    const missing = async (account: string) => ({ registered: true, block: settled, notes: account === '0x55' ? [change] : [] });
    expect(await db.reconcile(operation.id, settlement, missing)).toBe('SUBMISSION_UNKNOWN');
    expect(verifySettlement).not.toHaveBeenCalled();
    const discovery = async (account: string) => ({ registered: true, block: settled, notes: account === '0x55' ? [change] : [credit] });
    const results = await Promise.all([db.reconcile(operation.id, settlement, discovery), db.reconcile(operation.id, settlement, discovery)]);
    expect(results).toEqual(['RECONCILED', 'RECONCILED']);
    expect(verifySettlement).toHaveBeenCalledWith(expect.objectContaining({
      consumedNullifiers: ['0x71'], outputNotes: ['0x21', '0x22'], amountUnits: 500n,
    }));
    const { rows } = await admin.query(`select account_id, entry_kind, units from starknet.strk20_ledger_entries order by entry_kind, units`);
    expect(rows).toEqual([
      { account_id: alice, entry_kind: 'GAS_FRI', units: '-10' }, { account_id: alice, entry_kind: 'POOL_FRI', units: '-3' },
      { account_id: alice, entry_kind: 'SAVINGS_USDC', units: '-500' }, { account_id: bob, entry_kind: 'SAVINGS_USDC', units: '500' },
    ]);
    const spent = await admin.query("select spent_block from starknet.strk20_notes where note_id = '0x11'");
    expect(spent.rows).toEqual([{ spent_block: '110' }]);
    await expect(worker.query('delete from starknet.strk20_ledger_entries')).rejects.toMatchObject({ code: '42501' });
  });

  test('keeps public withdrawal and shielding debits paired with the private ledger entry', async () => {
    const shield = await db.reserve(intent({ direction: 'SHIELD', recipientId: undefined, amountUnits: 300n }));
    await db.recordSubmission(shield.id, alice, '0x124', '0x1', block);
    const settled = { number: 102, hash: '0xddd' };
    const settlement = {
      finalizedOperation: async () => ({ block: settled, status: 'SUCCEEDED' as const, gasFee: 0n }),
      verifySettlement: async () => ({ transactionHash: '0x124', blockNumber: settled.number, blockHash: settled.hash, gasFee: 0n, poolFee: 0n }),
    };
    const discovery = async () => ({ registered: true, block: settled,
      notes: [{ id: '0x21', nullifier: '0x81', amountUnits: '300', createdBlock: 102, transactionHash: '0x124' }] });
    expect(await db.reconcile(shield.id, settlement, discovery)).toBe('RECONCILED');
    const withdraw = await db.reserve(intent({ direction: 'WITHDRAW', recipientId: undefined, amountUnits: 700n }), block);
    await db.recordSubmission(withdraw.id, alice, '0x125', '0x1', block);
    const exitBlock = { number: 104, hash: '0xeee' };
    const exit = {
      finalizedOperation: async () => ({ block: exitBlock, status: 'SUCCEEDED' as const, gasFee: 0n }),
      verifySettlement: async () => ({ transactionHash: '0x125', blockNumber: exitBlock.number, blockHash: exitBlock.hash, gasFee: 0n, poolFee: 0n }),
    };
    expect(await db.reconcile(withdraw.id, exit, async () => ({ registered: true, block: exitBlock, notes: [] }))).toBe('RECONCILED');
    const { rows } = await admin.query(`select entry_kind, units from starknet.strk20_ledger_entries order by entry_kind, units`);
    expect(rows).toEqual([{ entry_kind: 'PUBLIC_USDC', units: '-300' }, { entry_kind: 'PUBLIC_USDC', units: '700' },
      { entry_kind: 'SAVINGS_USDC', units: '-700' }, { entry_kind: 'SAVINGS_USDC', units: '300' }]);
  });

  test('settles a shield from the notes already recorded for it when the viewing key is gone', async () => {
    const shield = await db.reserve(intent({ direction: 'SHIELD', recipientId: undefined, amountUnits: 300n }));
    await db.recordSubmission(shield.id, alice, '0x127', '0x1', block);
    const settled = { number: 108, hash: '0x108' };
    const verifySettlement = jest.fn(async () => ({ transactionHash: '0x127', blockNumber: settled.number,
      blockHash: settled.hash, gasFee: 0n, poolFee: 0n }));
    const settlement = { finalizedOperation: async () => ({ block: settled, status: 'SUCCEEDED' as const, gasFee: 0n }), verifySettlement };
    await admin.query('insert into starknet.strk20_note_snapshots(account_id,block_number,block_hash) values ($1,$2,$3)',
      [alice, settled.number, settled.hash]);
    await admin.query(`insert into starknet.strk20_notes(note_id,account_id,nullifier,amount_units,created_block,verified_block,
      verified_block_hash,created_tx_hash) values ('0x31',$1,'0x91',300,$2,$2,$3,'0x127')`, [alice, settled.number, settled.hash]);
    const gone = async () => { throw new Error('STRK20 viewing key unavailable'); };

    expect(await db.reconcile(shield.id, settlement, gone)).toBe('RECONCILED');
    expect(verifySettlement).toHaveBeenCalledWith(expect.objectContaining({ outputNotes: ['0x31'], consumedNullifiers: [] }));
    const { rows } = await admin.query(
      'select entry_kind, units from starknet.strk20_ledger_entries where operation_id = $1 order by entry_kind', [shield.id]);
    expect(rows).toEqual([{ entry_kind: 'PUBLIC_USDC', units: '-300' }, { entry_kind: 'SAVINGS_USDC', units: '300' }]);
  });

  test('settles a shield whose money was sent on before the shield became final', async () => {
    const shield = await db.reserve(intent({ direction: 'SHIELD', recipientId: undefined, amountUnits: 300n }));
    await db.recordSubmission(shield.id, alice, '0x12a', '0x1', block);
    const settled = { number: 108, hash: '0x108' };
    const verifySettlement = jest.fn(async () => ({ transactionHash: '0x12a', blockNumber: settled.number,
      blockHash: settled.hash, gasFee: 0n, poolFee: 0n }));
    const settlement = { finalizedOperation: async () => ({ block: settled, status: 'SUCCEEDED' as const, gasFee: 0n }), verifySettlement };
    await admin.query("insert into starknet.strk20_note_snapshots(account_id,block_number,block_hash) values ($1,130,'0x130')", [alice]);
    await admin.query(`insert into starknet.strk20_notes(note_id,account_id,nullifier,amount_units,created_block,verified_block,
      verified_block_hash,created_tx_hash,spent_block) values ('0x32',$1,'0x92',300,$2,$2,$3,'0x12a',120)`, [alice, settled.number, settled.hash]);
    const gone = async () => { throw new Error('STRK20 viewing key unavailable'); };

    expect(await db.reconcile(shield.id, settlement, gone)).toBe('RECONCILED');
    expect(verifySettlement).toHaveBeenCalledWith(expect.objectContaining({ outputNotes: ['0x32'], consumedNullifiers: [] }));
    expect((await admin.query("select spent_block, verified_block from starknet.strk20_notes where note_id = '0x32'")).rows)
      .toEqual([{ spent_block: '120', verified_block: '108' }]);
  });

  test('settles a transfer of the whole balance, and only once the recipient note is known', async () => {
    const operation = await db.reserve(intent({ amountUnits: 700n }), block);
    await db.recordSubmission(operation.id, alice, '0x12b', '0x1', block);
    const settled = { number: 111, hash: '0x111' };
    const verifySettlement = jest.fn(async () => ({ transactionHash: '0x12b', blockNumber: settled.number,
      blockHash: settled.hash, gasFee: 0n, poolFee: 0n }));
    const settlement = { finalizedOperation: async () => ({ block: settled, status: 'SUCCEEDED' as const, gasFee: 0n }), verifySettlement };
    const gone = async () => { throw new Error('STRK20 viewing key unavailable'); };
    await expect(db.reconcile(operation.id, settlement, gone)).rejects.toThrow('viewing key unavailable');
    await admin.query("insert into starknet.strk20_note_snapshots(account_id,block_number,block_hash) values ($1,111,'0x111'),($2,111,'0x111')", [alice, bob]);
    await expect(db.reconcile(operation.id, settlement, gone)).rejects.toThrow('viewing key unavailable');
    expect(verifySettlement).not.toHaveBeenCalled();
    await admin.query(`insert into starknet.strk20_notes(note_id,account_id,nullifier,amount_units,created_block,verified_block,
      verified_block_hash,created_tx_hash) values ('0x33',$1,'0x93',700,111,111,'0x111','0x12b')`, [bob]);
    expect(await db.reconcile(operation.id, settlement, gone)).toBe('RECONCILED');
    expect(verifySettlement).toHaveBeenCalledWith(expect.objectContaining({ outputNotes: ['0x33'], consumedNullifiers: ['0x71'] }));
  });

  test('refuses to settle from records when the note for the transaction was never recorded', async () => {
    const shield = await db.reserve(intent({ direction: 'SHIELD', recipientId: undefined, amountUnits: 300n }));
    await db.recordSubmission(shield.id, alice, '0x128', '0x1', block);
    const settled = { number: 109, hash: '0x109' };
    const verifySettlement = jest.fn();
    const settlement = { finalizedOperation: async () => ({ block: settled, status: 'SUCCEEDED' as const, gasFee: 0n }), verifySettlement };
    await admin.query('insert into starknet.strk20_note_snapshots(account_id,block_number,block_hash) values ($1,$2,$3)',
      [alice, settled.number, settled.hash]);
    const gone = async () => { throw new Error('STRK20 viewing key unavailable'); };

    const batch = await db.runReconciliationBatch(settlement, gone);
    expect(batch.settled).toBe(0);
    expect(batch.failures).toContainEqual({ reason: 'STRK20 viewing key unavailable', count: batch.failed });
    expect(verifySettlement).not.toHaveBeenCalled();
    const state = await admin.query('select state from starknet.strk20_operations where id = $1', [shield.id]);
    expect(['SUBMITTED', 'SUBMISSION_UNKNOWN']).toContain(state.rows[0].state);
  });

  test('reports why a settled operation could not be reconciled instead of swallowing it', async () => {
    const shield = await db.reserve(intent({ direction: 'SHIELD', recipientId: undefined, amountUnits: 400n }));
    await db.recordSubmission(shield.id, alice, '0x126', '0x1', block);
    const settled = { number: 106, hash: '0xfff' };
    const settlement = {
      finalizedOperation: async () => ({ block: settled, status: 'SUCCEEDED' as const, gasFee: 0n }),
      verifySettlement: async () => ({ transactionHash: '0x126', blockNumber: settled.number, blockHash: settled.hash, gasFee: 0n, poolFee: 0n }),
    };
    const withoutViewingKey = async () => ({ registered: false, notes: [] });
    const batch = await db.runReconciliationBatch(settlement, withoutViewingKey);
    expect(batch.settled).toBe(0);
    expect(batch.failed).toBeGreaterThan(0);
    expect(batch.failures).toContainEqual({ reason: 'STRK20 note discovery pending', count: batch.failed });
    const state = await admin.query('select state from starknet.strk20_operations where id = $1', [shield.id]);
    expect(['SUBMITTED', 'SUBMISSION_UNKNOWN']).toContain(state.rows[0].state);
    const entries = await admin.query('select count(*)::int as n from starknet.strk20_ledger_entries where operation_id = $1', [shield.id]);
    expect(entries.rows).toEqual([{ n: 0 }]);
  });

});

test('refuses a private send whose approval would publish the amount', async () => {
  const word = (text: string) => '0x' + Buffer.from(text).toString('hex');
  const approval = (operation: string, amount: string) =>
    ['0x3', '0x11', '0x12', word(operation), '0x13', '0x1', amount, '0x6b302d36', '0x14', '0x15', '0x16', '0x17',
      '0x2', '0x1', '0x2', '0x3', '0x4', '0x5', '0x6', '0x7', '0x8', '0x9'];
  expect(strk20SignatureRevealsAmount(approval('TRANSFER', '0xf4240'))).toBe(true);
  expect(strk20SignatureRevealsAmount(approval('TRANSFER', '0x0'))).toBe(false);
  expect(strk20SignatureRevealsAmount(approval('SHIELD', '0xf4240'))).toBe(false);
  expect(strk20SignatureRevealsAmount(approval('WITHDRAW', '0xf4240'))).toBe(false);
  expect(strk20SignatureRevealsAmount(['0x2', '0x1'])).toBe(false);
  const tx = prepareStrk20Submission({ account: '0x123', nonce: '0x4', bounds, maxGasFee: 1n,
    applyCalldata: ['0x1', '0x2'], proofFacts: facts, proof: 'YWJj', pool });
  const verify = jest.fn(async () => true);
  await expect(authorizeStrk20Invoke(tx, strk20InvokeDigest(tx), approval('TRANSFER', '0xf4240'), verify)).rejects.toThrow('reveals the amount');
  expect(verify).not.toHaveBeenCalled();
  await expect(authorizeStrk20Invoke(tx, strk20InvokeDigest(tx), approval('TRANSFER', '0x0'), verify)).resolves.toBeDefined();
});
