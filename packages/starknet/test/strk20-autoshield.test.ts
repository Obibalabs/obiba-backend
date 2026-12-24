import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { CIRCLE_SEPOLIA_USDC, normalizeHex } from '../src/assets';
import { Strk20AutoShield } from '../src/strk20-autoshield';

const pgUrl = process.env.STARKNET_PG_TEST_URL;
const describePg = pgUrl ? describe : describe.skip;
const asset = normalizeHex(CIRCLE_SEPOLIA_USDC.address);

describePg('STRK20 automatic shielding on Savings funding', () => {
  const admin = new Pool({ connectionString: pgUrl });
  const worker = new Pool({ connectionString: pgUrl, options: '-c role=obiba_worker' });
  const autoShield = new Strk20AutoShield(worker);
  let account: string;
  let passkey: string;

  const deposit = async (amount: bigint, status = 'COMPLETED', mode = 'PUBLIC_ONLY',
    destination: 'PUBLIC' | 'SAVINGS' | null = 'SAVINGS') => {
    const id = randomUUID();
    await admin.query(
      `insert into starknet.deposit_tracking(id, account_id, tx_hash, sender, mode, amount_units, status, completed_at, destination)
       values ($1,$2,$3,'0x99',$4,$5,$6, case when $6 = 'COMPLETED' then now() end, $7)`,
      [id, account, '0x' + id.replace(/-/g, ''), mode, String(amount), status, destination],
    );
    return id;
  };

  const settings = async (enabled: boolean, min = 1_000_000n, max = 100_000_000n,
    options: { days?: number; daily?: bigint } = {}) => {
    const days = options.days ?? 90;
    const daily = options.daily ?? max;
    await admin.query(
      `insert into starknet.strk20_savings_settings(account_id, auto_shield, min_units, max_units, max_gas_fee, max_pool_fee,
         authorized_at, authorized_passkey_id, authorized_until, daily_units_cap)
       values ($1,$2,$3,$4,1000,100, case when $2 then now() end, case when $2 then $5::uuid end,
         case when $2 then now() + make_interval(days => $6::int) end, case when $2 then $7::numeric end)
       on conflict (account_id) do update set auto_shield = excluded.auto_shield, min_units = excluded.min_units,
         max_units = excluded.max_units, authorized_at = excluded.authorized_at,
         authorized_passkey_id = excluded.authorized_passkey_id, authorized_until = excluded.authorized_until,
         daily_units_cap = excluded.daily_units_cap`,
      [account, enabled, String(min), String(max), passkey, days, String(daily)],
    );
  };

  beforeEach(async () => {
    await admin.query('truncate starknet.accounts, identity.passkeys, identity.devices cascade');
    account = randomUUID();
    passkey = randomUUID();
    const device = randomUUID();
    const devicePublicKey = 'ed25519:' + '1'.repeat(43);
    await admin.query(
      `insert into identity.users(uid, display_name, email) values ('alice-user','Alice','alice@example.com')
       on conflict (uid) do nothing`,
    );
    await admin.query(
      `insert into identity.devices(id, uid, public_key, status) values ($1,'alice-user',$2,'active')`, [device, devicePublicKey],
    );
    await admin.query(
      `insert into identity.passkeys(id, uid, credential_id, public_key, device_public_key, prf_salt, status,
         wrapped_key, wrap_iv)
       values ($1,'alice-user',$2,$3,$4,$5,'active',$6,$7)`,
      [passkey, 'c'.repeat(32), 'p'.repeat(40), devicePublicKey, 's'.repeat(43), 'w'.repeat(64), 'i'.repeat(16)],
    );
    await admin.query(
      `insert into starknet.accounts(id,owner_uid,business_id,account_class,smart_account_address,stark_public_key,
        asset_contract,gateway_contract,ledger_contract,passkey_enabled,can_receive,status,public_balance_units)
        values ($1,'alice-user',null,'PERSONAL','0x55','0x0',$2,'0x66','0x67',true,true,'ACTIVE',1000)`, [account, asset],
    );
  });

  afterAll(async () => { await Promise.all([admin.end(), worker.end()]); });

  test('queues a confirmed deposit only when the owner authorized automatic shielding', async () => {
    await deposit(5_000_000n);
    expect(await autoShield.enqueue()).toBe(0);
    await settings(true);
    expect(await autoShield.enqueue()).toBe(1);
    expect(await autoShield.enqueue()).toBe(0);
  });

  test('ignores deposits that are not confirmed, not public, or outside the owner limits', async () => {
    await settings(true, 2_000_000n, 9_000_000n);
    await deposit(5_000_000n, 'PENDING');
    await deposit(5_000_000n, 'COMPLETED', 'DIRECT_GATEWAY');
    await deposit(1_000_000n);
    await deposit(50_000_000n);
    expect(await autoShield.enqueue()).toBe(0);
  });

  test('stops queueing once the authorizing passkey is gone', async () => {
    await settings(true);
    await admin.query(
      `update identity.passkeys set status = 'revoked', wrapped_key = null, wrap_iv = null, revoked_at = now()
       where id = $1`, [passkey],
    );
    await deposit(5_000_000n);
    expect(await autoShield.enqueue()).toBe(0);
  });

  test('prepares one shield per deposit and records the operation', async () => {
    await settings(true);
    await deposit(5_000_000n);
    const prepared: unknown[] = [];
    const result = await autoShield.run(async (intent) => {
      prepared.push(intent);
      const id = randomUUID();
      await admin.query(
        `insert into starknet.strk20_operations(id, account_id, request_key, direction, amount_units,
           max_gas_fee, max_pool_fee, reservation_expires_at)
         values ($1,$2,$3,'SHIELD',$4,1000,100, now() + interval '5 minutes')`,
        [id, intent.accountId, intent.requestKey, intent.amountUnits.toString()],
      );
      return { operationId: id };
    });
    expect(result).toMatchObject({ enqueued: 1, prepared: 1, skipped: 0 });
    expect(prepared).toHaveLength(1);
    expect(prepared[0]).toMatchObject({ uid: 'alice-user', accountId: account, direction: 'SHIELD', amountUnits: 5_000_000n });
    const [row] = (await admin.query('select * from starknet.strk20_autoshield_queue')).rows;
    expect(row).toMatchObject({ state: 'PREPARED', account_id: account, amount_units: '5000000' });
  });

  test('does not prepare a second shield while one is still in flight', async () => {
    await settings(true);
    await deposit(5_000_000n);
    await deposit(6_000_000n);
    let calls = 0;
    await autoShield.run(async (intent) => {
      calls++;
      const id = randomUUID();
      await admin.query(
        `insert into starknet.strk20_operations(id, account_id, request_key, direction, amount_units,
           max_gas_fee, max_pool_fee, reservation_expires_at)
         values ($1,$2,$3,'SHIELD',$4,1000,100, now() + interval '5 minutes')`,
        [id, intent.accountId, intent.requestKey, intent.amountUnits.toString()],
      );
      return { operationId: id };
    });
    expect(calls).toBe(1);
  });

  test('settles when the shield reconciles and re-queues when it fails', async () => {
    await settings(true);
    await deposit(5_000_000n);
    let operation = '';
    await autoShield.run(async (intent) => {
      operation = randomUUID();
      await admin.query(
        `insert into starknet.strk20_operations(id, account_id, request_key, direction, amount_units,
           max_gas_fee, max_pool_fee, reservation_expires_at, state, transaction_hash)
         values ($1,$2,$3,'SHIELD',$4,1000,100, now() + interval '5 minutes', 'SUBMITTED', '0xfeed')`,
        [operation, intent.accountId, intent.requestKey, intent.amountUnits.toString()],
      );
      return { operationId: operation };
    });
    await admin.query(`update starknet.strk20_operations set state = 'REVERTED' where id = $1`, [operation]);
    expect(await autoShield.release()).toBe(1);
    expect((await admin.query('select state from starknet.strk20_autoshield_queue')).rows[0].state).toBe('PENDING');
    await admin.query(`update starknet.strk20_autoshield_queue set state = 'PREPARED', operation_id = $1`, [operation]);
    await admin.query(`update starknet.strk20_operations set state = 'RECONCILED' where id = $1`, [operation]);
    expect(await autoShield.settle()).toBe(1);
    expect((await admin.query('select state from starknet.strk20_autoshield_queue')).rows[0].state).toBe('SETTLED');
  });

  test('skips a deposit whose preparation keeps failing', async () => {
    await settings(true);
    await deposit(5_000_000n);
    for (let attempt = 0; attempt < 11; attempt++) {
      await autoShield.run(async () => { throw new Error('prepare unavailable'); });
    }
    const [row] = (await admin.query('select attempts, state from starknet.strk20_autoshield_queue')).rows;
    expect(Number(row.attempts)).toBe(10);
    expect(row.state).toBe('PENDING');
  });
  test('does not queue a deposit once the authorization has expired', async () => {
    await settings(true, 1_000_000n, 100_000_000n, { days: 1 });
    await deposit(5_000_000n);
    expect(await autoShield.enqueue()).toBe(1);
    await admin.query('truncate starknet.strk20_autoshield_queue');
    await admin.query(`update starknet.strk20_savings_settings set authorized_until = now() - interval '1 second'`);
    expect(await autoShield.enqueue()).toBe(0);
  });

  test('does not claim a queued deposit once the authorization has expired', async () => {
    await settings(true);
    await deposit(5_000_000n);
    expect(await autoShield.enqueue()).toBe(1);
    await admin.query(`update starknet.strk20_savings_settings set authorized_until = now() - interval '1 second'`);
    expect(await autoShield.claim()).toHaveLength(0);
  });

  test('holds a deposit that would pass the daily cap', async () => {
    await settings(true, 1_000_000n, 5_000_000n, { daily: 6_000_000n });
    await deposit(5_000_000n);
    expect(await autoShield.enqueue()).toBe(1);
    const spent = randomUUID();
    await admin.query(
      `insert into starknet.strk20_operations(id, account_id, request_key, direction, amount_units,
         max_gas_fee, max_pool_fee, reservation_expires_at, state, transaction_hash)
       values ($1,$2,$3,'SHIELD',$4,1000,100, now() + interval '5 minutes', 'RECONCILED', '0xcafe')`,
      [spent, account, randomUUID(), '2000000'],
    );
    expect(await autoShield.claim()).toHaveLength(0);
    const [row] = (await admin.query('select attempts, state from starknet.strk20_autoshield_queue')).rows;
    expect(Number(row.attempts)).toBe(0);
    expect(row.state).toBe('PENDING');
    await admin.query('update starknet.strk20_savings_settings set daily_units_cap = 50000000');
    expect(await autoShield.claim()).toHaveLength(1);
  });
  test('never moves a Public deposit, or one with no recorded choice, into Savings', async () => {
    await settings(true);
    await deposit(5_000_000n, 'COMPLETED', 'PUBLIC_ONLY', 'PUBLIC');
    await deposit(5_000_000n, 'COMPLETED', 'PUBLIC_ONLY', null);
    expect(await autoShield.enqueue()).toBe(0);
  });

  test('never queues the same deposit twice', async () => {
    await settings(true);
    const id = await deposit(5_000_000n);
    expect(await autoShield.enqueue()).toBe(1);
    expect(await autoShield.enqueue()).toBe(0);
    await admin.query(`update starknet.strk20_autoshield_queue set state = 'SETTLED', operation_id = null where deposit_id = $1`, [id])
      .catch(() => admin.query(`update starknet.strk20_autoshield_queue set state = 'SKIPPED', skip_reason = 'done' where deposit_id = $1`, [id]));
    expect(await autoShield.enqueue()).toBe(0);
    expect(await autoShield.claim()).toHaveLength(0);
  });
});
