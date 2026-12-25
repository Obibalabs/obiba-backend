import { randomUUID } from 'node:crypto';
import pino from 'pino';
import { withUserTx } from '@obiba/db';
import { DepositRouteRegistry, incomingDepositPhase, type DepositRouteAdapter, type InboundVerification } from '@obiba/intents';
import {
  CIRCLE_SEPOLIA_USDC, EVENT_KEYS, PgStarknetStore, STARKNET_SEPOLIA_CHAIN_ID, StarknetDepositTracking, depositScanner, splitU256,
  type StarknetDeploymentConfig, type StarknetEmittedEvent, type StarknetTxReceipt,
} from '@obiba/starknet-service';
import { startDb, type Harness } from '../../../packages/db/test/harness';
import { DepositRouteRunner } from '../src/deposit-routes';

const log = pino({ level: 'silent' });
const CUSTODY = 'GDEPOSITCUSTODY';
const ISSUER = 'GISSUER';
const ASSET = `USDC:${ISSUER}`;
const ada = 'uid-ada-000001';
const ben = 'uid-ben-000001';
let db: Harness;
let accounts: Record<string, string>;
const events: Array<{ uid: string; kind: string; id: string; status: string }> = [];
const publisher = {
  publish: async (channel: string, message: string) => {
    events.push({ uid: channel.replace('user:', ''), ...JSON.parse(message) });
  },
};

const asUser = async <T extends object>(uid: string, sql: string, params: unknown[]): Promise<T[]> =>
  withUserTx(db.as.app, uid, async (c) => (await c.query(sql, params)).rows as T[]);

beforeAll(async () => {
  db = await startDb();
  accounts = {};
  for (const [uid, phone] of [[ada, '+233244000011'], [ben, '+233244000012']] as const) {
    await db.admin.query("insert into identity.users(uid, display_name, phone_e164, email) values ($1, 'Test', $2, $3)", [uid, phone, `${uid}@example.com`]);
    const id = randomUUID();
    await db.admin.query(
      `insert into identity.personal_accounts(id, uid, account_type, slot, label, status, network, network_name, asset, asset_decimals, ledger_ref)
       values ($1::uuid, $2, 'PUBLIC', 1, 'Everyday', 'ACTIVE', 'stellar-testnet', 'Stellar', 'USDC', 6, 'pa:' || $1::text)`, [id, uid]);
    accounts[uid] = id;
  }
}, 240_000);

afterAll(async () => {
  await db?.stop();
});

beforeEach(() => {
  events.length = 0;
});

describe('deposits to a shared address with a reference', () => {
  const chain: Array<{ txHash: string; reference: string | null; amount: bigint | null }> = [];
  const verified = new Map<string, InboundVerification>();
  let reachable = true;
  let scans = true;
  const adapter: DepositRouteAdapter = {
    spec: {
      adapter: 'stellar_memo', chain: 'stellar', network: 'stellar-testnet', networkName: 'Stellar Testnet', chainId: null,
      asset: { id: ASSET, symbol: 'USDC', issuer: ISSUER, decimals: 7 }, destination: CUSTODY, attribution: 'MEMO', referenceType: 'id',
      minUnits: 1_000_000n, confirmations: 1, accountKinds: ['PERSONAL', 'BUSINESS'], privacy: 'public', scanner: 'stellar_memo:test',
    },
    checkNetwork: async () => reachable,
    scan: async (cursor) => {
      if (!scans) throw new Error('horizon_503');
      const from = Number(cursor ?? 0);
      return { items: chain.slice(from).map((c) => ({ txHash: c.txHash, logIndex: 0, reference: c.reference, referenceType: 'id', amount: c.amount })), cursor: String(chain.length) };
    },
    verify: async (txHash) => verified.get(txHash) ?? { ok: false, final: false, reason: 'rpc' },
  };
  const routes = new DepositRouteRegistry();
  routes.register(adapter);
  const runner = () => new DepositRouteRunner(db.as.worker, routes, log, { paused: async () => false, publisher });
  const memos: Record<string, string> = {};
  const incoming = (uid: string, account = accounts[uid]!) =>
    asUser<{ state: string; reason: string | null; amount: string | null; tx_hash: string }>(uid, "select * from ops.incoming_route_deposits('PERSONAL', $1, 10)", [account]);
  const balance = async (uid: string) =>
    (await db.admin.query<{ posted: string }>(
      "select coalesce(sum(b.posted), 0)::text as posted from ledger.accounts a join ledger.balances b on b.account_id = a.id where a.ref = 'pa:' || $1", [accounts[uid]])).rows[0]!.posted;
  const paid = (amount: bigint, reference: string): InboundVerification => ({ ok: true, amount, assetId: ASSET, issuer: ISSUER, reference, referenceType: 'id', ledger: 10n, source: 'GSENDER' });
  const hash = (n: number) => n.toString(16).padStart(64, '0');

  beforeAll(async () => {
    for (const uid of [ada, ben]) {
      const rows = await asUser<{ reference: string }>(uid,
        "select reference from ops.ensure_deposit_route('PERSONAL', $1, 'stellar_memo', 'stellar', 'stellar-testnet', null, $2, 'USDC', $3, 7, $4, 'MEMO', 'id', 1000000, 1)",
        [accounts[uid], ASSET, ISSUER, CUSTODY]);
      memos[uid] = rows[0]!.reference;
    }
  });

  test('announces a deposit before it is verified, then credits only its owner once', async () => {
    chain.push({ txHash: hash(1), reference: memos[ada]!, amount: 25_000_000n });
    await runner().run();
    expect(events).toEqual([{ uid: ada, kind: 'deposit', id: expect.any(String), status: 'DETECTED' }]);
    expect(await incoming(ada)).toMatchObject([{ state: 'DETECTED', amount: '25000000' }]);
    expect(await incoming(ben)).toEqual([]);
    expect(await incoming(ben, accounts[ada]!)).toEqual([]);
    expect(await balance(ada)).toBe('0');

    verified.set(hash(1), paid(25_000_000n, memos[ada]!));
    await runner().run();
    expect(await incoming(ada)).toMatchObject([{ state: 'CREDITED' }]);
    expect(events.slice(1).map((e) => `${e.kind}:${e.status}`)).toEqual(['deposit:CREDITED', 'balance:CREDITED']);
    expect(await balance(ada)).toBe('2500000');

    chain.push(chain[0]!);
    await runner().run();
    await runner().run();
    expect(await balance(ada)).toBe('2500000');
    expect(await balance(ben)).toBe('0');
    expect(events.filter((e) => e.status === 'DETECTED')).toHaveLength(1);
  });

  test('credits the verified amount and reference, not what the scan claimed', async () => {
    chain.push({ txHash: hash(2), reference: memos[ada]!, amount: 990_000_000n });
    await runner().run();
    verified.set(hash(2), paid(10_000_000n, memos[ben]!));
    await runner().run();
    expect(await balance(ada)).toBe('2500000');
    expect(await balance(ben)).toBe('1000000');
    expect(await incoming(ben)).toMatchObject([{ state: 'CREDITED', amount: '10000000' }]);
  });

  test('tells the owner about an unsupported asset and an amount below the minimum', async () => {
    chain.push({ txHash: hash(3), reference: memos[ben]!, amount: null }, { txHash: hash(4), reference: memos[ben]!, amount: 5n });
    verified.set(hash(3), { ok: false, final: true, reason: 'wrong_asset' });
    verified.set(hash(4), paid(5n, memos[ben]!));
    await runner().run();
    await runner().run();
    const rows = await incoming(ben);
    expect(rows.find((r) => r.tx_hash === hash(3))).toMatchObject({ state: 'REJECTED', reason: 'wrong_asset' });
    expect(rows.find((r) => r.tx_hash === hash(4))).toMatchObject({ state: 'UNATTRIBUTED', reason: 'below_minimum' });
    expect(events.filter((e) => e.uid === ben).map((e) => e.status)).toEqual(expect.arrayContaining(['REJECTED', 'UNATTRIBUTED']));
    expect(await balance(ben)).toBe('1000000');
  });

  test('keeps a detected deposit open through an outage and credits it afterwards', async () => {
    chain.push({ txHash: hash(5), reference: memos[ada]!, amount: 10_000_000n });
    await runner().run();
    scans = false;
    await runner().run();
    expect(await incoming(ada)).toMatchObject([{ state: 'DETECTED', reason: 'rpc' }, { state: 'CREDITED' }]);
    const live = await asUser<{ ok: boolean }>(ada, "select ops.deposit_route_live('stellar_memo:test', 180) as ok", []);
    expect(live[0]!.ok).toBe(false);
    scans = true;
    verified.set(hash(5), paid(10_000_000n, memos[ada]!));
    await db.admin.query('update ops.chain_inbound_transfers set next_attempt_at = now() where tx_hash = $1', [hash(5)]);
    await runner().run();
    expect(await balance(ada)).toBe('3500000');
  });

  test('does not settle against the wrong network', async () => {
    chain.push({ txHash: hash(6), reference: memos[ada]!, amount: 10_000_000n });
    await runner().run();
    verified.set(hash(6), paid(10_000_000n, memos[ada]!));
    reachable = false;
    await runner().run();
    expect(await balance(ada)).toBe('3500000');
    reachable = true;
    await runner().run();
    expect(await balance(ada)).toBe('4500000');
  });
});

describe('deposits to a personal account address', () => {
  const config: StarknetDeploymentConfig = {
    chainId: STARKNET_SEPOLIA_CHAIN_ID, rpcUrl: 'https://starknet.invalid', asset: CIRCLE_SEPOLIA_USDC,
    gatewayAddress: '0x1001', ledgerAddress: '0x1002', vaultAddress: '0x1003', complianceRegistryAddress: '0x1004',
    personalAccountClassHash: '0x2001', businessAccountClassHash: '0x2002', requireLockedLedger: true,
  };
  const address = '0x11301';
  const wallet = '0x555';
  let accountId: string;
  let now = new Date();
  let head = 100;
  let units = 0n;
  let failing = false;
  let emitted: StarknetEmittedEvent[] = [];
  const receipts = new Map<string, StarknetTxReceipt>();
  const chain = {
    getChainId: async () => config.chainId,
    getBlockNumber: async () => {
      if (failing) throw new Error('rpc down');
      return head;
    },
    getEvents: async () => emitted,
    getTransactionReceipt: async (tx: string) => receipts.get(tx) ?? null,
    callContractAt: async () => splitU256(units),
  };
  const seen: string[] = [];
  const settled: string[] = [];
  const tracker = () => new StarknetDepositTracking(db.as.worker, new PgStarknetStore(db.as.worker), chain, config, 0, () => now,
    async (s) => { settled.push(`${s.txHash}:${s.status}`); }, async (d) => { seen.push(d.ownerUid); });
  const transfer = (tx: string, amount: bigint, to = address) => ({ fromAddress: config.asset.address, keys: [EVENT_KEYS.Transfer!, wallet, to], data: splitU256(amount), transactionHash: tx, blockNumber: head + 1, eventIndex: 0 });
  const land = (tx: string, amount: bigint, over: Partial<StarknetTxReceipt> = {}) => receipts.set(tx, {
    transactionHash: tx, blockNumber: head, blockHash: '0xabc', finalityStatus: 'ACCEPTED_ON_L2', executionStatus: 'SUCCEEDED',
    events: [{ fromAddress: config.asset.address, keys: [EVENT_KEYS.Transfer!, wallet, address], data: splitU256(amount) }], ...over });
  const incoming = (uid = ada) => asUser<{ status: string; failure_code: string | null; destination: string; savings_state: string | null; detected_at: Date }>(uid,
    'select * from starknet.incoming_deposits($1, 10)', [accountId]);
  const booked = async (ref: string) => (await db.admin.query<{ p: string }>(
    'select coalesce(sum(b.posted), 0)::text as p from ledger.accounts a join ledger.balances b on b.account_id = a.id where a.ref = $1', [`${ref}:${accountId}`])).rows[0]!.p;
  const later = (seconds: number) => {
    now = new Date(now.getTime() + seconds * 1000);
  };

  beforeAll(async () => {
    now = new Date(Date.now() + 1_000);
    accountId = randomUUID();
    await db.admin.query(
      `insert into starknet.accounts (id, owner_uid, account_class, smart_account_address, stark_public_key, asset_contract, gateway_contract, ledger_contract)
       values ($1, $2, 'PERSONAL', $3, '0x0', $4, $5, $6)`,
      [accountId, ada, address, config.asset.address, config.gatewayAddress, config.ledgerAddress]);
  });

  test('shows a transfer before its block is final and credits it after verification', async () => {
    emitted = [transfer('0xa1', 2_000_000n)];
    expect(await tracker().scanIncoming()).toBe(1);
    expect(await tracker().scanIncoming()).toBe(0);
    expect(seen).toEqual([ada]);
    expect(await incoming()).toMatchObject([{ status: 'SUBMITTED', destination: 'PUBLIC' }]);
    expect(await incoming(ben)).toEqual([]);
    receipts.set('0xa1', { transactionHash: '0xa1', blockNumber: null, finalityStatus: 'PRE_CONFIRMED', executionStatus: 'SUCCEEDED', events: [] });
    later(2);
    await tracker().runPending();
    expect(await incoming()).toMatchObject([{ status: 'PENDING' }]);
    expect(await booked('starknet')).toBe('0');
    head += 1;
    units = 2_000_000n;
    land('0xa1', 2_000_000n);
    later(10);
    await tracker().runPending();
    expect(await incoming()).toMatchObject([{ status: 'COMPLETED' }]);
    expect(await booked('starknet')).toBe('2000000');
    await tracker().recoverMissed();
    later(100);
    await tracker().runPending();
    expect(await booked('starknet')).toBe('2000000');
    expect(settled).toEqual(['0xa1:COMPLETED']);
  });

  test('ignores tokens sent to someone else and reports a failed transaction', async () => {
    emitted = [transfer('0xb1', 5n, '0x999'), transfer('0xb2', 7_000_000n)];
    expect(await tracker().scanIncoming()).toBe(1);
    land('0xb2', 7_000_000n, { executionStatus: 'REVERTED', events: [] });
    later(5);
    await tracker().runPending();
    expect((await incoming())[0]).toMatchObject({ status: 'FAILED', failure_code: 'TRANSACTION_REVERTED' });
    expect(await booked('starknet')).toBe('2000000');
  });

  test('reports a dropped transaction and still credits it if it lands later', async () => {
    emitted = [transfer('0xc1', 3_000_000n)];
    await tracker().scanIncoming();
    now = new Date(Date.now() + 700_000);
    await tracker().runPending();
    expect((await incoming())[0]).toMatchObject({ status: 'FAILED', failure_code: 'TRANSACTION_DROPPED' });
    head += 1;
    units = 5_000_000n;
    land('0xc1', 3_000_000n);
    await tracker().scanIncoming();
    later(70);
    await tracker().runPending();
    expect((await incoming())[0]).toMatchObject({ status: 'COMPLETED', failure_code: null });
    expect(await booked('starknet')).toBe('5000000');
  });

  test('keeps money approved for Savings out of the Public balance', async () => {
    await db.admin.query(
      `insert into starknet.savings_returns (id, account_id, owner_uid, wallet_address, units, outside_nonce, expires_at, call_payload, created_at)
       values ($1, $2, $3, $4, 1500000, '0x9', $5::timestamptz + interval '1 day', '[]', $5)`, [randomUUID(), accountId, ada, wallet, now]);
    emitted = [transfer('0xd1', 1_500_000n)];
    await tracker().scanIncoming();
    head += 1;
    units = 6_500_000n;
    land('0xd1', 1_500_000n);
    later(5);
    await tracker().runPending();
    expect((await incoming())[0]).toMatchObject({ status: 'COMPLETED', destination: 'SAVINGS', savings_state: 'WAITING' });
    expect(await booked('starknet')).toBe('5000000');
    expect(await booked('starknet-savings')).toBe('1500000');
  });

  test('records an outage so the page can say deposits are delayed', async () => {
    const live = async () => (await asUser<{ ok: boolean }>(ada, 'select ops.deposit_route_live($1, 180) as ok', [depositScanner(config.chainId)]))[0]!.ok;
    expect(await live()).toBe(true);
    failing = true;
    await expect(tracker().scanIncoming()).rejects.toThrow('rpc down');
    expect(await live()).toBe(false);
    failing = false;
  });
});

test('one rule decides the phase for every network', () => {
  const at = new Date('2026-12-24T12:00:00Z');
  const after = (s: number) => new Date(at.getTime() + s * 1000);
  expect(incomingDepositPhase({ state: 'OPEN' }, at, after(5))).toEqual({ phase: 'PROCESSING', reason: null });
  expect(incomingDepositPhase({ state: 'OPEN' }, at, after(60))).toEqual({ phase: 'DELAYED', reason: 'NETWORK' });
  expect(incomingDepositPhase({ state: 'OPEN' }, at, after(5), { live: false })).toEqual({ phase: 'DELAYED', reason: 'PROVIDER' });
  expect(incomingDepositPhase({ state: 'OPEN', held: true }, at, after(5))).toEqual({ phase: 'DELAYED', reason: 'REVIEW' });
  expect(incomingDepositPhase({ state: 'CREDITED' }, at, after(500), { live: false })).toEqual({ phase: 'SUCCESSFUL', reason: null });
  expect(incomingDepositPhase({ state: 'FAILED', reason: 'BELOW_MINIMUM' }, at, after(1))).toEqual({ phase: 'FAILED', reason: 'BELOW_MINIMUM' });
});
