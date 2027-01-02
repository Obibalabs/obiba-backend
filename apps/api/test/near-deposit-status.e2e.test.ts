import { withUserTx } from '@obiba/db';
import { MAINNET_ORIGINS } from '@obiba/intents';
import { startDb, type Harness } from '../../../packages/db/test/harness';
import { NearDepositSource, QUOTED_DELAYED_AFTER_MS, QuotedDepositSource, quotedOutcome } from '../src/modules/incoming/sources';
import { PersonalAccountsService } from '../src/modules/personal-accounts.service';

let db: Harness;
let seq = 0;
const SUFFIX = '.obibajk.near';
const TOKEN = '17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1';
const watched: string[] = [];
const origins = new Map(MAINNET_ORIGINS.map((o) => [o.key, o]));
const config = { NEAR_NETWORK: 'mainnet', ACCOUNT_SUFFIX: SUFFIX } as never;
let near: NearDepositSource;
let quoted: QuotedDepositSource;
let service: PersonalAccountsService;

beforeAll(async () => {
  db = await startDb();
  await db.admin.query("select ops.use_network('mainnet')");
  near = new NearDepositSource(db.as.app, { network: 'near', networkName: 'NEAR', ownSuffix: SUFFIX }, (uid) => watched.push(uid));
  quoted = new QuotedDepositSource(db.as.app, origins);
  service = new PersonalAccountsService(db.as.app, config, { record: async () => undefined } as never);
}, 240_000);
afterAll(async () => { await db?.stop(); });

const asUser = (uid: string, sql: string, params: unknown[]) => withUserTx(db.as.app, uid, (c) => c.query(sql, params));

async function person() {
  seq += 1;
  const uid = `uid-near-deposit-${seq}`;
  const acct = `near-deposit-${seq}${SUFFIX}`;
  await db.admin.query("insert into identity.users(uid, display_name, email, account_name) values ($1, 'Ama', $1 || '@example.com', $2)", [uid, `near-deposit-${seq}`]);
  await db.admin.query("insert into chain.accounts(account_id, uid, status) values ($1, $2, 'active')", [acct, uid]);
  const listed = await service.listAccounts(uid);
  const account = listed.accounts.find((a) => a.accountType === 'PUBLIC')!.id;
  return { uid, acct, account, scope: { uid, kind: 'PERSONAL' as const, account, privacy: 'public' as const } };
}

async function arrive(to: string, from: string, amount = '20000000') {
  const ours = (await db.admin.query('select 1 from chain.accounts where account_id = $1', [from])).rowCount === 1;
  seq += 1;
  const receipt = `rcpt${seq}`.padEnd(44, 'A');
  const tx = `tx${seq}`.padEnd(44, 'B');
  await db.as.indexer.query(
    `insert into chain.events(receipt_id, log_index, block_height, kind, token, from_account, to_account, amount, tx_hash, raw)
     values ($1, 0, 10, 'ft_transfer', $2, $3, $4, $5, $6, '{}')`, [receipt, TOKEN, from, to, amount, tx]);
  const ids = [];
  for (const [kind, ref] of [['WALLET', `wallet:${to}`], ours ? ['WALLET', `wallet:${from}`] : ['EXTERNAL', `external:${from}`]]) {
    ids.push((await db.as.indexer.query("select ledger.ensure_account('REAL', $1, $2, 'USDC') as id", [kind, ref])).rows[0].id);
  }
  await db.as.indexer.query("select ledger.post_real_journal($1, 'chain_transfer', $2::jsonb, $3::jsonb)", [
    `evt:${receipt}:0`,
    JSON.stringify([{ account_id: ids[0], amount, currency: 'USDC' }, { account_id: ids[1], amount: `-${amount}`, currency: 'USDC' }]),
    JSON.stringify({ token: TOKEN, receipt_id: receipt, log_index: 0 }),
  ]);
  return tx;
}

async function open(p: Awaited<ReturnType<typeof person>>, status: string, origin = 'USDC_STELLAR') {
  seq += 1;
  const o = origins.get(origin)!;
  const { rows } = await db.admin.query<{ id: string }>(
    `insert into ops.deposits(uid, account_id, origin_asset, deposit_address, deposit_memo, amount_in, min_amount_out, quote, status, privacy_mode,
       source_network, source_asset, token_decimals, destination_network, destination_address, tx_hashes, deadline)
     values ($1, $2, $3, $4, $5, '100000000', 9900000, '{}', $6, 'public', $7, $8, $9, 'near', $2, $10, now() + interval '1 hour') returning id`,
    [p.uid, p.acct, o.key, `GADDRESS${seq}`, String(seq), status, o.network, o.assetId, o.decimals, JSON.stringify({ origin: status === 'AWAITING_DEPOSIT' ? [] : ['a'.repeat(64)], near: [] })]);
  return rows[0]!.id;
}

test('money sent straight to the NEAR address shows as added and in the Public balance', async () => {
  const p = await person();
  expect(await near.read(p.scope)).toEqual({ watching: [{ chain: 'near', network: 'near', live: true }], deposits: [] });
  expect(watched).toContain(p.uid);
  const tx = await arrive(p.acct, 'exchange.near');
  expect((await near.read(p.scope)).deposits).toMatchObject([{ amount: '20000000', assetSymbol: 'USDC', txHash: tx, phase: 'SUCCESSFUL', creditsTo: 'PUBLIC' }]);
  const overview = await service.unifiedOverview(p.uid);
  expect(overview.accounts.find((a) => a.id === p.account)!.balance!.available).toBe('20000000');
});

test('a deposit is listed once, with its transaction, and so is its statement line', async () => {
  const p = await person();
  const tx = await arrive(p.acct, 'exchange.near');
  const overview = await service.unifiedOverview(p.uid);
  expect(overview.transactions).toMatchObject([{ kind: 'DEPOSIT', direction: 'IN', status: 'COMPLETED', amount: '20000000', txHash: tx, network: 'near' }]);
  const st = await asUser(p.uid, "select ledger.public_account_statement($1, now() - interval '1 day', now() + interval '1 day', 50) as s", [p.account]);
  expect(st.rows[0].s).toMatchObject({ opening: '0', closing: '20000000', rows: [{ kind: 'DEPOSIT', units: '20000000' }] });
});

test('a payment between two people leaves one and reaches the other, and no money is made', async () => {
  const a = await person();
  const b = await person();
  await arrive(a.acct, 'exchange.near');
  await arrive(b.acct, a.acct, '5000000');
  const [va, vb] = [await service.unifiedOverview(a.uid), await service.unifiedOverview(b.uid)];
  const units = (v: typeof va) => v.accounts.filter((x) => x.accountType === 'PUBLIC').map((x) => x.balance!.available);
  expect([units(va), units(vb)]).toEqual([['15000000'], ['5000000']]);
  expect(va.transactions.map((t) => t.kind)).toEqual(['PERSONAL_PAYMENT_SENT', 'DEPOSIT']);
  expect(vb.transactions).toMatchObject([{ kind: 'PERSONAL_PAYMENT_RECEIVED', counterpartyLabel: 'Ama' }]);
});

test('money on its way out is held, cannot be spent twice, and comes back if the payment fails', async () => {
  const p = await person();
  await arrive(p.acct, 'exchange.near');
  const wallet = (await db.admin.query("select id from ledger.accounts where ref = $1", [`wallet:${p.acct}`])).rows[0].id;
  const hold = (ref: string, units: string) => asUser(p.uid, "select ledger.place_hold($1, $2, $3, now() + interval '10 minutes')", [ref, wallet, units]);
  await hold('op:first', '15000000');
  const during = (await service.unifiedOverview(p.uid)).accounts.find((a) => a.id === p.account)!;
  expect(during.balance).toMatchObject({ available: '5000000', held: '15000000' });
  await expect(hold('op:second', '6000000')).rejects.toMatchObject({ code: '23514' });
  await db.as.indexer.query("select ledger.close_hold('op:first', 'RELEASED')");
  expect((await service.unifiedOverview(p.uid)).accounts.find((a) => a.id === p.account)!.balance).toMatchObject({ available: '20000000', held: '0' });
});

test('only a transfer seen on the network can change the balance', async () => {
  const p = await person();
  await arrive(p.acct, 'exchange.near');
  await expect(db.admin.query(
    `select ledger.post_journal_internal('REAL', 'fake:1', 'DEPOSIT', jsonb_build_array(
       jsonb_build_object('account_id', ledger.ensure_account('REAL', 'WALLET', $1, 'USDC'), 'amount', '5', 'currency', 'USDC'),
       jsonb_build_object('account_id', ledger.ensure_account('REAL', 'EXTERNAL', 'external:x', 'USDC'), 'amount', '-5', 'currency', 'USDC')), '{}')`, [`wallet:${p.acct}`])).rejects.toThrow('WALLET_FOLLOWS_CHAIN');
  const direct = await asUser(p.uid, 'select * from ops.receive_context($1, $2)', ['PERSONAL', p.account]);
  expect(direct.rows[0].credits_account_id).toBe(p.account);
  const view = (await service.listAccounts(p.uid));
  expect(view.accounts.find((a) => a.id === p.account)!.capabilities).toContain('wallet_backed');
  expect(view.limits).toMatchObject({ maxPublic: 1, canCreatePublic: false });
});

test('a deposit from another network moves from processing to added and is listed once', async () => {
  const p = await person();
  const id = await open(p, 'CONVERTING');
  const phase = async () => (await quoted.read(p.scope)).deposits.map((d) => d.phase);
  expect(await phase()).toEqual(['PROCESSING']);
  await arrive(p.acct, 'intents.near', '9950000');
  const ref = (await db.admin.query("select op_ref, source->>'receipt_id' as receipt from ledger.journals where kind = 'chain_transfer' order by id desc limit 1")).rows[0];
  const tx = (await db.admin.query('select tx_hash from chain.events where receipt_id = $1', [ref.receipt])).rows[0].tx_hash;
  const settle = () => db.admin.query(
    `insert into ops.deposit_settlements(deposit_id, uid, destination_network, destination_asset, destination_token, recipient, amount, tx_hash, receipt_id, log_index, block_height, journal_op_ref)
     values ($1, $2, 'near', 'usdc', $3, $4, 9950000, $5, $6, 0, 10, $7)`, [id, p.uid, TOKEN, p.acct, tx, ref.receipt, ref.op_ref]);
  await settle();
  await expect(settle()).rejects.toMatchObject({ code: '23505' });
  await db.admin.query("update ops.deposits set status = 'CREDITED', destination_chain = 'near', credited_event = '{\"amount\":\"9950000\"}', tx_hashes = $2 where id = $1", [id, JSON.stringify({ origin: [], near: [tx] })]);
  expect(await phase()).toEqual(['SUCCESSFUL']);
  expect((await near.read(p.scope)).deposits).toEqual([]);
  const overview = await service.unifiedOverview(p.uid);
  expect(overview.transactions).toMatchObject([{ kind: 'DEPOSIT', amount: '9950000', txHash: tx }]);
  expect(overview.accounts.find((a) => a.id === p.account)!.balance!.available).toBe('9950000');
});

test('every stage has an outcome a person can be shown', () => {
  for (const s of ['AWAITING_DEPOSIT', 'DETECTED', 'CONVERTING', 'VERIFYING_SETTLEMENT']) expect(quotedOutcome(s)).toEqual({ state: 'OPEN' });
  expect(quotedOutcome('CREDITED')).toEqual({ state: 'CREDITED' });
  expect(quotedOutcome('REFUNDED')).toEqual({ state: 'FAILED', reason: 'RETURNED' });
  expect(quotedOutcome('INCOMPLETE')).toMatchObject({ held: true, reason: 'INCOMPLETE' });
  expect(QUOTED_DELAYED_AFTER_MS).toBe(600_000);
});

test('on testnet the custodial record is left as it was', async () => {
  const c = await db.admin.connect();
  try {
    await c.query('begin');
    await c.query("update ops.deployment set network = 'testnet'");
    await c.query("insert into identity.users(uid, display_name, email, account_name) values ('uid-testnet-1', 'Ama', 'tn@example.com', 'testnet-one')");
    await c.query("insert into chain.accounts(account_id, uid, status) values ('testnet-one.obibajk.near', 'uid-testnet-1', 'active')");
    await c.query(`insert into identity.personal_accounts(uid, account_type, slot, label, status, network, network_name, asset, asset_decimals, wallet_address, ledger_ref)
      values ('uid-testnet-1', 'PUBLIC', 1, 'Public Personal 1', 'ACTIVE', 'stellar-testnet', 'Stellar', 'USDC', 6, 'testnet-one.obibajk.near', 'testnet-one.obibajk.near')`);
    expect((await c.query("select ledger_ref, network from identity.personal_accounts where uid = 'uid-testnet-1'")).rows).toEqual([{ ledger_ref: 'testnet-one.obibajk.near', network: 'stellar-testnet' }]);
  } finally {
    await c.query('rollback');
    c.release();
  }
});
