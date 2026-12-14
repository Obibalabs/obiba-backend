import { createServer, type Server } from 'node:http';
import {
  OneClickClient,
  TidepoolCatalog,
  buildDynamicDestinations,
  buildDynamicOrigins,
  checkSignedQuote,
  computeExchangeRate,
  formatTokenUnits,
  stellarOk,
  validRefundAddress,
  verifyEvmNativeTransfer,
  verifyStellarTransfer,
  type OneClickToken,
  type QuoteResponse,
} from '../src';

const STELLAR_ISSUER = 'GDXABUSRHP4YA5CELHLNJQ4M3TX2BSJ6PEMDFCG2RA4PQLAQLRMFFQAN';
const STELLAR_DEPOSIT = 'GBWLJSU3XF6NKHBY25VSDVVKIYS2ATCHHUVYLNWSARHLOLDDXSP2BA4Z';
const NEAR_USDC = 'nep141:usdc.tidepool-sandbox.testnet';

const SAMPLE_TOKENS: OneClickToken[] = [
  { assetId: NEAR_USDC, decimals: 6, blockchain: 'near', symbol: 'USDC', price: 1.00067, contractAddress: 'usdc.tidepool-sandbox.testnet' },
  { assetId: 'nep141:usdt.tidepool-sandbox.testnet', decimals: 6, blockchain: 'near', symbol: 'USDT', price: 0.99919, contractAddress: 'usdt.tidepool-sandbox.testnet' },
  { assetId: 'nep141:base-0x38d81431b9f76d9699af7517040d5221d9dea252.tp-omft.testnet', decimals: 6, blockchain: 'base', symbol: 'USDC', price: 1.00067, contractAddress: '0x38d81431B9f76d9699AF7517040D5221D9dEA252' },
  { assetId: 'nep141:base-0xc15cf5600225302675604310094f134e88705e62.tp-omft.testnet', decimals: 6, blockchain: 'base', symbol: 'USDT', price: 0.99919, contractAddress: '0xC15Cf5600225302675604310094f134e88705E62' },
  { assetId: 'nep141:base.tp-omft.testnet', decimals: 18, blockchain: 'base', symbol: 'ETH', price: 1471.69, contractAddress: null },
  { assetId: 'nep141:stellar.tp-omft.testnet', decimals: 7, blockchain: 'stellar', symbol: 'XLM', price: 0.1193, contractAddress: null },
  { assetId: 'nep141:stellar-0da9087074a12ebeb5dcdc8bcf33cf163ab498fc.tp-omft.testnet', decimals: 7, blockchain: 'stellar', symbol: 'USDC', price: 1.00067, contractAddress: STELLAR_ISSUER },
  { assetId: 'nep141:sol.tp-omft.testnet', decimals: 9, blockchain: 'sol', symbol: 'SOL', price: 59.34, contractAddress: null },
  { assetId: 'nep141:unknown.tp-omft.testnet', decimals: 6, blockchain: 'marschain', symbol: 'MARS', price: 1, contractAddress: null },
];

describe('Tidepool dynamic token and network discovery', () => {
  it('builds origins for supported chains, excludes destination USDC, and sets MEMO mode on Stellar', () => {
    const origins = buildDynamicOrigins(SAMPLE_TOKENS, { destinationAssetId: NEAR_USDC, isTestnet: true });
    expect(origins.map((o) => o.key)).toEqual([
      'USDT_NEAR',
      'USDC_BASE_SEPOLIA',
      'USDT_BASE_SEPOLIA',
      'ETH_BASE_SEPOLIA',
      'XLM_STELLAR',
      'USDC_STELLAR',
      'SOL_SOL',
    ]);
    const xlm = origins.find((o) => o.key === 'XLM_STELLAR')!;
    expect(xlm.chain).toBe('stellar');
    expect(xlm.depositMode).toBe('MEMO');
    expect(xlm.native).toBe(true);
    expect(xlm.decimals).toBe(7);

    const stellarUsdc = origins.find((o) => o.key === 'USDC_STELLAR')!;
    expect(stellarUsdc.issuer).toBe(STELLAR_ISSUER);
    expect(stellarUsdc.depositMode).toBe('MEMO');
    expect(stellarUsdc.native).toBe(false);

    const baseUsdt = origins.find((o) => o.key === 'USDT_BASE_SEPOLIA')!;
    expect(baseUsdt.chainId).toBe(84532);
    expect(baseUsdt.token).toBe('0xc15cf5600225302675604310094f134e88705e62');

    const baseEth = origins.find((o) => o.key === 'ETH_BASE_SEPOLIA')!;
    expect(baseEth.native).toBe(true);
    expect(baseEth.token).toBeUndefined();
    expect(baseEth.chainId).toBe(84532);
  });

  it('builds withdrawable destinations including EVM, Stellar, Solana and NEAR', () => {
    const dests = buildDynamicDestinations(SAMPLE_TOKENS, { sourceAssetId: NEAR_USDC, isTestnet: true });
    expect(dests.map((d) => d.key)).toEqual([
      'USDT_NEAR',
      'USDC_BASE_SEPOLIA',
      'USDT_BASE_SEPOLIA',
      'ETH_BASE_SEPOLIA',
      'XLM_STELLAR',
      'USDC_STELLAR',
      'SOL_SOL',
    ]);
    const stellarUsdc = dests.find((d) => d.key === 'USDC_STELLAR')!;
    expect(stellarUsdc.chain).toBe('stellar');
    expect(stellarUsdc.issuer).toBe(STELLAR_ISSUER);
    expect(stellarUsdc.decimals).toBe(7);
  });

  it('caches discovered tokens with TTL and falls back cleanly on error', async () => {
    let calls = 0;
    let now = 1_000;
    let fail = false;
    const catalog = new TidepoolCatalog(
      {
        tokens: async () => {
          calls += 1;
          if (fail) throw new Error('offline');
          return SAMPLE_TOKENS;
        },
      },
      {
        destinationAssetId: NEAR_USDC,
        isTestnet: true,
        fallbackOrigins: [],
        fallbackDestinations: [],
        ttlMs: 60_000,
        now: () => now,
      },
    );

    const first = await catalog.origins();
    const second = await catalog.origins();
    expect(first.length).toBe(7);
    expect(second.length).toBe(7);
    expect(calls).toBe(1);

    now += 61_000;
    fail = true;
    const stale = await catalog.origins();
    expect(stale.length).toBe(7);
    expect(calls).toBe(2);
  });

  it('fetches /v0/tokens over OneClickClient', async () => {
    const server: Server = createServer((req, res) => {
      if (req.url === '/v0/tokens') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(SAMPLE_TOKENS));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const tokens = await new OneClickClient(base, undefined).tokens();
      expect(tokens).toHaveLength(SAMPLE_TOKENS.length);
      expect(tokens[5]?.blockchain).toBe('stellar');
    } finally {
      server.close();
    }
  });
});

describe('Stellar and multi-chain address validation', () => {
  it('validates Stellar Ed25519 StrKey checksums accurately', () => {
    expect(stellarOk(STELLAR_ISSUER)).toBe(true);
    expect(stellarOk(STELLAR_DEPOSIT)).toBe(true);
    expect(stellarOk(STELLAR_ISSUER.slice(0, -1) + 'M')).toBe(false);
    expect(stellarOk('C' + STELLAR_ISSUER.slice(1))).toBe(false);
    expect(stellarOk('not-a-stellar-address')).toBe(false);
  });

  it.each([
    ['stellar', STELLAR_ISSUER, true],
    ['stellar', 'GBADCHECKSUMAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', false],
    ['sui', '0x' + 'ab'.repeat(32), true],
    ['sui', '0x1234', false],
    ['btc', 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx', true],
    ['btc', '0x1234', false],
    ['xrp', 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh', true],
    ['xrp', 'invalid', false],
  ] as const)('validRefundAddress(%s, %s) -> %s', (chain, addr, expected) => {
    expect(validRefundAddress(chain, addr)).toBe(expected);
  });
});

describe('MEMO deposit quote enforcement', () => {
  it('rejects a live Stellar MEMO quote without depositMemo', () => {
    const fakeQuote: QuoteResponse = {
      correlationId: 'cid-1',
      timestamp: new Date().toISOString(),
      signature: 'ed25519:11111111111111111111111111111111111111111111',
      quoteRequest: {
        dry: false,
        swapType: 'EXACT_INPUT',
        originAsset: 'nep141:stellar.tp-omft.testnet',
        destinationAsset: NEAR_USDC,
        depositMode: 'MEMO',
      },
      quote: { depositAddress: STELLAR_DEPOSIT },
    };
    const res = checkSignedQuote(fakeQuote, { depositMode: 'MEMO' }, { signedAssetIds: ['nep141:stellar.tp-omft.testnet'] });
    expect(res.ok).toBe(false);
  });
});

describe('Stellar and EVM native withdrawal verification', () => {
  const hash = 'a'.repeat(64);

  it('verifies native XLM and issued USDC Stellar payments via Horizon', async () => {
    const makeFetch = (txStatus: number, txBody: unknown, opsBody: unknown): typeof fetch =>
      (async (url: string | URL | Request) => {
        const s = String(url);
        if (s.endsWith('/operations?limit=50')) {
          return new Response(JSON.stringify(opsBody), { status: 200 });
        }
        return new Response(JSON.stringify(txBody), { status: txStatus });
      }) as typeof fetch;

    const okXlm = await verifyStellarTransfer(
      'https://horizon-testnet.stellar.org',
      { txHash: hash, recipient: STELLAR_DEPOSIT, minAmount: 800_000_000n, assetCode: 'XLM' },
      makeFetch(200, { successful: true, ledger: 512 }, { _embedded: { records: [{ type: 'payment', to: STELLAR_DEPOSIT, amount: '83.5010046', asset_type: 'native', transaction_successful: true }] } }),
    );
    expect(okXlm).toEqual({ ok: true, amount: 835_010_046n, ledger: 512n });

    const okUsdc = await verifyStellarTransfer(
      'https://horizon-testnet.stellar.org',
      { txHash: hash, recipient: STELLAR_DEPOSIT, minAmount: 9_900_000n, assetCode: 'USDC', assetIssuer: STELLAR_ISSUER },
      makeFetch(200, { successful: true, ledger: 513 }, { _embedded: { records: [{ type: 'payment', to: STELLAR_DEPOSIT, amount: '9.9740000', asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: STELLAR_ISSUER, transaction_successful: true }] } }),
    );
    expect(okUsdc).toEqual({ ok: true, amount: 99_740_000n, ledger: 513n });

    const short = await verifyStellarTransfer(
      'https://horizon-testnet.stellar.org',
      { txHash: hash, recipient: STELLAR_DEPOSIT, minAmount: 1_000_000_000n, assetCode: 'XLM' },
      makeFetch(200, { successful: true, ledger: 514 }, { _embedded: { records: [{ type: 'payment', to: STELLAR_DEPOSIT, amount: '10.0000000', asset_type: 'native', transaction_successful: true }] } }),
    );
    expect(short).toEqual({ ok: false, reason: 'amount', final: true });

    const missing = await verifyStellarTransfer(
      'https://horizon-testnet.stellar.org',
      { txHash: hash, recipient: STELLAR_DEPOSIT, minAmount: 1n, assetCode: 'XLM' },
      makeFetch(404, {}, {}),
    );
    expect(missing).toEqual({ ok: false, reason: 'not_found', final: false });
  });

  it('verifies EVM native ETH transfers', async () => {
    const recipient = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
    const txHash = '0x' + '2'.repeat(64);
    const rpc = {
      call: async <T>(method: string): Promise<T> => {
        if (method === 'eth_blockNumber') return '0x64' as T;
        if (method === 'eth_getTransactionReceipt') return { status: '0x1', blockNumber: '0x50' } as T;
        return { to: recipient, value: '0x' + (5_000_000_000_000_000n).toString(16) } as T;
      },
    };
    const r = await verifyEvmNativeTransfer(rpc, { txHash, recipient, minAmount: 4_000_000_000_000_000n, confirmations: 6 });
    expect(r).toEqual({ ok: true, amount: 5_000_000_000_000_000n, blockNumber: 80n });
  });
});

describe('Decimal formatting and exchange rate math', () => {
  it('formats token units and computes exact exchange rates across different decimals', () => {
    expect(formatTokenUnits('1000000000', 7)).toBe('100');
    expect(formatTokenUnits('835010046', 7)).toBe('83.5010046');
    expect(formatTokenUnits('11796337', 6)).toBe('11.796337');
    expect(computeExchangeRate('1000000000', 7, '11796337', 6)).toBe('0.11796337');
    expect(computeExchangeRate('10000000', 6, '835010046', 7)).toBe('8.35010046');
  });
});
