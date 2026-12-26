import { realBusiness } from './business-fixture';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  CIRCLE_SEPOLIA_USDC, EVENT_KEYS, PgStarknetStore, STARKNET_SEPOLIA_CHAIN_ID, StarknetDepositTracking,
  splitU256, type SettledDeposit, type StarknetDeploymentConfig, type StarknetEmittedEvent, type StarknetTxReceipt,
} from '../src';

const PG_URL = process.env.STARKNET_PG_TEST_URL;
const describePg = PG_URL ? describe : describe.skip;
const config: StarknetDeploymentConfig = {
  chainId: STARKNET_SEPOLIA_CHAIN_ID,
  rpcUrl: 'https://starknet-sepolia.invalid',
  asset: CIRCLE_SEPOLIA_USDC,
  gatewayAddress: '0x1001', ledgerAddress: '0x1002', vaultAddress: '0x1003', complianceRegistryAddress: '0x1004',
  personalAccountClassHash: '0x2001', businessAccountClassHash: '0x2002', requireLockedLedger: true,
};
const sender = '0x555';
const personalAddress = '0x11201';
const businessAddress = '0x11202';
const personalAmount = 3_000_000_000n;
const businessAmount = 10_000_000_000n;

function receipt(tx: string, to: string, amount: bigint, overrides: Partial<StarknetTxReceipt> = {}): StarknetTxReceipt {
  return {
    transactionHash: tx, blockNumber: 100, blockHash: '0xabcdef',
    finalityStatus: 'ACCEPTED_ON_L2', executionStatus: 'SUCCEEDED',
    events: [{ fromAddress: config.asset.address, keys: [EVENT_KEYS.Transfer, sender, to], data: splitU256(amount) }],
    ...overrides,
  };
}

describePg('Starknet public deposit lifecycle on PostgreSQL', () => {
  const admin = new Pool({ connectionString: PG_URL });
  const worker = new Pool({ connectionString: PG_URL, options: '-c role=obiba_worker' });
  const store = new PgStarknetStore(worker);
  let now: Date;
  let personalId: string;
  let businessId: string;
  let head: number;
  const receipts = new Map<string, StarknetTxReceipt>();
  const balances = new Map<string, bigint>();
  const chain = {
    getChainId: jest.fn(async () => config.chainId),
    getBlockNumber: jest.fn(async () => head),
    getEvents: jest.fn(async (_filter: { address: string; keys?: string[][] }): Promise<StarknetEmittedEvent[]> => []),
    getTransactionReceipt: jest.fn(async (tx: string) => receipts.get(tx) ?? null),
    callContractAt: jest.fn(async (_asset: string, _entrypoint: string, [address]: string[]) => splitU256(balances.get(address!) ?? 0n)),
  };
  const tracker = () => new StarknetDepositTracking(worker, store, chain, config, 0, () => now);
  const tick = async (service = tracker()) => {
    now = new Date(now.getTime() + 70_000);
    await service.runPending();
  };

  beforeEach(async () => {
    await admin.query('truncate starknet.accounts cascade');
    now = new Date();
    head = 100;
    personalId = randomUUID();
    businessId = randomUUID();
    receipts.clear();
    balances.clear();
    jest.clearAllMocks();
    chain.getEvents.mockResolvedValue([]);
    await admin.query(
      `insert into starknet.accounts (id, owner_uid, business_id, account_class, smart_account_address, stark_public_key,
        asset_contract, gateway_contract, ledger_contract, tongo_pub_x, tongo_pub_y)
       values ($1, 'personal-owner', null, 'PERSONAL', $3, '0x0', $5, $6, $7, null, null),
              ($2, 'business-owner', $8, 'BUSINESS', $4, '0x111', $5, $6, $7, '0x3', '0x5')`,
      [personalId, businessId, personalAddress, businessAddress, config.asset.address, config.gatewayAddress, config.ledgerAddress, await realBusiness(admin)],
    );
  });

  afterAll(async () => {
    await Promise.all([worker.end(), admin.end()]);
  });

  test('recovers Personal and Business deposits while the privacy event stream fails', async () => {
    for (const item of [receipt('0x991', personalAddress, personalAmount), receipt('0x992', businessAddress, businessAmount)]) {
      receipts.set(item.transactionHash, item);
    }
    balances.set(personalAddress, personalAmount);
    balances.set(businessAddress, businessAmount);
    chain.getEvents.mockImplementation(async ({ address, keys }) => {
      if (address === config.ledgerAddress) throw new Error('Privacy RPC unavailable');
      return [...receipts.values()].flatMap(({ transactionHash, blockNumber, events }) => events
        .filter((event) => keys?.[2]?.[0] === event.keys[2])
        .map((event) => ({ ...event, transactionHash, blockNumber: blockNumber!, eventIndex: 0 })));
    });
    const deposits = tracker();
    await expect(deposits.recoverMissed()).rejects.toThrow('Starknet deposit reconciliation will retry');
    expect(await deposits.list(personalId, 5)).toMatchObject([{ status: 'COMPLETED', amount_units: personalAmount.toString() }]);
    expect(await deposits.list(businessId, 5)).toMatchObject([{ status: 'COMPLETED', amount_units: businessAmount.toString() }]);
    expect((await store.getAccountById(personalId))?.publicBalanceUnits).toBe(personalAmount);
    expect((await store.getAccountById(businessId))?.publicBalanceUnits).toBe(businessAmount);
    const cursors = await worker.query('select mode from starknet.deposit_recovery_cursors order by mode');
    expect(cursors.rows).toEqual([{ mode: 'PUBLIC_ONLY' }, { mode: 'PUBLIC_ONLY' }]);

    head += 1;
    const remaining = businessAmount - 200_000_000n;
    balances.set(businessAddress, remaining);
    await expect(deposits.recoverMissed()).rejects.toThrow('Starknet deposit reconciliation will retry');
    expect((await store.getAccountById(businessId))?.publicBalanceUnits).toBe(remaining);
    expect(await deposits.list(businessId, 5)).toMatchObject([{ status: 'COMPLETED', amount_units: businessAmount.toString() }]);
  });

  test('deduplicates submission, survives restart and restores the canonical balance after an L2 reorg', async () => {
    const tx = '0x993';
    const deposits = tracker();
    const first = await deposits.record(personalId, tx, sender, 'PUBLIC_ONLY', personalAmount, true);
    const duplicate = await deposits.record(personalId, tx, sender, 'PUBLIC_ONLY', personalAmount, true);
    expect(duplicate.id).toBe(first.id);
    await tick(deposits);
    expect(await deposits.list(personalId, 5)).toMatchObject([{ status: 'PENDING' }]);
    expect((await store.getAccountById(personalId))?.publicBalanceUnits).toBe(0n);

    receipts.set(tx, receipt(tx, personalAddress, personalAmount));
    balances.set(personalAddress, personalAmount);
    await tick();
    expect(await deposits.list(personalId, 5)).toMatchObject([{ status: 'COMPLETED', block_hash: '0xabcdef' }]);
    expect((await store.getAccountById(personalId))?.publicBalanceUnits).toBe(personalAmount);

    receipts.delete(tx);
    balances.set(personalAddress, 0n);
    head = 99;
    await tick();
    expect(await deposits.list(personalId, 5)).toMatchObject([{ status: 'PENDING', block_hash: null, completed_at: null }]);
    expect((await store.getAccountById(personalId))?.publicBalanceUnits).toBe(0n);

    head = 103;
    receipts.set(tx, receipt(tx, personalAddress, personalAmount, { blockNumber: 103, blockHash: '0xdef', finalityStatus: 'ACCEPTED_ON_L1' }));
    balances.set(personalAddress, personalAmount);
    await tick();
    expect(await deposits.list(personalId, 5)).toMatchObject([{ id: first.id, status: 'COMPLETED', block_hash: '0xdef' }]);
    expect((await store.getAccountById(personalId))?.publicBalanceUnits).toBe(personalAmount);
  });

  test('announces each settled deposit once', async () => {
    const tx = '0x996';
    const shield = '0x997';
    const settled: SettledDeposit[] = [];
    const deposits = new StarknetDepositTracking(worker, store, chain, config, 0, () => now, async (event) => {
      settled.push(event);
    });
    await deposits.record(personalId, tx, sender, 'PUBLIC_ONLY', personalAmount, true);
    await deposits.record(businessId, shield, sender, 'DIRECT_GATEWAY', businessAmount, true);
    receipts.set(tx, receipt(tx, personalAddress, personalAmount));
    receipts.set(shield, receipt(shield, businessAddress, businessAmount, { executionStatus: 'REVERTED', events: [] }));
    balances.set(personalAddress, personalAmount);
    await tick(deposits);
    settled.sort((a, b) => a.txHash.localeCompare(b.txHash));
    expect(settled).toMatchObject([
      { accountId: personalId, ownerUid: 'personal-owner', businessId: null, status: 'COMPLETED', mode: 'PUBLIC_ONLY', amountUnits: personalAmount.toString(), txHash: tx },
      { accountId: businessId, ownerUid: 'business-owner', status: 'FAILED', failureCode: 'TRANSACTION_REVERTED', txHash: shield },
    ]);

    await tick(deposits);
    expect(settled).toHaveLength(2);
  });

  test('keeps a confirmed public deposit independent of a failed shield and retries a delayed balance read', async () => {
    const tx = '0x994';
    const shield = '0x995';
    const deposits = tracker();
    await deposits.record(personalId, tx, sender, 'PUBLIC_ONLY', personalAmount, true);
    await deposits.record(personalId, shield, sender, 'DIRECT_GATEWAY', personalAmount, true);
    receipts.set(tx, receipt(tx, personalAddress, personalAmount, { finalityStatus: 'ACCEPTED_ON_L1' }));
    receipts.set(shield, receipt(shield, personalAddress, personalAmount, { finalityStatus: 'ACCEPTED_ON_L1', executionStatus: 'REVERTED', events: [] }));
    chain.callContractAt.mockRejectedValueOnce(new Error('Balance RPC unavailable'));
    await tick();
    const rows = await deposits.list(personalId, 5);
    expect(rows.find((row) => row.mode === 'PUBLIC_ONLY')?.status).toBe('CONFIRMED');
    expect(rows.find((row) => row.mode === 'DIRECT_GATEWAY')).toMatchObject({ status: 'FAILED', failure_code: 'TRANSACTION_REVERTED' });
    expect((await store.getAccountById(personalId))?.publicBalanceUnits).toBe(0n);

    balances.set(personalAddress, personalAmount);
    await tick();
    expect((await deposits.list(personalId, 5)).find((row) => row.mode === 'PUBLIC_ONLY')?.status).toBe('COMPLETED');
    expect((await store.getAccountById(personalId))?.publicBalanceUnits).toBe(personalAmount);
  });
});
