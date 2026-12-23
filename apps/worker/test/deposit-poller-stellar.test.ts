import pino from 'pino';
import type { Pool, PoolClient } from 'pg';
import { DepositPoller } from '../src/core';

const STELLAR_ISSUER = 'GDXABUSRHP4YA5CELHLNJQ4M3TX2BSJ6PEMDFCG2RA4PQLAQLRMFFQAN';
const STELLAR_CUSTODY = 'GCT6DES6YATYWLLCICJHXACMWQE37Z6TXV3A3KCTJ6J7YYI5SSBOCCSN';
const STELLAR_TX = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';

function makeMockPool(rows: Record<string, unknown>[]) {
  const queries: Array<{ sql: string; params?: unknown[] }> = [];
  const client = {
    query: jest.fn(async (sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      if (sql.includes('update ops.deposits') && sql.includes('returning id')) {
        return { rows: [{ id: (params ?? [])[0] }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    }),
    release: jest.fn(),
  };
  const pool = {
    query: jest.fn(async (sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      if (sql.includes('from ops.deposits where status = any')) {
        return { rows, rowCount: rows.length };
      }
      return { rows: [], rowCount: 1 };
    }),
    connect: jest.fn(async () => client as unknown as PoolClient),
  };
  return { pool: pool as unknown as Pool, queries };
}

function mockHorizon(opts: { to?: string; issuer?: string; amount?: string; successful?: boolean } = {}): typeof fetch {
  return (async (url: string | URL | Request) => {
    if (String(url).includes('/operations')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          _embedded: {
            records: [
              {
                type: 'payment',
                to: opts.to ?? STELLAR_CUSTODY,
                asset_type: 'credit_alphanum4',
                asset_code: 'USDC',
                asset_issuer: opts.issuer ?? STELLAR_ISSUER,
                amount: opts.amount ?? '10.0000000',
              },
            ],
          },
        }),
      } as Response;
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ successful: opts.successful ?? true, ledger: 555000 }),
    } as Response;
  }) as typeof fetch;
}

describe('DepositPoller Stellar & NEAR settlement routing', () => {
  const log = pino({ level: 'silent' });

  test('verifies Stellar Public USDC on Horizon and invokes ops.credit_verified_stellar_public_deposit without NEAR ingest', async () => {
    const { pool, queries } = makeMockPool([
      {
        id: 'dep-stellar-pub-1',
        uid: 'u1',
        deposit_address: '0x2222222222222222222222222222222222222222',
        deposit_memo: null,
        status: 'VERIFYING_SETTLEMENT',
        tx_hashes: [],
        origin_asset: 'USDC_BASE_SEPOLIA',
        amount_formatted: '10',
        source_chain_id: '84532',
        source_network: 'base-sepolia',
        source_asset: 'USDC',
        refund_address: '0x1111111111111111111111111111111111111111',
        provider_status: 'SUCCESS',
        check_failures: 0,
        destination_network: 'stellar-testnet',
        destination_chain: 'stellar',
        destination_address: STELLAR_CUSTODY,
        destination_usdc_contract: `USDC:${STELLAR_ISSUER}`,
        destination_tx_hash: STELLAR_TX,
        min_amount_out: '99000000',
        requires_shielding: false,
        privacy_mode: 'public',
        stale: false,
        expired: false,
      },
    ]);
    const oneclick = {
      status: jest.fn(async () => ({
        status: 'SUCCESS',
        swapDetails: {
          originChainTxHashes: [{ hash: '0xsrc1' }],
          destinationChainTxHashes: [{ hash: STELLAR_TX }],
        },
      })),
    };
    const published: unknown[] = [];
    const publisher = { publish: jest.fn(async (_c: string, msg: string) => { published.push(JSON.parse(msg)); return 1; }) };

    const poller = new DepositPoller(pool, oneclick as never, 'intents.testnet', log, publisher, {
      horizonUrl: 'https://horizon-testnet.stellar.org',
      fetchImpl: mockHorizon({ amount: '10.0000000' }),
    });

    const moved = await poller.pollBatch(10);
    expect(moved).toBe(1);
    const creditCall = queries.find((q) => q.sql.includes('credit_verified_stellar_public_deposit'));
    expect(creditCall).toBeDefined();
    expect(creditCall?.params).toEqual([
      'dep-stellar-pub-1',
      STELLAR_TX,
      '100000000',
      '555000',
      STELLAR_CUSTODY,
      `USDC:${STELLAR_ISSUER}`,
    ]);
    // Must never enqueue NEAR ingest for a Stellar deposit
    expect(queries.some((q) => q.sql.includes('infra.outbox'))).toBe(false);
    expect(published).toContainEqual(expect.objectContaining({ id: 'dep-stellar-pub-1', status: 'CREDITED' }));
  });

  test('verifies Stellar Confidential USDC and moves it to SHIELDING_PENDING without public ledger credit or network switch', async () => {
    const { pool, queries } = makeMockPool([
      {
        id: 'dep-stellar-conf-1',
        uid: 'u2',
        deposit_address: '0x3333333333333333333333333333333333333333',
        deposit_memo: null,
        status: 'VERIFYING_SETTLEMENT',
        tx_hashes: [],
        origin_asset: 'USDT_BASE_SEPOLIA',
        amount_formatted: '10',
        source_chain_id: '84532',
        source_network: 'base-sepolia',
        source_asset: 'USDT',
        refund_address: '0x1111111111111111111111111111111111111111',
        provider_status: 'SUCCESS',
        check_failures: 0,
        destination_network: 'stellar-testnet',
        destination_chain: 'stellar',
        destination_address: STELLAR_CUSTODY,
        destination_usdc_contract: `USDC:${STELLAR_ISSUER}`,
        destination_tx_hash: STELLAR_TX,
        min_amount_out: '99000000',
        requires_shielding: true,
        privacy_mode: 'confidential',
        stale: false,
        expired: false,
      },
    ]);
    const oneclick = {
      status: jest.fn(async () => ({
        status: 'SUCCESS',
        swapDetails: {
          originChainTxHashes: [{ hash: '0xsrc2' }],
          destinationChainTxHashes: [{ hash: STELLAR_TX }],
        },
      })),
    };
    const poller = new DepositPoller(pool, oneclick as never, 'intents.testnet', log, undefined, {
      horizonUrl: 'https://horizon-testnet.stellar.org',
      fetchImpl: mockHorizon({ amount: '10.0000000' }),
    });

    const moved = await poller.pollBatch(10);
    expect(moved).toBe(1);
    expect(queries.some((q) => q.sql.includes('credit_verified_stellar_public_deposit'))).toBe(false);
    expect(queries.some((q) => q.sql.includes("status = 'SHIELDING_PENDING'"))).toBe(true);
    expect(queries.some((q) => /destination_network\s*=|destination_chain\s*=/.test(q.sql))).toBe(false);
  });

  test('rejects wrong-issuer Stellar transfer to REVIEW_REQUIRED and never credits', async () => {
    const { pool, queries } = makeMockPool([
      {
        id: 'dep-stellar-bad-issuer',
        uid: 'u3',
        deposit_address: '0x4444444444444444444444444444444444444444',
        deposit_memo: null,
        status: 'VERIFYING_SETTLEMENT',
        tx_hashes: [],
        origin_asset: 'USDC_BASE_SEPOLIA',
        amount_formatted: '10',
        source_chain_id: '84532',
        source_network: 'base-sepolia',
        source_asset: 'USDC',
        refund_address: '0x1111111111111111111111111111111111111111',
        provider_status: 'SUCCESS',
        check_failures: 0,
        destination_network: 'stellar-testnet',
        destination_chain: 'stellar',
        destination_address: STELLAR_CUSTODY,
        destination_usdc_contract: `USDC:${STELLAR_ISSUER}`,
        destination_tx_hash: STELLAR_TX,
        min_amount_out: '99000000',
        requires_shielding: false,
        privacy_mode: 'public',
        stale: false,
        expired: false,
      },
    ]);
    const oneclick = {
      status: jest.fn(async () => ({
        status: 'SUCCESS',
        swapDetails: {
          originChainTxHashes: [{ hash: '0xsrc3' }],
          destinationChainTxHashes: [{ hash: STELLAR_TX }],
        },
      })),
    };
    const poller = new DepositPoller(pool, oneclick as never, 'intents.testnet', log, undefined, {
      horizonUrl: 'https://horizon-testnet.stellar.org',
      fetchImpl: mockHorizon({ issuer: STELLAR_CUSTODY }),
    });

    await poller.pollBatch(10);
    expect(queries.some((q) => q.sql.includes('credit_verified_stellar_public_deposit'))).toBe(false);
    expect(queries.some((q) => q.params?.includes('REVIEW_REQUIRED'))).toBe(true);
  });

  test('preserves NEAR deposit ingestion path untouched when destination_chain is near', async () => {
    const { pool, queries } = makeMockPool([
      {
        id: 'dep-near-pub-1',
        uid: 'u4',
        deposit_address: '0x5555555555555555555555555555555555555555',
        deposit_memo: null,
        status: 'CONVERTING',
        tx_hashes: [],
        origin_asset: 'USDT_BASE_SEPOLIA',
        amount_formatted: '10',
        source_chain_id: '84532',
        source_network: 'base-sepolia',
        source_asset: 'USDT',
        refund_address: '0x1111111111111111111111111111111111111111',
        provider_status: 'PROCESSING',
        check_failures: 0,
        destination_network: 'near-testnet',
        destination_chain: 'near',
        destination_address: 'alice.testnet',
        destination_usdc_contract: 'usdc.tidepool-sandbox.testnet',
        destination_tx_hash: null,
        min_amount_out: '9900000',
        requires_shielding: false,
        privacy_mode: 'public',
        stale: false,
        expired: false,
      },
    ]);
    const oneclick = {
      status: jest.fn(async () => ({
        status: 'SUCCESS',
        swapDetails: {
          originChainTxHashes: [{ hash: '0xsrc-near' }],
          destinationChainTxHashes: [{ hash: 'NearTxHash111111111111111111111111111111111' }],
        },
      })),
    };
    const poller = new DepositPoller(pool, oneclick as never, 'intents.testnet', log);
    const moved = await poller.pollBatch(10);
    expect(moved).toBe(1);
    expect(queries.some((q) => q.sql.includes('credit_verified_stellar_public_deposit'))).toBe(false);
    expect(queries.some((q) => q.sql.includes('infra.outbox'))).toBe(true);
  });

  test('settles an outside-wallet checkout payment only through the checkout credit, without Add Money emails', async () => {
    const row = {
      id: 'dep-checkout-1', uid: 'merchant-1', checkout_id: 'e'.repeat(24), deposit_address: '0x4444444444444444444444444444444444444444', deposit_memo: null,
      status: 'VERIFYING_SETTLEMENT', tx_hashes: [], origin_asset: 'USDC_BASE', amount_formatted: '10.05', source_chain_id: '8453', source_network: 'base',
      source_asset: 'USDC', refund_address: '0x1111111111111111111111111111111111111111', provider_status: 'SUCCESS', check_failures: 0,
      destination_network: 'stellar-testnet', destination_chain: 'stellar', destination_address: STELLAR_CUSTODY, destination_usdc_contract: `USDC:${STELLAR_ISSUER}`,
      destination_tx_hash: STELLAR_TX, min_amount_out: '100000000', requires_shielding: false, privacy_mode: 'public', stale: false, expired: false,
    };
    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    const client = {
      query: jest.fn(async (sql: string, params?: unknown[]) => {
        queries.push({ sql, params });
        if (sql.includes('credit_verified_stellar_checkout_deposit')) return { rows: [{ s: 'CREDITED' }], rowCount: 1 };
        return { rows: [], rowCount: 1 };
      }),
      release: jest.fn(),
    };
    const pool = {
      query: jest.fn(async (sql: string, params?: unknown[]) => {
        queries.push({ sql, params });
        if (sql.includes('from ops.deposits where status = any')) return { rows: [row], rowCount: 1 };
        return { rows: [], rowCount: 1 };
      }),
      connect: jest.fn(async () => client as unknown as PoolClient),
    } as unknown as Pool;
    const oneclick = { status: jest.fn(async () => ({ status: 'SUCCESS', swapDetails: { originChainTxHashes: [{ hash: '0xsrc' }], destinationChainTxHashes: [{ hash: STELLAR_TX }] } })) };
    const published: Array<Record<string, unknown>> = [];
    const publisher = { publish: jest.fn(async (_c: string, msg: string) => { published.push(JSON.parse(msg)); return 1; }) };
    const poller = new DepositPoller(pool, oneclick as never, 'intents.testnet', log, publisher, { horizonUrl: 'https://horizon-testnet.stellar.org', fetchImpl: mockHorizon({ amount: '10.0000000' }) });
    expect(await poller.pollBatch(10)).toBe(1);
    const call = queries.find((q) => q.sql.includes('credit_verified_stellar_checkout_deposit'));
    expect(call?.params).toEqual(['dep-checkout-1', STELLAR_TX, '100000000', '555000', STELLAR_CUSTODY, `USDC:${STELLAR_ISSUER}`]);
    expect(queries.some((q) => q.sql.includes('credit_verified_stellar_public_deposit'))).toBe(false);
    expect(queries.some((q) => q.sql.includes('infra.outbox'))).toBe(false);
    expect(published).toContainEqual(expect.objectContaining({ id: 'e'.repeat(24), status: 'PAID', kind: 'invoice' }));
  });

  test('never credits a checkout when the Stellar payment went somewhere else', async () => {
    const { pool, queries } = makeMockPool([
      {
        id: 'dep-checkout-2', uid: 'merchant-1', checkout_id: 'f'.repeat(24), deposit_address: '0x5555555555555555555555555555555555555555', deposit_memo: null,
        status: 'VERIFYING_SETTLEMENT', tx_hashes: [], origin_asset: 'USDC_BASE', amount_formatted: '10.05', source_chain_id: '8453', source_network: 'base',
        source_asset: 'USDC', refund_address: '0x1111111111111111111111111111111111111111', provider_status: 'SUCCESS', check_failures: 0,
        destination_network: 'stellar-testnet', destination_chain: 'stellar', destination_address: STELLAR_CUSTODY, destination_usdc_contract: `USDC:${STELLAR_ISSUER}`,
        destination_tx_hash: STELLAR_TX, min_amount_out: '100000000', requires_shielding: false, privacy_mode: 'public', stale: false, expired: false,
      },
    ]);
    const oneclick = { status: jest.fn(async () => ({ status: 'SUCCESS', swapDetails: { originChainTxHashes: [{ hash: '0xsrc' }], destinationChainTxHashes: [{ hash: STELLAR_TX }] } })) };
    const poller = new DepositPoller(pool, oneclick as never, 'intents.testnet', log, { publish: jest.fn(async () => 1) }, {
      horizonUrl: 'https://horizon-testnet.stellar.org',
      fetchImpl: mockHorizon({ to: 'GBWLJSU3XF6NKHBY25VSDVVKIYS2ATCHHUVYLNWSARHLOLDDXSP2BA4Z', amount: '10.0000000' }),
    });
    await poller.pollBatch(10);
    expect(queries.some((q) => q.sql.includes('credit_verified_stellar_checkout_deposit'))).toBe(false);
  });
});
