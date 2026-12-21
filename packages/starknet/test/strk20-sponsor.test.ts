import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { CIRCLE_SEPOLIA_USDC, normalizeHex } from '../src/assets';
import { Strk20FeeSponsor, type Strk20SponsorLimits } from '../src/strk20-sponsor';

const pgUrl = process.env.STARKNET_PG_TEST_URL;
const describePg = pgUrl ? describe : describe.skip;
const asset = normalizeHex(CIRCLE_SEPOLIA_USDC.address);
const STRK = 1_000_000_000_000_000_000n;

const limits: Strk20SponsorLimits = {
  perOperationFri: 3n * STRK,
  perAccountDailyFri: 6n * STRK,
  totalDailyFri: 10n * STRK,
  reserveFri: 5n * STRK,
};

describePg('STRK20 fee sponsorship', () => {
  const admin = new Pool({ connectionString: pgUrl });
  const worker = new Pool({ connectionString: pgUrl, options: '-c role=obiba_worker' });
  const sponsor = new Strk20FeeSponsor(worker, limits);
  let account: string;
  let other: string;

  const request = (change: Partial<Parameters<typeof sponsor.plan>[0]> = {}) => ({
    accountId: account,
    operationId: null as unknown as string,
    requiredFri: 2n * STRK,
    accountBalanceFri: 0n,
    sponsorBalanceFri: 100n * STRK,
    ...change,
  });

  beforeEach(async () => {
    await admin.query('truncate starknet.accounts cascade');
    account = randomUUID();
    other = randomUUID();
    for (const id of [account, other]) {
      await admin.query(
        `insert into starknet.accounts(id,owner_uid,business_id,account_class,smart_account_address,stark_public_key,
          asset_contract,gateway_contract,ledger_contract,passkey_enabled,can_receive,status,public_balance_units)
          values ($1,$2,null,'PERSONAL',$3,'0x0',$4,'0x66','0x67',true,true,'ACTIVE',1000)`,
        [id, 'owner-' + id.slice(0, 8), '0x' + id.replace(/-/g, '').slice(0, 40), asset],
      );
    }
  });

  afterAll(async () => { await Promise.all([admin.end(), worker.end()]); });

  test('rejects limits that are not ordered', () => {
    expect(() => new Strk20FeeSponsor(worker, { ...limits, perAccountDailyFri: STRK })).toThrow();
    expect(() => new Strk20FeeSponsor(worker, { ...limits, perOperationFri: 0n })).toThrow();
  });

  test('tops up only the shortfall', async () => {
    const plan = await sponsor.plan(request({ accountBalanceFri: STRK / 2n }));
    expect(plan?.unitsFri).toBe(2n * STRK - STRK / 2n);
  });

  test('sponsors nothing when the account already holds the fee', async () => {
    expect(await sponsor.plan(request({ accountBalanceFri: 5n * STRK }))).toBeNull();
  });

  test('refuses a shortfall above the per-operation cap', async () => {
    expect(await sponsor.plan(request({ requiredFri: 4n * STRK }))).toBeNull();
    expect((await admin.query('select count(*) from starknet.strk20_fee_sponsorships')).rows[0].count).toBe('0');
  });

  test('refuses once the account has used its daily allowance', async () => {
    const first = await sponsor.plan(request({ requiredFri: 3n * STRK }));
    await sponsor.recordSubmission(first!.id, '0xaa1');
    await sponsor.settle(first!.id, true);
    const second = await sponsor.plan(request({ requiredFri: 3n * STRK }));
    await sponsor.recordSubmission(second!.id, '0xaa2');
    await sponsor.settle(second!.id, true);
    expect(await sponsor.plan(request({ requiredFri: STRK }))).toBeNull();
  });

  test('refuses once the whole day is exhausted across accounts', async () => {
    let hash = 1;
    for (const [id, rounds] of [[account, 2], [other, 1]] as const) {
      for (let round = 0; round < rounds; round++) {
        const plan = await sponsor.plan(request({ accountId: id, requiredFri: 3n * STRK }));
        expect(plan).not.toBeNull();
        await sponsor.recordSubmission(plan!.id, '0x' + (hash++).toString(16) + 'ff');
        await sponsor.settle(plan!.id, true);
      }
    }
    const third = randomUUID();
    await admin.query(
      `insert into starknet.accounts(id,owner_uid,business_id,account_class,smart_account_address,stark_public_key,
        asset_contract,gateway_contract,ledger_contract,passkey_enabled,can_receive,status,public_balance_units)
        values ($1,'owner-third',null,'PERSONAL','0x5577','0x0',$2,'0x66','0x67',true,true,'ACTIVE',1000)`,
      [third, asset],
    );
    expect(await sponsor.plan(request({ accountId: third, requiredFri: 3n * STRK }))).toBeNull();
  });

  test('keeps the sponsor reserve intact', async () => {
    expect(await sponsor.plan(request({ sponsorBalanceFri: 6n * STRK }))).toBeNull();
    expect(await sponsor.plan(request({ sponsorBalanceFri: 7n * STRK }))).not.toBeNull();
  });

  test('allows one open sponsorship per account at a time', async () => {
    const plan = await sponsor.plan(request());
    expect(plan).not.toBeNull();
    expect(await sponsor.plan(request())).toBeNull();
    await sponsor.abandon(plan!.id);
    expect(await sponsor.plan(request())).not.toBeNull();
  });

  test('a failed top-up frees the daily allowance again', async () => {
    const plan = await sponsor.plan(request({ requiredFri: 3n * STRK }));
    await sponsor.recordSubmission(plan!.id, '0xbb1');
    await sponsor.settle(plan!.id, false);
    const [row] = (await admin.query('select state, transaction_hash from starknet.strk20_fee_sponsorships')).rows;
    expect(row).toMatchObject({ state: 'FAILED', transaction_hash: null });
    const next = await sponsor.plan(request({ requiredFri: 3n * STRK }));
    expect(next).not.toBeNull();
  });

  test('refuses to record a submission twice', async () => {
    const plan = await sponsor.plan(request());
    await sponsor.recordSubmission(plan!.id, '0xcc1');
    await expect(sponsor.recordSubmission(plan!.id, '0xcc2')).rejects.toThrow();
  });
});
