import { randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';

const PG_URL = process.env.STARKNET_PG_TEST_URL;
const describePg = PG_URL ? describe : describe.skip;

const CUSTODY = '0x' + '7'.repeat(63) + '1';
const NETWORK = 'starknet-sepolia';
const FUNDER = 'G' + 'A'.repeat(55);
const DESTINATION = 'G' + 'B'.repeat(55);

describePg('Spending combines ledger and network money', () => {
  const admin = new Pool({ connectionString: PG_URL });
  const app = new Pool({ connectionString: PG_URL, options: '-c role=obiba_app' });
  const worker = new Pool({ connectionString: PG_URL, options: '-c role=obiba_worker' });

  let uid: string;
  let mainAccountId: string;
  let ledgerRef: string;
  let starknetAccountId: string;

  const asUser = async <T>(run: (c: PoolClient) => Promise<T>): Promise<T> => {
    const c = await app.connect();
    try {
      await c.query('begin');
      await c.query("select set_config('obiba.uid', $1, true)", [uid]);
      const out = await run(c);
      await c.query('commit');
      return out;
    } catch (err) {
      await c.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  };

  const fundLedger = async (units: bigint) => {
    const wallet = (await admin.query<{ id: string }>("select ledger.ensure_account('REAL', 'WALLET', $1, 'USDC') as id", [ledgerRef])).rows[0]!.id;
    const external = (await admin.query<{ id: string }>("select ledger.ensure_account('REAL', 'EXTERNAL', 'external:test', 'USDC') as id")).rows[0]!.id;
    await admin.query("select ledger.post_real_journal($1, 'DEPOSIT', $2::jsonb, '{}'::jsonb)", [
      'spend_fund:' + randomUUID(),
      JSON.stringify([
        { account_id: external, amount: (-units).toString(), currency: 'USDC' },
        { account_id: wallet, amount: units.toString(), currency: 'USDC' },
      ]),
    ]);
  };

  const available = async (): Promise<bigint> => {
    const row = (
      await admin.query<{ v: string }>(
        `select coalesce(max(b.posted - b.held), 0)::text as v from ledger.accounts a
          join ledger.balances b on b.account_id = a.id where a.domain = 'REAL' and a.ref = $1 and a.currency = 'USDC'`,
        [ledgerRef],
      )
    ).rows[0]!;
    return BigInt(row.v);
  };

  const plan = (units: bigint) =>
    asUser(async (c) =>
      (
        await c.query<{ status: string; ledger_units: string; draw_units: string }>('select * from ops.spend_funding_plan($1, $2)', [
          mainAccountId,
          units.toString(),
        ])
      ).rows[0]!,
    );

  const withdraw = (units: bigint, clientRef: string) =>
    asUser(async (c) =>
      (
        await c.query<{ status: string; withdrawal: { withdrawalId: string; state: string } | null }>(
          'select * from ops.request_personal_withdrawal($1, $2, $3, $4, null, $5, $6, null, null)',
          [randomUUID(), clientRef, mainAccountId, DESTINATION, units.toString(), 'stellar-testnet'],
        )
      ).rows[0]!,
    );

  const drawAndSettle = async (units: bigint): Promise<void> => {
    const operationId = randomUUID();
    await admin.query(
      `insert into starknet.operations (id, account_id, owner_uid, account_class, idempotency_key, onchain_op_id, operation_type,
         asset_contract, public_amount_units, destination_address, call_payload, status, tx_hash)
       values ($1, $2, $3, 'PERSONAL', $4, $5, 'PUBLIC_TRANSFER', '0x4001', $6, $7, '[]'::jsonb, 'CONFIRMED', $8)`,
      [operationId, starknetAccountId, uid, 'network-draw:' + operationId, '0x' + operationId.replace(/-/g, ''),
        units.toString(), CUSTODY, '0xc' + operationId.replace(/-/g, '')],
    );
    const opened = await asUser(async (c) =>
      (
        await c.query<{ status: string }>('select * from ops.open_network_draw($1, $2, $3, $4, $5, $6, $7, $8, null, null)', [
          randomUUID(), starknetAccountId, operationId, units.toString(), units.toString(), CUSTODY, NETWORK, mainAccountId,
        ])
      ).rows[0]!,
    );
    expect(opened.status).toBe('OK');
    const settled = await worker.query('select * from ops.settle_network_draws(10)');
    expect(settled.rows.some((row) => row.state === 'CONFIRMED')).toBe(true);
  };

  beforeEach(async () => {
    uid = 'uid-spend-' + randomUUID().slice(0, 8);
    ledgerRef = 'pa:' + randomUUID();
    starknetAccountId = randomUUID();
    await admin.query('delete from ops.network_draws');
    await admin.query('delete from ops.personal_withdrawals');
    await admin.query('delete from ops.network_draw_policy');
    await admin.query('insert into ops.network_draw_policy(id, enabled) values (1, true)');
    await admin.query('update ops.stellar_withdrawal_policy set enabled = true, min_units = 1000000, max_units = 2000000000, daily_units = 5000000000, funder_reserve_units = 0 where id = 1');
    await admin.query(
      `insert into ops.stellar_funder_status (id, account, asset, usdc_units, route_asset, route_usdc_units, native_stroops, checked_at)
       values (1, $1, 'USDC:issuer', 5000000000, 'USDC:issuer', 5000000000, 100000000, now())
       on conflict (id) do update set usdc_units = excluded.usdc_units, checked_at = now()`,
      [FUNDER],
    );
    await admin.query(
      `insert into ops.starknet_funder_status (id, account, usdc_contract, network, usdc_units, strk_units, checked_at, updated_at)
       values (1, $1, '0x4001', $2, 1000000000, 5000000000000000, now(), now())
       on conflict (id) do update set checked_at = now()`,
      [CUSTODY, NETWORK],
    );
    await admin.query(`insert into identity.users (uid, display_name, phone_e164, email) values ($1, 'Spend Tester', $2, $3)`, [
      uid,
      '+2332' + Math.floor(Math.random() * 100000000).toString().padStart(8, '0'),
      uid + '@example.test',
    ]);
    mainAccountId = (
      await admin.query<{ id: string }>(
        `insert into identity.personal_accounts (uid, account_type, slot, label, status, network, network_name, asset, asset_decimals, ledger_ref)
         values ($1, 'PUBLIC', 1, 'Main', 'ACTIVE', 'stellar-testnet', 'Stellar', 'USDC', 6, $2) returning id`,
        [uid, ledgerRef],
      )
    ).rows[0]!.id;
    await admin.query(
      `insert into starknet.accounts (id, owner_uid, business_id, account_class, smart_account_address, stark_public_key,
         passkey_x, passkey_y, asset_contract, gateway_contract, ledger_contract, public_balance_units, status, gateway_admitted, can_receive, passkey_enabled)
       values ($1, $2, null, 'PERSONAL', $3, '0x0', '0x11', '0x12', '0x4001', '0x4002', '0x4003', 300000000, 'ACTIVE', true, true, true)`,
      [starknetAccountId, uid, '0x' + randomUUID().replace(/-/g, '')],
    );
  });

  afterAll(async () => {
    await Promise.all([admin.end(), app.end(), worker.end()]);
  });

  test('withdraws money that arrived on another network once it has been drawn in', async () => {
    await fundLedger(500_000_000n);
    expect(await plan(800_000_000n)).toMatchObject({ status: 'DRAW_REQUIRED', draw_units: '300000000' });
    expect((await withdraw(800_000_000n, 'ref-' + randomUUID())).status).toBe('INSUFFICIENT_FUNDS');

    await drawAndSettle(300_000_000n);
    expect(await available()).toBe(800_000_000n);
    expect(await plan(800_000_000n)).toMatchObject({ status: 'READY' });

    const out = await withdraw(800_000_000n, 'ref-' + randomUUID());
    expect(out.status).toBe('OK');
    expect(out.withdrawal?.state).toBe('PROCESSING');
    expect(await available()).toBe(0n);
    expect(await plan(1_000_000n)).toMatchObject({ status: 'INSUFFICIENT_FUNDS' });
  });

  test('gives the money back when the withdrawal fails', async () => {
    await fundLedger(100_000_000n);
    await drawAndSettle(300_000_000n);
    const out = await withdraw(400_000_000n, 'ref-' + randomUUID());
    expect(out.status).toBe('OK');
    expect(await available()).toBe(0n);
    const failed = await worker.query<{ s: string }>('select ops.fail_stellar_withdrawal($1, $2) as s', [out.withdrawal!.withdrawalId, 'network_error']);
    expect(failed.rows[0]!.s).toBe('OK');
    expect(await available()).toBe(400_000_000n);
    expect(await plan(400_000_000n)).toMatchObject({ status: 'READY' });
  });

  test('settles a withdrawal and charges the network fee to the platform', async () => {
    await fundLedger(100_000_000n);
    await drawAndSettle(300_000_000n);
    const out = await withdraw(400_000_000n, 'ref-' + randomUUID());
    const id = out.withdrawal!.withdrawalId;
    const txHash = 'd'.repeat(64);
    await worker.query("select ops.sign_stellar_withdrawal($1, $2, $3, now() + interval '10 minutes')", [id, txHash, 'AAAA']);
    await worker.query('select ops.mark_stellar_withdrawal_submitted($1)', [id]);
    const done = await worker.query<{ s: string }>('select ops.complete_stellar_withdrawal($1, $2, $3, $4::numeric) as s', [id, txHash, 1234, 100]);
    expect(done.rows[0]!.s).toBe('OK');
    expect(await available()).toBe(0n);
    const row = (await admin.query('select state, fee_stroops::text as fee from ops.personal_withdrawals where withdrawal_id = $1', [id])).rows[0];
    expect(row).toMatchObject({ state: 'COMPLETED', fee: '100' });
  });

  test('lets only one of two spends of the same money through', async () => {
    await fundLedger(200_000_000n);
    await drawAndSettle(300_000_000n);
    const results = await Promise.all([
      withdraw(400_000_000n, 'ref-a-' + randomUUID()),
      withdraw(400_000_000n, 'ref-b-' + randomUUID()),
    ]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual(['INSUFFICIENT_FUNDS', 'OK']);
    expect(await available()).toBe(100_000_000n);
  });

  test('does not let a reverted draw fund a spend', async () => {
    await fundLedger(100_000_000n);
    const operationId = randomUUID();
    await admin.query(
      `insert into starknet.operations (id, account_id, owner_uid, account_class, idempotency_key, onchain_op_id, operation_type,
         asset_contract, public_amount_units, destination_address, call_payload, status)
       values ($1, $2, $3, 'PERSONAL', $4, $5, 'PUBLIC_TRANSFER', '0x4001', 300000000, $6, '[]'::jsonb, 'QUEUED')`,
      [operationId, starknetAccountId, uid, 'network-draw:' + operationId, '0x' + operationId.replace(/-/g, ''), CUSTODY],
    );
    await asUser(async (c) =>
      c.query('select * from ops.open_network_draw($1, $2, $3, $4, $5, $6, $7, $8, null, null)', [
        randomUUID(), starknetAccountId, operationId, '300000000', '300000000', CUSTODY, NETWORK, mainAccountId,
      ]),
    );
    expect(await plan(400_000_000n)).toMatchObject({ status: 'INSUFFICIENT_FUNDS' });
    await admin.query("update starknet.operations set status = 'REVERTED', error_code = 'ACCOUNT_CAP' where id = $1", [operationId]);
    expect((await worker.query('select * from ops.settle_network_draws(10)')).rows[0]).toMatchObject({ state: 'FAILED' });
    expect(await available()).toBe(100_000_000n);
    expect(await plan(400_000_000n)).toMatchObject({ status: 'DRAW_REQUIRED', draw_units: '300000000' });
    expect((await withdraw(400_000_000n, 'ref-' + randomUUID())).status).toBe('INSUFFICIENT_FUNDS');
  });
});
