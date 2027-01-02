import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import request from 'supertest';
import { baseEncode } from 'near-api-js';
import { LocalSigner } from '@obiba/near';
import { quoteHash } from '@obiba/intents';
import { seedUser, startApp, startInfra, token, type TestEnv } from './setup';
import type { Harness } from '../../../packages/db/test/harness';
import type { StartedTestContainer } from 'testcontainers';

jest.setTimeout(180_000);

const STELLAR_ISSUER = 'GDXABUSRHP4YA5CELHLNJQ4M3TX2BSJ6PEMDFCG2RA4PQLAQLRMFFQAN';
const STELLAR_CUSTODY = 'GCT6DES6YATYWLLCICJHXACMWQE37Z6TXV3A3KCTJ6J7YYI5SSBOCCSN';
const STELLAR_USDC_ASSET = 'nep141:stellar-0da9087074a12ebeb5dcdc8bcf33cf163ab498fc.tp-omft.testnet';
const PUBLIC_UID = 'uid-stldef-pub01';
const PUBLIC_ACC = 'u-stldefpub1.obibajk.near';
const CONF_UID = 'uid-stldef-cnf01';
const CONF_ACC = 'u-stldefcnf1.obibajk.near';
const WALLET = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
const STELLAR_TX_1 = '11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff';
const STELLAR_TX_2 = 'ffeeddccbbaa00998877665544332211ffeeddccbbaa00998877665544332211';

const ORIGINS = [
  {
    key: 'USDC_BASE',
    label: 'USDC on Base',
    chain: 'evm',
    network: 'base',
    chainId: 8453,
    token: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
    symbol: 'USDC',
    assetId: 'nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near',
    signedAssetIds: ['nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near'],
    decimals: 6,
    minUsd: 2,
  },
];

let db: Harness;
let redis: StartedTestContainer;
let env: TestEnv;
let server: Server;
const signer = new LocalSigner(randomBytes(32).toString('hex'), false);
const quotedRequests: Array<Record<string, unknown>> = [];

const gql = (query: string, variables: Record<string, unknown>, auth: string) =>
  request(env.app.getHttpServer())
    .post('/graphql')
    .set('content-type', 'application/json')
    .set('authorization', auth)
    .send({ query, variables });

async function startFakeOneClick(): Promise<string> {
  server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET' && req.url?.startsWith('/v0/tokens')) {
      res.end(
        JSON.stringify([
          { assetId: STELLAR_USDC_ASSET, decimals: 7, blockchain: 'stellar', symbol: 'USDC', price: 1 },
          { assetId: 'nep141:usdc.test.near', decimals: 6, blockchain: 'near', symbol: 'USDC', price: 1 },
          { assetId: ORIGINS[0]!.assetId, decimals: 6, blockchain: 'base', symbol: 'USDC', price: 1 },
        ]),
      );
      return;
    }
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      const body = JSON.parse(raw || '{}') as Record<string, unknown>;
      quotedRequests.push(body);
      const isStellar = body.destinationAsset === STELLAR_USDC_ASSET;
      const amountOut = isStellar ? '99800000' : '9980000';
      const minAmountOut = isStellar ? '98800000' : '9880000';
      const response: Record<string, unknown> = {
        quote: {
          amountIn: body.amount,
          minAmountIn: body.amount,
          amountOut,
          minAmountOut,
          ...(body.dry ? {} : { depositAddress: `0x${randomBytes(20).toString('hex')}` }),
          deadline: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          timeEstimate: 40,
        },
        quoteRequest: { ...body },
        timestamp: new Date().toISOString(),
        correlationId: randomBytes(8).toString('hex'),
        signature: '',
      };
      response.signature = `ed25519:${baseEncode(await signer.sign(new TextEncoder().encode(quoteHash(response as never))))}`;
      res.end(JSON.stringify(response));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

beforeAll(async () => {
  ({ db, redis } = await startInfra());
  env = await startApp(db, redis, {
    ONECLICK_BASE_URL: await startFakeOneClick(),
    ONECLICK_QUOTE_PUBLIC_KEY: await signer.publicKey(),
    DEPOSIT_ORIGINS: JSON.stringify(ORIGINS),
    STELLAR_USDC_ISSUER: STELLAR_ISSUER,
    STELLAR_ROUTING_USDC_ASSET: STELLAR_USDC_ASSET,
    STELLAR_SETTLEMENT_CUSTODY_ADDRESS: STELLAR_CUSTODY,
  });
  await seedUser(db, PUBLIC_UID, { account: PUBLIC_ACC });
  await db.admin.query(
    "insert into identity.users(uid, display_name, phone_e164, email, privacy_mode, pilot_allowed) values ($1, 'ConfUser', '+233249000088', 'conf-stl@example.com', 'confidential', true)",
    [CONF_UID],
  );
  await db.admin.query("insert into chain.accounts(account_id, uid, status) values ($1, $2, 'active')", [CONF_ACC, CONF_UID]);
});

afterAll(async () => {
  server?.close();
  await env?.close();
  await redis?.stop();
  await db?.stop();
});

describe('Stellar default USDC settlement E2E (real PostgreSQL + GraphQL API)', () => {
  it('lists Stellar Public as authoritative default destination ahead of NEAR Public', async () => {
    const res = await gql(
      '{ depositDestinations { id chain network privacyMode eligible isDefault } }',
      {},
      token(PUBLIC_UID),
    );
    expect(res.body.errors).toBeUndefined();
    const dests = res.body.data.depositDestinations as Array<{
      id: string;
      chain: string;
      network: string;
      privacyMode: string;
      eligible: boolean;
      isDefault: boolean;
    }>;
    expect(dests[0]).toMatchObject({
      id: 'stellar-testnet:usdc:public',
      chain: 'stellar',
      privacyMode: 'public',
      eligible: true,
      isDefault: true,
    });
    const near = dests.find((d) => d.chain === 'near');
    expect(near).toMatchObject({
      chain: 'near',
      privacyMode: 'public',
      eligible: true,
      isDefault: false,
    });
  });

  it('defaults StartDeposit to Stellar Public when destinationId and settlementNetwork are omitted, then credits PostgreSQL ledger idempotently via migration 0041', async () => {
    quotedRequests.length = 0;
    const res = await gql(
      `mutation($i: StartDepositInput!) {
        startDeposit(input: $i) {
          depositId status destinationId destinationChain destinationNetwork privacyMode requiresShielding
        }
      }`,
      { i: { origin: 'USDC_BASE', amount: '10', refundAddress: WALLET } },
      token(PUBLIC_UID),
    );
    expect(res.body.errors).toBeUndefined();
    const dep = res.body.data.startDeposit;
    expect(dep).toMatchObject({
      status: 'AWAITING_DEPOSIT',
      destinationId: 'stellar-testnet:usdc:public',
      destinationChain: 'stellar',
      destinationNetwork: 'stellar-testnet',
      privacyMode: 'public',
      requiresShielding: false,
    });
    expect(quotedRequests[quotedRequests.length - 1]).toMatchObject({
      destinationAsset: STELLAR_USDC_ASSET,
      recipient: STELLAR_CUSTODY,
    });

    // Execute real PostgreSQL SECURITY DEFINER settlement credit function (9.9800000 USDC = 99800000 stroops -> 9980000 ledger units)
    const first = await db.admin.query(
      'select * from ops.credit_verified_stellar_public_deposit($1, $2, $3::numeric, $4::bigint, $5, $6)',
      [dep.depositId, STELLAR_TX_1, '99800000', '123456', STELLAR_CUSTODY, `USDC:${STELLAR_ISSUER}`],
    );
    expect(first.rows[0]).toMatchObject({
      credited: true,
      duplicate: false,
      credited_amount: '9980000',
      journal_op_ref: `stellar_dep:${STELLAR_TX_1}:0`,
    });

    const nearWallet = await db.admin.query("select b.posted::text as posted from ledger.accounts a join ledger.balances b on b.account_id = a.id where a.ref = $1", [`wallet:${PUBLIC_ACC}`]);
    expect(nearWallet.rows.map((r) => r.posted).filter((p) => p !== '0')).toEqual([]);
    const pa = await gql('{ personalAccounts { accounts { accountType slot balance { posted available } } } }', {}, token(PUBLIC_UID));
    expect(pa.body.data.personalAccounts.accounts).toContainEqual({ accountType: 'PUBLIC', slot: 1, balance: { posted: '9980000', available: '9980000' } });

    // Verify idempotency: duplicate call MUST NOT double-credit
    const replay = await db.admin.query(
      'select * from ops.credit_verified_stellar_public_deposit($1, $2, $3::numeric, $4::bigint, $5, $6)',
      [dep.depositId, STELLAR_TX_1, '99800000', '123456', STELLAR_CUSTODY, `USDC:${STELLAR_ISSUER}`],
    );
    expect(replay.rows[0]).toMatchObject({
      credited: false,
      duplicate: true,
      credited_amount: '9980000',
    });
    const paAfter = await gql('{ personalAccounts { accounts { accountType slot balance { posted available } } } }', {}, token(PUBLIC_UID));
    expect(paAfter.body.data.personalAccounts.accounts).toContainEqual({ accountType: 'PUBLIC', slot: 1, balance: { posted: '9980000', available: '9980000' } });
  });

  it('honors explicit NEAR settlementNetwork selection and preserves NEAR routing', async () => {
    quotedRequests.length = 0;
    const res = await gql(
      `mutation($i: StartDepositInput!) {
        startDeposit(input: $i) {
          depositId status destinationId destinationChain destinationNetwork privacyMode requiresShielding
        }
      }`,
      { i: { origin: 'USDC_BASE', amount: '10', refundAddress: WALLET, settlementNetwork: 'near-sandbox' } },
      token(PUBLIC_UID),
    );
    expect(res.body.errors).toBeUndefined();
    expect(res.body.data.startDeposit).toMatchObject({
      status: 'AWAITING_DEPOSIT',
      destinationChain: 'near',
      destinationNetwork: 'near-sandbox',
      privacyMode: 'public',
      requiresShielding: false,
    });
    expect(quotedRequests[quotedRequests.length - 1]).toMatchObject({
      destinationAsset: 'nep141:usdc.test.near',
      recipient: PUBLIC_ACC,
    });
  });

  it('rejects unsupported settlement networks and refuses silent confidential downgrade to Public or NEAR', async () => {
    const unsupported = await gql(
      'mutation($i: StartDepositInput!) { quoteDeposit(input: $i) { amountOut } }',
      { i: { origin: 'USDC_BASE', amount: '10', refundAddress: WALLET, settlementNetwork: 'polygon-mainnet' } },
      token(PUBLIC_UID),
    );
    expect(unsupported.body.errors?.[0]?.extensions?.code).toBe('BAD_INPUT');

    const downgradeNear = await gql(
      'mutation($i: StartDepositInput!) { quoteDeposit(input: $i) { amountOut } }',
      { i: { origin: 'USDC_BASE', amount: '10', refundAddress: WALLET, settlementNetwork: 'near-sandbox' } },
      token(CONF_UID),
    );
    expect(downgradeNear.body.errors?.[0]?.extensions?.code).toBe('BAD_INPUT');

    const downgradeStellarPub = await gql(
      'mutation($i: StartDepositInput!) { quoteDeposit(input: $i) { amountOut } }',
      { i: { origin: 'USDC_BASE', amount: '10', refundAddress: WALLET, destinationId: 'stellar-testnet:usdc:public' } },
      token(CONF_UID),
    );
    expect(downgradeStellarPub.body.errors?.[0]?.extensions?.code).toBe('BAD_INPUT');
  });

  it('records verified Stellar confidential settlement idempotently without touching public ledger', async () => {
    const depId = randomUUID();
    await db.admin.query(
      `insert into ops.deposits(
         id, uid, account_id, origin_asset, deposit_address, amount_in, min_amount_in, min_amount_out, quote, status,
         destination_chain, destination_network, destination_address, destination_usdc_contract, privacy_mode, requires_shielding
       ) values ($1, $2, $3, 'USDC_BASE', '0x1111111111111111111111111111111111111111', 10000000, 10000000, 98800000, '{}', 'SHIELDING_PENDING',
                 'stellar', 'stellar-testnet', $4, $5, 'confidential', true)`,
      [depId, CONF_UID, CONF_ACC, STELLAR_CUSTODY, `USDC:${STELLAR_ISSUER}`],
    );

    const first = await db.admin.query(
      'select * from ops.record_verified_stellar_confidential_deposit($1, $2, $3::numeric, $4, $5, $6::numeric)',
      [depId, STELLAR_TX_2, '99800000', 'soroban-shield-hash-1', `stellar-shield:${depId}:soroban-shield-hash-1`, '99800000'],
    );
    expect(first.rows[0]).toEqual({ credited: true, duplicate: false });

    // Public ledger for CONF_ACC MUST remain untouched (0 rows)
    const pubBal = await db.admin.query("select id from ledger.accounts where ref = $1 and domain = 'REAL'", [`wallet:${CONF_ACC}`]);
    expect(pubBal.rows).toHaveLength(0);

    // Replay is idempotent
    const replay = await db.admin.query(
      'select * from ops.record_verified_stellar_confidential_deposit($1, $2, $3::numeric, $4, $5, $6::numeric)',
      [depId, STELLAR_TX_2, '99800000', 'soroban-shield-hash-1', `stellar-shield:${depId}:soroban-shield-hash-1`, '99800000'],
    );
    expect(replay.rows[0]).toEqual({ credited: false, duplicate: true });
  });
});
