import { randomBytes, randomUUID } from 'node:crypto';
import { STARKNET_SEPOLIA_CHAIN_ID, CIRCLE_SEPOLIA_USDC, Strk20AgentClient, normalizeHex } from '@obiba/starknet-service';
import { withUserTx } from '@obiba/db';
import { startDb, type Harness } from '../../../packages/db/test/harness';
import { NetworkDrawsResolver } from '../src/modules/network-draws.resolver';
import { StarknetResolver } from '../src/modules/starknet.resolver';
import { Strk20SavingsProvider } from '../src/modules/savings/strk20.provider';
import { WithdrawalOrders } from '../src/modules/withdrawal-orders.service';

let db: Harness;
let seq = 0;
const asset = normalizeHex(CIRCLE_SEPOLIA_USDC.address);
const b64url = (n: number) => randomBytes(n).toString('base64url').slice(0, n);
const config = { NEAR_NETWORK: 'testnet', STRK20_AGENT_URL: 'https://agent.test', STRK20_AGENT_TOKEN: 'x'.repeat(32), STRK20_POOL_CONTRACT: '0x1' } as never;
const audit = { record: async () => undefined } as never;
const HELD = { code: 'FORBIDDEN', field: 'new_passkey_hold' };

async function seed(usable: string) {
  seq += 1;
  const uid = `uid-hold-${String(seq).padStart(4, '0')}`;
  const accountId = randomUUID();
  const passkeyId = randomUUID();
  const device = 'ed25519:' + String.fromCharCode(96 + seq).repeat(43);
  const address = '0x' + (0x5000 + seq).toString(16);
  await db.admin.query("insert into identity.users(uid, display_name, email) values ($1, 'Ama', $1 || '@example.com')", [uid]);
  await db.admin.query("insert into identity.devices(uid, public_key, status, kind) values ($1, $2, 'active', 'passkey')", [uid, device]);
  await db.admin.query(
    `insert into identity.passkeys(id, uid, credential_id, public_key, device_public_key, wrapped_key, wrap_iv, prf_salt, status, usable_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, 'active', ${usable})`,
    [passkeyId, uid, b64url(24), b64url(40), device, randomBytes(48).toString('base64'), randomBytes(12).toString('base64'), b64url(43)],
  );
  await db.admin.query(
    `insert into starknet.accounts(id, owner_uid, account_class, smart_account_address, stark_public_key, asset_contract, gateway_contract, ledger_contract,
       passkey_enabled, passkey_x, passkey_y, gateway_admitted, can_receive, status, public_balance_units)
     values ($1, $2, 'PERSONAL', $3, '0x0', $4, '0x66', '0x67', true, '0x1', '0x2', true, true, 'ACTIVE', 1000000)`,
    [accountId, uid, address, asset],
  );
  await db.admin.query(
    `insert into starknet.account_provisioning(owner_uid, chain_id, asset_contract, passkey_id, deployment_address, account_id, next_attempt_at)
     values ($1, $2, $3, $4, $5, $6, now())`,
    [uid, STARKNET_SEPOLIA_CHAIN_ID, asset, passkeyId, address, accountId],
  );
  return { uid, accountId, passkeyId };
}

const as = <T>(uid: string, sql: string, args: unknown[]) =>
  withUserTx(db.as.app, uid, async (c) => (await c.query(sql, args)).rows as T[]);
const req = (uid: string) => ({ identity: { uid, authTime: Math.floor(Date.now() / 1000) } }) as never;
const outcome = (run: Promise<unknown>) => run.then(() => null, (e: { extensions?: { code?: string; field?: string }; message?: string }) =>
  e.extensions ? { code: e.extensions.code, field: e.extensions.field } : { message: e.message });

function starknet() {
  const enabled = {
    config: { chainId: STARKNET_SEPOLIA_CHAIN_ID, asset: CIRCLE_SEPOLIA_USDC, gatewayAddress: '0x66' },
    store: { getAccountById: async (id: string, c: { query: (sql: string, args: unknown[]) => Promise<{ rows: Array<{ owner_uid: string }> }> }) => {
      const { rows } = await c.query('select owner_uid from starknet.accounts where id = $1', [id]);
      return { id, ownerUid: rows[0]!.owner_uid, accountClass: 'PERSONAL', assetContract: asset };
    } },
  };
  return { enabled: true, config: enabled.config, requireEnabled: () => enabled } as never;
}

let prepare: jest.SpyInstance;

beforeAll(async () => {
  db = await startDb();
});
beforeEach(() => {
  prepare = jest.spyOn(Strk20AgentClient.prototype, 'prepare').mockResolvedValue({ operationId: randomUUID(), expiresAt: 'x', notes: [] } as never);
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await db?.stop();
});

describe('a Savings account opened with a held passkey', () => {
  it('can be set up at once and only its owner sees the hold', async () => {
    const a = await seed("now() + interval '23 hours'");
    const b = await seed('null');
    expect(await as(a.uid, 'select * from starknet.savings_passkey($1)', [a.accountId])).toHaveLength(1);
    expect(await as(a.uid, 'select starknet.savings_spending_held($1) as held', [a.accountId])).toEqual([{ held: true }]);
    expect(await as(b.uid, 'select starknet.savings_spending_held($1) as held', [a.accountId])).toEqual([{ held: false }]);
    expect(await as(b.uid, 'select starknet.savings_spending_held($1) as held', [b.accountId])).toEqual([{ held: false }]);
  });

  it('is not held because of a different passkey', async () => {
    const a = await seed('null');
    await db.admin.query("insert into identity.devices(uid, public_key, status, kind) values ($1, $2, 'active', 'passkey')", [a.uid, 'ed25519:' + 'Z'.repeat(43)]);
    await db.admin.query(
      `insert into identity.passkeys(uid, credential_id, public_key, device_public_key, wrapped_key, wrap_iv, prf_salt, status, usable_at)
       values ($1, $2, $3, $4, $5, $6, $7, 'active', now() + interval '23 hours')`,
      [a.uid, b64url(24), b64url(40), 'ed25519:' + 'Z'.repeat(43), randomBytes(48).toString('base64'), randomBytes(12).toString('base64'), b64url(43)],
    );
    expect(await as(a.uid, 'select starknet.savings_spending_held($1) as held', [a.accountId])).toEqual([{ held: false }]);
  });

  it.each([
    ['held', "now() + interval '23 hours'", true],
    ['past its hold', "now() - interval '1 minute'", false],
    ['never held', 'null', false],
  ])('provider and API let money in, and out only when allowed: %s', async (_name, usable, held) => {
    const a = await seed(usable);
    const provider = new Strk20SavingsProvider(starknet(), db.as.app, config);
    const resolver = new StarknetResolver(starknet(), db.as.app, config, audit);
    const run = (verb: string) => provider.prepareOperation({ uid: a.uid, scope: 'PERSONAL' } as never,
      { accountRef: a.accountId, asset: { decimals: 6 } } as never, { verb, amountUnits: '5', requestKey: randomUUID() } as never);
    const direct = (direction: string) => resolver.prepareStrk20Operation(req(a.uid), { accountId: a.accountId, direction, amountUnits: '5', maxGasFee: '1',
      maxPoolFee: '1', requestKey: randomUUID(), ...(direction === 'TRANSFER' ? { recipientAccountId: randomUUID() } : {}) } as never);
    expect(await outcome(run('ADD'))).toBeNull();
    expect(await outcome(direct('SHIELD'))).toBeNull();
    expect(prepare).toHaveBeenCalledTimes(2);
    for (const out of [() => run('SEND'), () => run('WITHDRAW'), () => direct('TRANSFER'), () => direct('WITHDRAW')]) {
      expect(await outcome(out())).toEqual(held ? HELD : null);
    }
    expect(prepare).toHaveBeenCalledTimes(held ? 2 : 6);
  });

  it('refuses a direct draw from the account while held', async () => {
    const input = (accountId: string) => ({ accountId, units: '5', expires: Math.floor(Date.now() / 1000) + 200, nonce: '0x1', signature: [] }) as never;
    const draws = new NetworkDrawsResolver(starknet(), db.as.app, config, null as never, audit);
    const a = await seed("now() + interval '23 hours'");
    expect(await outcome(draws.authorizeNetworkDraw(req(a.uid), input(a.accountId)))).toEqual(HELD);
    const b = await seed('null');
    expect(await outcome(draws.authorizeNetworkDraw(req(b.uid), input(b.accountId)))).not.toEqual(HELD);
  });

  it.each([[true], [false]])('offers a direct account withdrawal only when not held (held: %s)', async (held) => {
    const orders = Object.create(WithdrawalOrders.prototype) as Record<string, unknown> & { publicState: (...args: unknown[]) => Promise<{ transfer: unknown }> };
    Object.assign(orders, { starknet: { enabled: true }, stellarNetwork: () => 'stellar-testnet', starknetAsset: () => ({ network: 'starknet-sepolia' }) });
    const client = { query: async (sql: string) => ({ rows: sql.includes('savings_spending_held') ? [{ held }]
      : sql.includes('my_network_accounts') ? [{ account_id: 'a', smart_account_address: '0x1', free_units: '9' }]
        : sql.includes('savings_passkey') ? [{ credential_id: 'c' }] : [{ id: 'p', available: '1', drawable: '0', main: true }] }) };
    const state = await orders.publicState(client, { rails: [] }, null);
    expect(state.transfer).toEqual(held ? null : { accountId: 'a', accountAddress: '0x1', credentialId: 'c' });
  });

  it('refuses to plan a withdrawal out of held Savings', async () => {
    const a = await seed("now() + interval '23 hours'");
    const account = { providerId: 'starknet-strk20', accountRef: a.accountId };
    const orders = Object.create(WithdrawalOrders.prototype) as WithdrawalOrders;
    Object.assign(orders, { pool: db.as.app, floats: async () => ({}), networks: async () => [], publicState: async () => null,
      savings: { registry: { describeAccounts: async () => ({ accounts: [account] }), get: () => ({ readBalance: async () => null }) } } });
    const plan = () => orders.plan({ uid: a.uid } as never, { sourceKind: 'SAVINGS', providerId: account.providerId, amount: '5', assetKey: 'X', recipient: 'r' } as never);
    expect(await outcome(plan())).toEqual(HELD);
    await db.admin.query('update identity.passkeys set usable_at = null where uid = $1', [a.uid]);
    expect((await plan()).problem).toBe('UNAVAILABLE');
  });
});
