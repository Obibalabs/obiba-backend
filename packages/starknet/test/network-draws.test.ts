import { randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';

const PG_URL = process.env.STARKNET_PG_TEST_URL;
const describePg = PG_URL ? describe : describe.skip;

const CUSTODY = '0x' + '7'.repeat(63) + '1';
const NETWORK = 'starknet-sepolia';

describePg('Network draws fund the custodial ledger', () => {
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
      'test_fund:' + randomUUID(),
      JSON.stringify([
        { account_id: external, amount: (-units).toString(), currency: 'USDC' },
        { account_id: wallet, amount: units.toString(), currency: 'USDC' },
      ]),
    ]);
  };

  const walletUnits = async (): Promise<bigint> => {
    const row = (
      await admin.query<{ v: string }>(
        `select coalesce(max(b.posted - b.held), 0)::text as v from ledger.accounts a
          join ledger.balances b on b.account_id = a.id where a.domain = 'REAL' and a.ref = $1 and a.currency = 'USDC'`,
        [ledgerRef],
      )
    ).rows[0]!;
    return BigInt(row.v);
  };

  const networkUnits = async (): Promise<bigint> => {
    const row = (await admin.query<{ v: string }>('select public_balance_units::text as v from starknet.accounts where id = $1', [starknetAccountId])).rows[0]!;
    return BigInt(row.v);
  };

  const setBalance = (units: bigint) =>
    admin.query('update starknet.accounts set public_balance_units = $2 where id = $1', [starknetAccountId, units.toString()]);

  const makeOperation = async (): Promise<string> => {
    const id = randomUUID();
    await admin.query(
      `insert into starknet.operations (id, account_id, owner_uid, account_class, idempotency_key, onchain_op_id, operation_type,
         asset_contract, public_amount_units, destination_address, call_payload, status)
       values ($1, $2, $3, 'PERSONAL', $4, $5, 'PUBLIC_TRANSFER', '0x4001', 1000000, $6, '[]'::jsonb, 'QUEUED')`,
      [id, starknetAccountId, uid, 'network-draw:' + id, '0x' + id.replace(/-/g, ''), CUSTODY],
    );
    return id;
  };

  const setOperation = (operationId: string, status: string, txHash: string | null = '0xa' + operationId.replace(/-/g, ''), errorCode: string | null = null) =>
    admin.query('update starknet.operations set status = $2, tx_hash = $3, error_code = $4 where id = $1', [operationId, status, txHash, errorCode]);

  const openDraw = (operationId: string, units: bigint, over: { drawId?: string; businessId?: string | null; personalAccountId?: string | null } = {}) =>
    asUser(async (c) =>
      (
        await c.query<{ status: string; draw_id: string | null }>(
          'select * from ops.open_network_draw($1, $2, $3, $4, $5, $6, $7, $8, $9, null)',
          [
            over.drawId ?? randomUUID(),
            starknetAccountId,
            operationId,
            units.toString(),
            units.toString(),
            CUSTODY,
            NETWORK,
            over.businessId ? null : over.personalAccountId ?? mainAccountId,
            over.businessId ?? null,
          ],
        )
      ).rows[0]!,
    );

  const settle = async (limit = 10) =>
    (await worker.query<{ draw_id: string; uid: string; state: string; credit_units: string }>('select * from ops.settle_network_draws($1)', [limit])).rows;

  const funds = () =>
    asUser(async (c) =>
      (
        await c.query<{ drawable_units: string; pending_units: string; blocked_units: string }>(
          'select drawable_units, pending_units, blocked_units from ops.network_funds()',
        )
      ).rows[0]!,
    );

  const plan = (units: bigint) =>
    asUser(async (c) =>
      (
        await c.query<{ status: string; ledger_units: string; draw_units: string; drawable_units: string }>(
          'select * from ops.spend_funding_plan($1, $2)',
          [mainAccountId, units.toString()],
        )
      ).rows[0]!,
    );

  const freshFunder = (over: { strk?: string; checkedAt?: string } = {}) =>
    admin.query(
      `insert into ops.starknet_funder_status (id, account, usdc_contract, network, usdc_units, strk_units, checked_at, updated_at)
       values (1, $1, '0x4001', $2, 1000000000, $3, coalesce($4::timestamptz, now()), now())
       on conflict (id) do update set usdc_units = excluded.usdc_units, strk_units = excluded.strk_units, checked_at = excluded.checked_at`,
      [CUSTODY, NETWORK, over.strk ?? '5000000000000000', over.checkedAt ?? null],
    );

  beforeEach(async () => {
    uid = 'uid-draw-' + randomUUID().slice(0, 8);
    ledgerRef = 'pa:' + randomUUID();
    starknetAccountId = randomUUID();
    await admin.query('delete from ops.network_draws');
    await admin.query('delete from ops.network_draw_policy');
    await admin.query('insert into ops.network_draw_policy(id, enabled) values (1, true)');
    await freshFunder();
    await admin.query(
      `insert into identity.users (uid, display_name, phone_e164, email) values ($1, 'Draw Tester', $2, $3)`,
      [uid, '+2332' + Math.floor(Math.random() * 100000000).toString().padStart(8, '0'), uid + '@example.test'],
    );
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

  test('reports network funds as drawable and plans a mixed-network spend', async () => {
    await fundLedger(500_000_000n);
    expect(await funds()).toMatchObject({ drawable_units: '300000000', pending_units: '0', blocked_units: '0' });
    expect(await plan(400_000_000n)).toMatchObject({ status: 'READY', ledger_units: '400000000', draw_units: '0' });
    expect(await plan(800_000_000n)).toMatchObject({ status: 'DRAW_REQUIRED', ledger_units: '500000000', draw_units: '300000000' });
    expect(await plan(900_000_000n)).toMatchObject({ status: 'INSUFFICIENT_FUNDS', draw_units: '400000000' });
  });

  test('credits the ledger once when the transfer confirms', async () => {
    await fundLedger(500_000_000n);
    const operation = await makeOperation();
    const opened = await openDraw(operation, 300_000_000n);
    expect(opened.status).toBe('OK');
    expect(await funds()).toMatchObject({ drawable_units: '0', pending_units: '300000000' });
    expect(await plan(800_000_000n)).toMatchObject({ status: 'INSUFFICIENT_FUNDS' });

    expect(await settle()).toEqual([]);
    await setOperation(operation, 'SUBMITTED');
    expect(await settle()).toEqual([]);
    expect((await admin.query('select state from ops.network_draws where draw_id = $1', [opened.draw_id])).rows[0].state).toBe('SUBMITTED');

    await setOperation(operation, 'CONFIRMED');
    const settled = await settle();
    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({ state: 'CONFIRMED', uid, credit_units: '300000000' });
    expect(await walletUnits()).toBe(800_000_000n);
    expect(await networkUnits()).toBe(0n);
    const journal = (
      await admin.query<{ kind: string; source: { draw_id: string } }>('select kind, source from ledger.journals where op_ref = $1', [
        'network_draw:' + opened.draw_id,
      ])
    ).rows[0]!;
    expect(journal.kind).toBe('NETWORK_FUNDING');
    expect(journal.source.draw_id).toBe(opened.draw_id);
    expect(await funds()).toMatchObject({ drawable_units: '0', pending_units: '0' });
    expect(await plan(800_000_000n)).toMatchObject({ status: 'READY' });

    expect(await settle()).toEqual([]);
    expect(await walletUnits()).toBe(800_000_000n);
  });

  test('takes drawn money out of the public balance once, whether or not the chain was read first', async () => {
    const settleAt = async (syncedBlock: number, balance: bigint) => {
      const operation = await makeOperation();
      expect((await openDraw(operation, 100_000_000n)).status).toBe('OK');
      await setOperation(operation, 'CONFIRMED');
      await admin.query('update starknet.operations set block_number = 500 where id = $1', [operation]);
      await admin.query('update starknet.accounts set last_synced_block = $2, public_balance_units = $3 where id = $1', [starknetAccountId, syncedBlock, balance.toString()]);
      expect(await settle()).toHaveLength(1);
      return networkUnits();
    };
    expect(await settleAt(499, 300_000_000n)).toBe(200_000_000n);
    expect(await settleAt(500, 200_000_000n)).toBe(200_000_000n);
    expect(await settleAt(510, 200_000_000n)).toBe(200_000_000n);
  });

  test('credits once when two workers settle the same draw at the same time', async () => {
    const operation = await makeOperation();
    const opened = await openDraw(operation, 200_000_000n);
    expect(opened.status).toBe('OK');
    await setOperation(operation, 'CONFIRMED');
    const [first, second] = await Promise.all([settle(), settle()]);
    expect([...first, ...second]).toHaveLength(1);
    expect(await walletUnits()).toBe(200_000_000n);
  });

  test('leaves the money on the network when the transfer reverts', async () => {
    const operation = await makeOperation();
    const opened = await openDraw(operation, 300_000_000n);
    await setOperation(operation, 'REVERTED', null, 'ACCOUNT_CAP');
    const settled = await settle();
    expect(settled[0]).toMatchObject({ state: 'FAILED' });
    expect(await walletUnits()).toBe(0n);
    expect(await networkUnits()).toBe(300_000_000n);
    expect(await funds()).toMatchObject({ drawable_units: '300000000', pending_units: '0' });
    expect((await admin.query('select failure_code from ops.network_draws where draw_id = $1', [opened.draw_id])).rows[0].failure_code).toBe('ACCOUNT_CAP');
  });

  test('holds a draw for review when the outcome is unknown and never credits it', async () => {
    const operation = await makeOperation();
    await openDraw(operation, 300_000_000n);
    await setOperation(operation, 'RECOVERY_REQUIRED', null, 'EXPECTED_EVENT_MISSING');
    expect((await settle())[0]).toMatchObject({ state: 'REVIEW' });
    expect(await walletUnits()).toBe(0n);
    expect(await funds()).toMatchObject({ drawable_units: '0', pending_units: '300000000' });
    expect(await settle()).toEqual([]);
  });

  test('refuses a second draw that would spend the same network money twice', async () => {
    const first = await openDraw(await makeOperation(), 200_000_000n);
    expect(first.status).toBe('OK');
    const second = await openDraw(await makeOperation(), 200_000_000n);
    expect(second.status).toBe('INSUFFICIENT_NETWORK_FUNDS');
    const third = await openDraw(await makeOperation(), 100_000_000n);
    expect(third.status).toBe('OK');
  });

  test('is idempotent per operation', async () => {
    const operation = await makeOperation();
    const drawId = randomUUID();
    const first = await openDraw(operation, 100_000_000n, { drawId });
    const again = await openDraw(operation, 100_000_000n, { drawId: randomUUID() });
    expect(again).toEqual({ status: 'OK', draw_id: first.draw_id });
    expect((await admin.query('select count(*)::text as c from ops.network_draws')).rows[0].c).toBe('1');
  });

  test('stops drawing when the relayer status is stale or out of gas', async () => {
    await freshFunder({ checkedAt: new Date(Date.now() - 3_600_000).toISOString() });
    expect(await funds()).toMatchObject({ drawable_units: '0', blocked_units: '300000000' });
    expect((await openDraw(await makeOperation(), 100_000_000n)).status).toBe('UNAVAILABLE');
    await freshFunder({ strk: '0' });
    expect(await funds()).toMatchObject({ drawable_units: '0', blocked_units: '300000000' });
    await freshFunder();
    expect(await funds()).toMatchObject({ drawable_units: '300000000', blocked_units: '0' });
  });

  test('never shows funds from an account that cannot authorise a transfer', async () => {
    await admin.query('update starknet.accounts set frozen = true where id = $1', [starknetAccountId]);
    expect(await funds()).toMatchObject({ drawable_units: '0', pending_units: '0', blocked_units: '0' });
    await admin.query('update starknet.accounts set frozen = false, passkey_x = null, passkey_y = null where id = $1', [starknetAccountId]);
    expect(await funds()).toMatchObject({ drawable_units: '0' });
    await admin.query('update starknet.accounts set passkey_x = $2, passkey_y = $3, gateway_admitted = false where id = $1', [starknetAccountId, '0x11', '0x12']);
    expect(await funds()).toMatchObject({ drawable_units: '0' });
    await admin.query('update starknet.accounts set gateway_admitted = true, passkey_enabled = false where id = $1', [starknetAccountId]);
    expect(await funds()).toMatchObject({ drawable_units: '0' });
    await admin.query('update starknet.accounts set passkey_enabled = true where id = $1', [starknetAccountId]);
    expect(await funds()).toMatchObject({ drawable_units: '300000000' });
  });

  test('applies the policy minimum, maximum and daily room', async () => {
    await admin.query('update ops.network_draw_policy set min_units = 50000000, max_units = 100000000, daily_units = 150000000 where id = 1');
    expect((await openDraw(await makeOperation(), 10_000_000n)).status).toBe('BELOW_MINIMUM');
    expect((await openDraw(await makeOperation(), 200_000_000n)).status).toBe('ABOVE_MAXIMUM');
    expect(await funds()).toMatchObject({ drawable_units: '100000000', blocked_units: '200000000' });
    expect((await openDraw(await makeOperation(), 100_000_000n)).status).toBe('OK');
    expect((await openDraw(await makeOperation(), 100_000_000n)).status).toBe('UNAVAILABLE');
    expect(await funds()).toMatchObject({ drawable_units: '50000000', pending_units: '100000000', blocked_units: '150000000' });
  });

  test('hides network money that no longer has a spendable account', async () => {
    await setBalance(0n);
    expect(await funds()).toMatchObject({ drawable_units: '0', pending_units: '0', blocked_units: '0' });
    expect((await openDraw(await makeOperation(), 100_000_000n)).status).toBe('INSUFFICIENT_NETWORK_FUNDS');
  });

  test('rejects a draw into an account that is not the caller’s', async () => {
    const other = 'uid-draw-other-' + randomUUID().slice(0, 6);
    await admin.query(`insert into identity.users (uid, display_name, phone_e164, email) values ($1, 'Other', $2, $3)`, [
      other,
      '+2335' + Math.floor(Math.random() * 100000000).toString().padStart(8, '0'),
      other + '@example.test',
    ]);
    const otherAccount = (
      await admin.query<{ id: string }>(
        `insert into identity.personal_accounts (uid, account_type, slot, label, status, network, network_name, asset, asset_decimals, ledger_ref)
         values ($1, 'PUBLIC', 1, 'Main', 'ACTIVE', 'stellar-testnet', 'Stellar', 'USDC', 6, $2) returning id`,
        [other, 'pa:' + randomUUID()],
      )
    ).rows[0]!.id;
    const opened = await openDraw(await makeOperation(), 100_000_000n, { personalAccountId: otherAccount });
    expect(opened.status).toBe('TARGET_UNSUPPORTED');
  });
});
