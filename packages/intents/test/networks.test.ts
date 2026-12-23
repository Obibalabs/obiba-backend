import { MAINNET_ORIGINS, ONECLICK_OFFICIAL_URL, ONECLICK_QUOTE_KEY, TIDEPOOL_NEAR_USDC, TIDEPOOL_ORIGINS, TIDEPOOL_QUOTE_KEY, TIDEPOOL_URL, defaultNetworkSet, depositNetworkProblem, originProblem, originsFor, validateOrigins, walletOrigins, type OriginAsset } from '../src';

const CIRCLE_USDC: Record<number, string> = {
  1: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
  8453: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  42161: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
};

describe('deposit network configuration', () => {
  it('lists Ethereum, Base and Arbitrum USDC with Circle addresses, six decimals and matching 1Click asset ids', () => {
    const wallets = walletOrigins(originsFor('mainnet'));
    expect(wallets.map((o) => [o.key, o.chainId])).toEqual([
      ['USDC_ETH', 1],
      ['USDC_BASE', 8453],
      ['USDC_ARB', 42161],
    ]);
    for (const o of wallets) {
      expect(o.token).toBe(CIRCLE_USDC[o.chainId!]!.toLowerCase());
      expect(o.decimals).toBe(6);
      expect(o.assetId).toContain(o.token);
      expect(o.assetId.endsWith('.omft.near')).toBe(true);
    }
  });

  it('keeps Tidepool test assets on test chains and never on mainnet ones', () => {
    const chains = walletOrigins(TIDEPOOL_ORIGINS).map((o) => o.chainId);
    expect(chains).toEqual([11155111, 84532, 421614]);
    for (const o of TIDEPOOL_ORIGINS) expect(o.assetId.endsWith('.tp-omft.testnet')).toBe(true);
    const mainnetAssets = new Set(MAINNET_ORIGINS.map((o) => o.assetId));
    expect(TIDEPOOL_ORIGINS.some((o) => mainnetAssets.has(o.assetId))).toBe(false);
    expect(originsFor('none')).toEqual([]);
  });

  it('rejects malformed or inconsistent origins', () => {
    const good = MAINNET_ORIGINS.find((o) => o.key === 'USDC_BASE')!;
    const bad = (over: Partial<OriginAsset>) => originProblem({ ...good, ...over } as OriginAsset);
    expect(bad({})).toBeNull();
    expect(bad({ chainId: 0 })).toBe('chainId');
    expect(bad({ chainId: 1.5 })).toBe('chainId');
    expect(bad({ token: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' })).toBe('token');
    expect(bad({ token: '0x' + '11'.repeat(20) })).toBe('token');
    expect(bad({ chain: 'tron' })).toBe('chainId');
    expect(bad({ decimals: 40 })).toBe('decimals');
    expect(bad({ network: 'Base Mainnet' })).toBe('network');
    expect(bad({ signedAssetIds: ['nep141:other'] })).toBe('assetId');
    expect(bad({ minUsd: 0 })).toBe('minUsd');
    expect(() => validateOrigins([good, good])).toThrow(/listed twice/);
    expect(() => validateOrigins([good, { ...good, key: 'USDC_BASE_2' }])).toThrow(/repeats chain 8453/);
  });

  it('allows Tidepool on a testnet server, never on NEAR mainnet, and keeps the official endpoint for mainnet', () => {
    const tide = { production: false, nearNetwork: 'testnet', oneclickUrl: TIDEPOOL_URL, quoteKey: TIDEPOOL_QUOTE_KEY, usdcContract: TIDEPOOL_NEAR_USDC };
    expect(depositNetworkProblem('tidepool', tide)).toBeNull();
    expect(depositNetworkProblem('tidepool', { ...tide, production: true })).toBeNull();
    expect(depositNetworkProblem('tidepool', { ...tide, nearNetwork: 'mainnet' })).toMatch(/NEAR mainnet/);
    expect(depositNetworkProblem('tidepool', { ...tide, production: true, nearNetwork: 'mainnet' })).toMatch(/NEAR mainnet/);
    expect(depositNetworkProblem('tidepool', { ...tide, oneclickUrl: ONECLICK_OFFICIAL_URL })).toMatch(/requires ONECLICK_BASE_URL/);
    expect(depositNetworkProblem('tidepool', { ...tide, quoteKey: ONECLICK_QUOTE_KEY })).toMatch(/Tidepool key/);
    expect(depositNetworkProblem('tidepool', { ...tide, usdcContract: 'usdc.fakes.testnet' })).toMatch(/own test USDC/);
    const main = { production: true, nearNetwork: 'mainnet', oneclickUrl: ONECLICK_OFFICIAL_URL, quoteKey: ONECLICK_QUOTE_KEY };
    expect(depositNetworkProblem('mainnet', main)).toBeNull();
    expect(depositNetworkProblem('mainnet', { ...main, oneclickUrl: TIDEPOOL_URL })).toMatch(/cannot serve mainnet/);
    expect(depositNetworkProblem('mainnet', { ...main, quoteKey: TIDEPOOL_QUOTE_KEY })).toMatch(/official 1Click key/);
    expect(depositNetworkProblem('mainnet', { ...main, nearNetwork: 'testnet' })).toMatch(/NEAR mainnet only/);
    expect(defaultNetworkSet('mainnet')).toBe('mainnet');
    expect(defaultNetworkSet('testnet')).toBe('none');
  });
});
