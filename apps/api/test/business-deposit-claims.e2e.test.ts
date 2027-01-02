import { randomUUID } from 'node:crypto';
import { CIRCLE_SEPOLIA_USDC, EVENT_KEYS, STARKNET_SEPOLIA_CHAIN_ID, businessDepositClaimHash, normalizeHex } from '@obiba/starknet-service';
import { startDb, type Harness } from '../../../packages/db/test/harness';
import { StarknetWorkerLoop } from '../../worker/src/starknet-loop';
import { DepositsResolver } from '../src/modules/deposits.resolver';
import { readBusinessActions } from '../src/modules/savings/routing';

jest.setTimeout(180_000);

const USDC = normalizeHex(CIRCLE_SEPOLIA_USDC.address);
const CUSTODY = '0xc0570d7';
const STRANGER = '0x57a46e4';
const ATTACKER = '0xa77ac4e4';
const BIZ = 'a'.repeat(24);
const OTHER_BIZ = 'b'.repeat(24);
const VALID = '0x56414c4944';
const hex = (n: bigint | number) => '0x' + n.toString(16);
const txHash = (n: number) => hex((0xabcdefn << 200n) + BigInt(n));
const req = (uid: string) => ({ identity: { uid, authTime: Math.floor(Date.now() / 1000) } }) as never;
const fails = (run: Promise<unknown>) => run.then(() => 'allowed', (e: { extensions?: { code?: string; field?: string }; message: string }) => e.extensions?.field ?? e.extensions?.code ?? e.message);

let db: Harness;
let head = 1000;
let seq = 0;
const receipts = new Map<string, object>();
const signedBy = new Map<string, string>();

const chain = {
  getBlockNumber: async () => head,
  getEvents: async (f: { fromBlock: number; toBlock: number | string; keys: string[][] }) => [...receipts.values()].flatMap((r) => {
    const receipt = r as { transactionHash: string; blockNumber: number; events: Array<{ fromAddress: string; keys: string[]; data: string[] }> };
    if (receipt.blockNumber < f.fromBlock || (typeof f.toBlock === 'number' && receipt.blockNumber > f.toBlock)) return [];
    return receipt.events.filter((e) => normalizeHex(e.fromAddress) === USDC && normalizeHex(e.keys[2]!) === f.keys[2]![0]).map((e) => ({ ...e, transactionHash: receipt.transactionHash, blockNumber: receipt.blockNumber }));
  }),
  getTransactionReceipt: async (hash: string) => receipts.get(normalizeHex(hash)) ?? null,
  callContract: async (contract: string, entrypoint: string, calldata: string[]) => {
    expect(entrypoint).toBe('is_valid_signature');
    return [signedBy.get(calldata[2]!) === `${normalizeHex(contract)}:${calldata[0]}` ? VALID : '0x0'];
  },
};
const settled: Array<{ businessId: string | null; creditUnits: string }> = [];
const detected: Array<{ depositId: string; businessId: string | null }> = [];

function sign(wallet: string, typedDataJson: string): string[] {
  const { message } = JSON.parse(typedDataJson) as { message: Record<string, string> };
  const digest = businessDepositClaimHash({ chainId: STARKNET_SEPOLIA_CHAIN_ID, depositId: message.deposit_id!, businessId: message.business_id!,
    senderAddress: message.sender!, recipientAddress: message.recipient!, assetAddress: message.asset!, expectedAmountUnits: message.amount_units!,
    expiresAtUnix: Number(message.expires_at) });
  const signature = hex(0xbeef00 + ++seq);
  signedBy.set(signature, `${normalizeHex(wallet)}:${digest}`);
  return [signature];
}

function transfer(from: string, units: bigint, over: { to?: string; token?: string; status?: string } = {}): string {
  const hash = txHash(++seq);
  head += 1;
  receipts.set(hash, { transactionHash: hash, blockNumber: head, blockHash: '0x1', executionStatus: over.status ?? 'SUCCEEDED', finalityStatus: 'ACCEPTED_ON_L2',
    events: [{ fromAddress: over.token ?? USDC, keys: [EVENT_KEYS.Transfer, from, over.to ?? CUSTODY], data: [hex(units), '0x0'] }] });
  return hash;
}

const as = async (uid: string, sql: string, args: unknown[]) => {
  const c = await db.as.app.connect();
  try {
    await c.query('begin');
    await c.query("select set_config('obiba.uid', $1, true)", [uid]);
    return (await c.query(sql, args)).rows;
  } finally { await c.query('rollback'); c.release(); }
};
const denied = /permission denied/;

let api: DepositsResolver;
let loop: StarknetWorkerLoop;
const open = (uid: string, biz: string, amount: string, sender: string) => api.startBusinessStarknetDeposit(req(uid), biz, amount, sender, null);
const confirm = (uid: string, id: string, tx: string, signature: string[]) => api.confirmBusinessStarknetDeposit(req(uid), id, tx, signature);
const settle = async () => {
  await db.admin.query('update ops.deposits set next_check_at = null');
  return loop.settleBusinessDirectDeposits();
};
const stateOf = async (id: string) => (await db.admin.query(
  `select status, coalesce(actual_credited_amount, 0)::text as credited,
     (select details->>'reason' from ops.deposit_events e where e.deposit_id = d.id order by e.id desc limit 1) as reason from ops.deposits d where id = $1`, [id])).rows[0];
const treasury = async (biz: string) => (await db.admin.query('select coalesce(sum(units), 0)::text as units from ops.treasury_deposits where business_id = $1', [biz])).rows[0].units;

beforeAll(async () => {
  db = await startDb();
  for (const uid of ['uid-honest-0001', 'uid-thief-00001', 'uid-viewer-0001']) {
    await db.admin.query("insert into identity.users(uid, display_name, email) values ($1, 'U', $1 || '@example.com')", [uid]);
  }
  for (const [biz, owner, account] of [[BIZ, 'uid-honest-0001', 'u-honest0001.obibajk.near'], [OTHER_BIZ, 'uid-thief-00001', 'u-thief00001.obibajk.near']]) {
    await db.admin.query("insert into chain.accounts(account_id, uid, status) values ($1, $2, 'active')", [account, owner]);
    await db.admin.query("insert into ops.businesses(business_id, owner_uid, owner_account, name, legal_name, category, city, support_email, prefix) values ($1, $2, $3, 'Shop', 'Shop Ltd', 'Services', 'Accra', 'team@example.com', 'KA')", [biz, owner, account]);
    await db.admin.query("insert into ops.business_members(business_id, uid, role, added_by) values ($1, $2, 'admin', $2)", [biz, owner]);
  }
  await db.admin.query("insert into ops.business_members(business_id, uid, role, added_by) values ($1, 'uid-viewer-0001', 'viewer', 'uid-honest-0001')", [BIZ]);
  await db.admin.query(`select ops.record_starknet_funder_status($1, $2, 'starknet-sepolia', 0, 0)`, [CUSTODY, USDC]);
  const starknet = { enabled: true, config: { chainId: STARKNET_SEPOLIA_CHAIN_ID, asset: CIRCLE_SEPOLIA_USDC },
    requireEnabled: () => ({ chain, config: { chainId: STARKNET_SEPOLIA_CHAIN_ID, asset: CIRCLE_SEPOLIA_USDC } }) };
  api = Object.create(DepositsResolver.prototype) as DepositsResolver;
  Object.assign(api, { pool: db.as.app, config: { NEAR_NETWORK: 'testnet' }, starknet, audit: { record: async () => undefined } });
  loop = new StarknetWorkerLoop(db.as.worker, { rpcUrl: 'https://rpc.test', gatewayAddress: '0x1', ledgerAddress: '0x2', vaultAddress: '0x3',
    complianceRegistryAddress: '0x4', workerId: 'w' }, { info: () => undefined, warn: () => undefined, error: () => undefined } as never, undefined, undefined, undefined,
    async (row) => { settled.push(row); }, undefined, undefined, async (row) => { detected.push(row); });
  Object.assign(loop, { chain });
});
afterAll(async () => { await db?.stop(); });
beforeEach(async () => {
  settled.length = 0;
  detected.length = 0;
  await db.admin.query('truncate ops.deposits, ops.claimed_chain_txs, ops.starknet_unmatched_transfers cascade');
  await db.admin.query('delete from ops.chain_scan_cursors');
  head += 50;
  await loop.scanExactDeposits();
});

test('an honest signed deposit is credited once, to the right business, for the exact amount', async () => {
  const d = await open('uid-honest-0001', BIZ, '5000', STRANGER);
  const tx = transfer(STRANGER, 5_000_000_000n);
  await confirm('uid-honest-0001', d.depositId, tx, sign(STRANGER, d.claimTypedDataJson!));
  expect(await treasury(BIZ)).toBe('0');
  expect(await settle()).toBe(1);
  expect(await settle()).toBe(0);
  expect(await stateOf(d.depositId)).toMatchObject({ status: 'CREDITED', credited: '5000000000' });
  expect(await treasury(BIZ)).toBe('5000000000');
  expect(settled).toHaveLength(1);
});

test('attack: ask for 1 dollar without naming a sender', async () => {
  expect(await fails(open('uid-thief-00001', OTHER_BIZ, '1', ''))).toBe('senderAddress');
  expect(await fails(open('uid-thief-00001', OTHER_BIZ, '1', undefined as never))).toBe('senderAddress');
});

test('attack: name the stranger as sender and claim their 5,000 dollars', async () => {
  const d = await open('uid-thief-00001', OTHER_BIZ, '1', STRANGER);
  const tx = transfer(STRANGER, 5_000_000_000n);
  expect(await fails(confirm('uid-thief-00001', d.depositId, tx, sign(ATTACKER, d.claimTypedDataJson!)))).toBe('signature');
  expect(await fails(confirm('uid-thief-00001', d.depositId, tx, []))).toBe('signature');
  expect(await settle()).toBe(0);
  expect(await treasury(OTHER_BIZ)).toBe('0');
});

test('attack: sign for my own wallet but hand in the stranger transaction', async () => {
  const d = await open('uid-thief-00001', OTHER_BIZ, '1', ATTACKER);
  const tx = transfer(STRANGER, 5_000_000_000n);
  await confirm('uid-thief-00001', d.depositId, tx, sign(ATTACKER, d.claimTypedDataJson!));
  expect(await settle()).toBe(0);
  expect(await stateOf(d.depositId)).toMatchObject({ status: 'REVIEW_REQUIRED', credited: '0', reason: 'no_matching_transfer' });
});

test('attack: a signature written straight into the database is still checked by the worker', async () => {
  const d = await open('uid-thief-00001', OTHER_BIZ, '5000', STRANGER);
  const tx = transfer(STRANGER, 5_000_000_000n);
  await db.admin.query("update ops.deposits set status = 'VERIFYING_SETTLEMENT', destination_tx_hash = $2, sender_claim_signature = '{0x1}' where id = $1", [d.depositId, tx]);
  expect(await settle()).toBe(0);
  expect(await stateOf(d.depositId)).toMatchObject({ status: 'REVIEW_REQUIRED', reason: 'invalid_sender_signature' });
  expect(await treasury(OTHER_BIZ)).toBe('0');
});

test('attack: move a genuine signature to another business, amount or deposit', async () => {
  const mine = await open('uid-honest-0001', BIZ, '20', STRANGER);
  const theirs = await open('uid-thief-00001', OTHER_BIZ, '20', STRANGER);
  const tx = transfer(STRANGER, 20_000_000n);
  const signature = sign(STRANGER, mine.claimTypedDataJson!);
  expect(await fails(confirm('uid-thief-00001', theirs.depositId, tx, signature))).toBe('signature');
  await confirm('uid-honest-0001', mine.depositId, tx, signature);
  await db.admin.query('update ops.deposits set expected_amount_out = 1, min_amount_out = 1 where id = $1', [mine.depositId]);
  expect(await settle()).toBe(0);
  expect(await stateOf(mine.depositId)).toMatchObject({ status: 'REVIEW_REQUIRED', reason: 'invalid_sender_signature' });
});

test('attack: send the money to my own address and point the deposit at it', async () => {
  const d = await open('uid-thief-00001', OTHER_BIZ, '10', ATTACKER);
  const tx = transfer(ATTACKER, 10_000_000n, { to: '0xbad' });
  await confirm('uid-thief-00001', d.depositId, tx, sign(ATTACKER, d.claimTypedDataJson!));
  await db.admin.query("update ops.deposits set destination_address = '0xbad', deposit_address = '0xbad' where id = $1", [d.depositId]);
  expect(await settle()).toBe(0);
  expect(await stateOf(d.depositId)).toMatchObject({ status: 'REVIEW_REQUIRED', reason: 'destination_mismatch' });
});

test('attack: a worthless token, a failed transfer and one made before the deposit', async () => {
  const old = transfer(ATTACKER, 10_000_000n);
  for (const [tx, status, reason] of [
    [transfer(ATTACKER, 10_000_000n, { token: '0xfa4e' }), 'REVIEW_REQUIRED', 'no_matching_transfer'],
    [transfer(ATTACKER, 10_000_000n, { status: 'REVERTED' }), 'FAILED', 'transaction_reverted'],
    [old, 'REVIEW_REQUIRED', 'transfer_predates_deposit'],
  ] as const) {
    const d = await open('uid-thief-00001', OTHER_BIZ, '10', ATTACKER);
    await confirm('uid-thief-00001', d.depositId, tx, sign(ATTACKER, d.claimTypedDataJson!));
    expect(await settle()).toBe(0);
    expect(await stateOf(d.depositId)).toMatchObject({ status, reason, credited: '0' });
  }
});

test('attack: one transfer credited twice, in either order and at the same moment', async () => {
  const first = await open('uid-honest-0001', BIZ, '30', STRANGER);
  const second = await open('uid-thief-00001', OTHER_BIZ, '30', STRANGER);
  const tx = transfer(STRANGER, 30_000_000n);
  const padded = '0x' + tx.slice(2).toUpperCase().padStart(64, '0');
  await confirm('uid-honest-0001', first.depositId, tx, sign(STRANGER, first.claimTypedDataJson!));
  await confirm('uid-thief-00001', second.depositId, padded, sign(STRANGER, second.claimTypedDataJson!));
  await db.admin.query('update ops.deposits set next_check_at = null');
  await Promise.all([loop.settleBusinessDirectDeposits(1), loop.settleBusinessDirectDeposits(1)]);
  await settle();
  const rows = [await stateOf(first.depositId), await stateOf(second.depositId)];
  expect(rows.map((r) => r.status).sort()).toEqual(['CREDITED', 'REVIEW_REQUIRED']);
  expect(rows.find((r) => r.status === 'REVIEW_REQUIRED').reason).toBe('chain_tx_already_claimed');
});

test('attack: count a move out of an Obiba account again as a business deposit', async () => {
  const id = randomUUID();
  const address = '0x0b1ba';
  const d = await open('uid-thief-00001', OTHER_BIZ, '40', address);
  await db.admin.query(
    `insert into starknet.accounts(id, owner_uid, account_class, smart_account_address, stark_public_key, asset_contract, gateway_contract, ledger_contract,
       passkey_enabled, can_receive, status, public_balance_units) values ($1, 'uid-viewer-0001', 'PERSONAL', $2, '0x0', $3, '0x66', '0x67', true, true, 'ACTIVE', 0)`,
    [id, '0x' + address.slice(2).padStart(64, '0'), USDC]);
  await confirm('uid-thief-00001', d.depositId, transfer(address, 40_000_000n), sign(address, d.claimTypedDataJson!));
  expect(await settle()).toBe(0);
  expect(await stateOf(d.depositId)).toMatchObject({ status: 'REVIEW_REQUIRED', reason: 'sender_is_obiba_account' });
});

test('a wrong amount goes to review, credits nothing and cannot be claimed again', async () => {
  const d = await open('uid-honest-0001', BIZ, '1', STRANGER);
  const again = await open('uid-honest-0001', BIZ, '5000', STRANGER);
  const tx = transfer(STRANGER, 5_000_000_000n);
  await confirm('uid-honest-0001', d.depositId, tx, sign(STRANGER, d.claimTypedDataJson!));
  expect(await settle()).toBe(0);
  expect(await stateOf(d.depositId)).toMatchObject({ status: 'REVIEW_REQUIRED', credited: '0', reason: 'overpaid_amount_mismatch' });
  await confirm('uid-honest-0001', again.depositId, tx, sign(STRANGER, again.claimTypedDataJson!));
  expect(await settle()).toBe(0);
  expect(await treasury(BIZ)).toBe('0');
});

test('a hash too short to be real is refused before it reaches the database', async () => {
  const d = await open('uid-honest-0001', BIZ, '5', STRANGER);
  expect(await fails(confirm('uid-honest-0001', d.depositId, '0x1', sign(STRANGER, d.claimTypedDataJson!)))).toBe('txHash');
});

test('only people who manage the treasury can open or confirm a deposit', async () => {
  expect(await fails(open('uid-viewer-0001', BIZ, '5', STRANGER))).toBe('businessId');
  const d = await open('uid-honest-0001', BIZ, '5', STRANGER);
  expect(await fails(confirm('uid-thief-00001', d.depositId, txHash(1), ['0x1']))).toBe('depositId');
});

test('stuck deposits do not hold up everyone else', async () => {
  for (let i = 0; i < 3; i += 1) {
    const d = await open('uid-thief-00001', OTHER_BIZ, '1', ATTACKER);
    await confirm('uid-thief-00001', d.depositId, txHash(0x999000 + i), sign(ATTACKER, d.claimTypedDataJson!));
  }
  const good = await open('uid-honest-0001', BIZ, '7', STRANGER);
  await confirm('uid-honest-0001', good.depositId, transfer(STRANGER, 7_000_000n), sign(STRANGER, good.claimTypedDataJson!));
  expect(await loop.settleBusinessDirectDeposits(3)).toBe(0);
  expect(await loop.settleBusinessDirectDeposits(3)).toBe(1);
});

test('the API role cannot credit money or read another business', async () => {
  await expect(as('uid-thief-00001', "select * from ops.credit_verified_starknet_business_deposit($1, '0x1', 1, 1, '0x1', '0x1', '0x1')", [randomUUID()])).rejects.toThrow(denied);
  await expect(as('uid-thief-00001', "select ops.claim_chain_tx('starknet', '0x1', 'deposit', 'x')", [])).rejects.toThrow(denied);
  await expect(as('uid-thief-00001', 'select * from ops.worker_business_member_uids($1)', [BIZ])).rejects.toThrow(denied);
  await expect(as('uid-thief-00001', 'select * from ops.business_member_uids($1)', [BIZ])).rejects.toThrow('BUSINESS_FORBIDDEN');
  expect((await as('uid-honest-0001', 'select * from ops.business_member_uids($1)', [BIZ])).map((r) => r.uid).sort()).toEqual(['uid-honest-0001', 'uid-viewer-0001']);
  await expect(as('', 'select * from ops.business_member_uids($1)', [BIZ])).rejects.toThrow('BUSINESS_FORBIDDEN');
});

test('the API role can still read personal money tables, and learns real business permissions', async () => {
  const c = await db.as.app.connect();
  try {
    await c.query('begin');
    await c.query("select set_config('obiba.uid', 'uid-viewer-0001', true)");
    for (const table of ['deposits', 'treasury_deposits', 'network_treasury_deposits', 'network_draws', 'business_privacy_transitions', 'treasury_external_payouts']) {
      await expect(c.query(`select * from ops.${table}`)).resolves.toBeDefined();
    }
  } finally { await c.query('rollback'); c.release(); }
  expect(await readBusinessActions(db.as.app, 'uid-viewer-0001', BIZ)).toEqual(expect.arrayContaining(['business.view']));
  expect(await readBusinessActions(db.as.app, 'uid-viewer-0001', BIZ)).not.toContain('treasury.manage');
  expect(await readBusinessActions(db.as.app, 'uid-honest-0001', BIZ)).toContain('treasury.manage');
  expect(await readBusinessActions(db.as.app, 'uid-thief-00001', BIZ)).toEqual([]);
});

const manual = (uid: string, biz: string, amount: string, id: string = randomUUID()) => api.startBusinessAddressDeposit(req(uid), biz, amount, id);
const unmatched = async () => (await db.admin.query('select tx_hash, units::text as units from ops.starknet_unmatched_transfers')).rows;

test('an exact amount sent from any wallet or exchange reaches the right business once', async () => {
  const mine = await manual('uid-honest-0001', BIZ, '25');
  const other = await manual('uid-thief-00001', OTHER_BIZ, '25');
  expect(mine.depositAddress).toBe(CUSTODY);
  expect(mine.claimTypedDataJson).toBeNull();
  expect(mine.amountIn).toMatch(/^2500\d{4}$/);
  expect(mine.amountIn).not.toBe('25000000');
  expect(mine.amountIn).not.toBe(other.amountIn);
  transfer(STRANGER, BigInt(mine.amountIn));
  expect(await loop.scanExactDeposits()).toBe(1);
  expect(await loop.scanExactDeposits()).toBe(0);
  expect(await stateOf(mine.depositId)).toMatchObject({ status: 'CREDITED', credited: mine.amountIn });
  expect(await stateOf(other.depositId)).toMatchObject({ status: 'AWAITING_DEPOSIT', credited: '0' });
  expect(await treasury(BIZ)).toBe(mine.amountIn);
  expect(settled).toEqual([expect.objectContaining({ businessId: BIZ, creditUnits: mine.amountIn })]);
  transfer(STRANGER, BigInt(mine.amountIn));
  expect(await loop.scanExactDeposits()).toBe(0);
  expect(await unmatched()).toHaveLength(1);
});

test('an exact deposit shows as received before its block closes, and is credited only once it is final', async () => {
  const mine = await manual('uid-honest-0001', BIZ, '25');
  await loop.scanExactDeposits();
  await db.admin.query("update ops.deposits set created_at = now() - interval '20 minutes' where id = $1", [mine.depositId]);
  transfer(STRANGER, BigInt(mine.amountIn));
  head -= 1;
  expect(await loop.scanExactDeposits()).toBe(0);
  expect(await loop.scanExactDeposits()).toBe(0);
  expect(await stateOf(mine.depositId)).toMatchObject({ status: 'DETECTED', credited: '0' });
  expect(await treasury(BIZ)).toBe('0');
  expect(detected).toEqual([expect.objectContaining({ depositId: mine.depositId, businessId: BIZ })]);
  const [shown] = await as('uid-viewer-0001', 'select * from ops.incoming_business_starknet_deposits($1, 5)', [BIZ]);
  expect(shown).toMatchObject({ status: 'PENDING', amount_units: mine.amountIn });
  expect(Date.now() - new Date(shown.detected_at).getTime()).toBeLessThan(60_000);
  expect(await as('uid-thief-00001', 'select * from ops.incoming_business_starknet_deposits($1, 5)', [BIZ])).toEqual([]);
  await expect(as('uid-thief-00001', 'select * from ops.detect_exact_starknet_deposit($1, $2, 1, 1)', ['0x1', '0x2'])).rejects.toThrow(denied);
  head += 1;
  expect(await loop.scanExactDeposits()).toBe(1);
  expect(await stateOf(mine.depositId)).toMatchObject({ status: 'CREDITED', credited: mine.amountIn });
  expect(await treasury(BIZ)).toBe(mine.amountIn);
  const feed = async () => (await as('uid-viewer-0001', 'select * from ops.incoming_business_starknet_deposits($1, 5)', [BIZ]))[0].status;
  expect(await feed()).toBe('PENDING');
  await db.admin.query('select bridge.complete_treasury_deposit($1, $2)', [mine.depositId, randomUUID()]);
  expect(await feed()).toBe('COMPLETED');
});

test('a received deposit that never becomes final goes back to waiting and can still be paid', async () => {
  const mine = await manual('uid-honest-0001', BIZ, '25');
  await loop.scanExactDeposits();
  const dropped = transfer(STRANGER, BigInt(mine.amountIn));
  head -= 1;
  await loop.scanExactDeposits();
  receipts.delete(dropped);
  await db.admin.query("update ops.deposits set updated_at = now() - interval '31 minutes' where id = $1", [mine.depositId]);
  await settle();
  expect(await stateOf(mine.depositId)).toMatchObject({ status: 'AWAITING_DEPOSIT', credited: '0' });
  transfer(STRANGER, BigInt(mine.amountIn));
  expect(await loop.scanExactDeposits()).toBe(1);
  expect(await treasury(BIZ)).toBe(mine.amountIn);
});

test('the same request returns the same exact amount, and only managers can ask for one', async () => {
  const id = randomUUID();
  const first = await manual('uid-honest-0001', BIZ, '10.50', id);
  expect((await manual('uid-honest-0001', BIZ, '10.50', id)).depositId).toBe(first.depositId);
  expect(await fails(manual('uid-viewer-0001', BIZ, '10'))).toBe('businessId');
  expect(await fails(manual('uid-thief-00001', BIZ, '10'))).toBe('businessId');
  for (const bad of ['0', '-1', '1.234', '1e5', '', '100001']) expect(await fails(manual('uid-honest-0001', BIZ, bad))).not.toBe('allowed');
  for (let i = 0; i < 9; i += 1) await manual('uid-honest-0001', BIZ, '10');
  expect(await fails(manual('uid-honest-0001', BIZ, '10'))).toBe('RATE_LIMITED');
});

test('a wrong amount is kept for review and never credited to anyone', async () => {
  const mine = await manual('uid-honest-0001', BIZ, '25');
  const tx = transfer(STRANGER, 25_000_000n);
  expect(await loop.scanExactDeposits()).toBe(0);
  expect(await stateOf(mine.depositId)).toMatchObject({ status: 'AWAITING_DEPOSIT', credited: '0' });
  expect(await unmatched()).toEqual([{ tx_hash: expect.stringContaining(tx.slice(2)), units: '25000000' }]);
});

test('a late exact send is still credited, but not after the amount is released', async () => {
  const late = await manual('uid-honest-0001', BIZ, '30');
  await db.admin.query("update ops.deposits set deadline = now() - interval '1 hour' where id = $1", [late.depositId]);
  await loop.settleBusinessDirectDeposits();
  expect(await stateOf(late.depositId)).toMatchObject({ status: 'EXPIRED' });
  transfer(STRANGER, BigInt(late.amountIn));
  expect(await loop.scanExactDeposits()).toBe(1);
  const old = await manual('uid-honest-0001', BIZ, '30');
  await db.admin.query("update ops.deposits set status = 'EXPIRED', created_at = now() - interval '9 days' where id = $1", [old.depositId]);
  transfer(STRANGER, BigInt(old.amountIn));
  expect(await loop.scanExactDeposits()).toBe(0);
});

test('an exact amount cannot take money from an Obiba account, an earlier transfer or another claim', async () => {
  const early = transfer(STRANGER, 40_001_234n);
  await db.admin.query("update ops.chain_scan_cursors set cursor = $1", [String(head)]);
  const d = await manual('uid-thief-00001', OTHER_BIZ, '40');
  await db.admin.query("update ops.deposits set expected_amount_out = 40001234, min_amount_out = 40001234 where id = $1", [d.depositId]);
  expect(await loop.scanExactDeposits()).toBe(0);
  expect(await stateOf(d.depositId)).toMatchObject({ status: 'AWAITING_DEPOSIT', credited: '0' });
  expect(early).toBeTruthy();

  const signed = await open('uid-honest-0001', BIZ, '40.001234', STRANGER);
  const tx = transfer(STRANGER, 40_001_234n);
  await confirm('uid-honest-0001', signed.depositId, tx, sign(STRANGER, signed.claimTypedDataJson!));
  expect(await settle()).toBe(1);
  expect(await loop.scanExactDeposits()).toBe(0);
  expect(await treasury(OTHER_BIZ)).toBe('0');
});

test('the scanner catches up after downtime and stops offering the address while it is behind', async () => {
  const d = await manual('uid-honest-0001', BIZ, '15');
  transfer(STRANGER, BigInt(d.amountIn));
  head += 600;
  let credited = 0;
  for (let i = 0; i < 4; i += 1) credited += await loop.scanExactDeposits();
  expect(credited).toBe(1);
  await db.admin.query("update ops.chain_scan_cursors set heartbeat_at = now() - interval '10 minutes'");
  expect(await fails(manual('uid-honest-0001', BIZ, '15'))).toBe('SERVICE_PAUSED');
});
