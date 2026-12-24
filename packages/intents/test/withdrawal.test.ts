import {
  SettlementVerifiers, chooseRoute, evmVerifier, routeLimits, routedAssets, slippageForMinimum, solanaVerifier, stellarVerifier, validRefundAddress, withdrawalNetworks,
  type DestinationAsset, type PayoutRail, type SettlementCheck, type WithdrawalAsset, type WithdrawalSource,
} from '../src';

const asset = (over: Partial<WithdrawalAsset>): WithdrawalAsset => ({
  key: 'USDC_STARKNET_DIRECT', symbol: 'USDC', decimals: 6, chain: 'starknet', network: 'starknet-sepolia', networkName: 'Starknet Sepolia', assetId: null,
  token: '0x1', issuer: null, native: false, confirmations: 1, ...over,
});
const starknetUsdc = asset({});
const stellarUsdc = asset({ key: 'USDC_STELLAR_DIRECT', chain: 'stellar', network: 'stellar-testnet', networkName: 'Stellar Testnet', issuer: 'G', token: null, decimals: 7 });
const stellarXlm = asset({ key: 'XLM_STELLAR', symbol: 'XLM', chain: 'stellar', network: 'stellar-testnet', assetId: 'nep141:xlm', native: true });
const baseUsdc = asset({ key: 'USDC_BASE_SEPOLIA', chain: 'evm', network: 'base-sepolia', assetId: 'nep141:base' });
const M = 1_000_000n;
const rail = (id: PayoutRail['id'], settles: PayoutRail['settles'], over: Partial<PayoutRail> = {}): PayoutRail =>
  ({ id, enabled: true, minUnits: M, maxUnits: 500n * M, roomUnits: 1000n * M, settles, ...over });
const rails = [
  rail('intents', (a) => a.assetId !== null), rail('direct', (a) => a.key === stellarUsdc.key), rail('starknet_direct', (a) => a.key === starknetUsdc.key),
];
const publicSource: WithdrawalSource = { kind: 'PUBLIC', providerId: null, network: 'starknet-sepolia', availableUnits: 100n * M, directUnits: 40n * M, directAssetKey: starknetUsdc.key, custodyAddress: null };
const savings: WithdrawalSource = { kind: 'SAVINGS', providerId: 'p', network: 'starknet-sepolia', availableUnits: 100n * M, directUnits: 100n * M, directAssetKey: starknetUsdc.key, custodyAddress: '0x77' };

describe('Withdrawal route choice', () => {
  test('same asset on the same network is a plain transfer, never a routed one', () => {
    expect(chooseRoute(publicSource, starknetUsdc, rails, 10n * M)).toMatchObject({ ok: true, route: { execution: 'ACCOUNT_TRANSFER', rail: null, sameAsset: true } });
    expect(chooseRoute(savings, starknetUsdc, rails, 10n * M)).toMatchObject({ ok: true, route: { execution: 'SAVINGS_DIRECT', rail: null } });
    expect(chooseRoute(publicSource, starknetUsdc, rails, 60n * M)).toMatchObject({ ok: true, route: { execution: 'LEDGER_PAYOUT', rail: 'starknet_direct' } });
    expect(chooseRoute({ ...publicSource, directUnits: 0n, directAssetKey: null }, stellarUsdc, rails, 10n * M)).toMatchObject({ ok: true, route: { rail: 'direct', sameAsset: true } });
  });

  test('another network or another token uses the routed rail', () => {
    expect(chooseRoute(publicSource, baseUsdc, rails, 10n * M)).toMatchObject({ ok: true, route: { execution: 'LEDGER_PAYOUT', rail: 'intents', sameAsset: false } });
    expect(chooseRoute(publicSource, stellarXlm, rails, 10n * M)).toMatchObject({ ok: true, route: { rail: 'intents' } });
    expect(chooseRoute(savings, baseUsdc, rails, 10n * M)).toMatchObject({ ok: true, route: { execution: 'SAVINGS_ROUTED', rail: 'intents' } });
  });

  test('a route that cannot run is not offered', () => {
    const off = rails.map((r) => (r.id === 'intents' ? { ...r, enabled: false } : r));
    expect(routeLimits(publicSource, baseUsdc, off)).toBeNull();
    expect(chooseRoute(publicSource, baseUsdc, off, 10n * M)).toMatchObject({ ok: false, problem: 'UNAVAILABLE' });
    expect(routeLimits(publicSource, baseUsdc, rails.map((r) => ({ ...r, roomUnits: M / 2n })))).toBeNull();
    expect(routeLimits({ ...savings, custodyAddress: null }, baseUsdc, rails)).toBeNull();
    expect(routeLimits({ ...savings, custodyAddress: null }, starknetUsdc, rails)).toEqual({ minUnits: 1n, maxUnits: 100n * M, sameAsset: true });
  });

  test('limits and balance are checked before a route is chosen', () => {
    expect(chooseRoute(publicSource, baseUsdc, rails, M / 2n)).toMatchObject({ ok: false, problem: 'BELOW_MINIMUM', minUnits: M });
    expect(chooseRoute(publicSource, baseUsdc, rails, 101n * M)).toMatchObject({ ok: false, problem: 'INSUFFICIENT_FUNDS' });
    expect(chooseRoute({ ...publicSource, availableUnits: 900n * M }, baseUsdc, rails, 501n * M)).toMatchObject({ ok: false, problem: 'ABOVE_MAXIMUM', maxUnits: 500n * M });
  });

  test('only destinations whose delivery can be checked are listed, once each', () => {
    const d = (key: string, chain: DestinationAsset['chain'], network: string, symbol = 'USDC') =>
      ({ key, chain, network, networkName: network, symbol, decimals: 6, assetId: 'nep141:' + key, tokenAddress: '0x1', confirmations: 6 }) as unknown as DestinationAsset;
    const routed = routedAssets([d('USDC_BASE', 'evm', 'base-sepolia'), d('USDC_NEAR', 'near', 'near-testnet'), d('USDC_STELLAR', 'stellar', 'stellar-testnet'), d('XLM', 'stellar', 'stellar-testnet', 'XLM')],
      new Set(['base-sepolia', 'stellar-testnet']));
    expect(routed.map((a) => a.key)).toEqual(['USDC_BASE', 'USDC_STELLAR', 'XLM']);
    const networks = withdrawalNetworks([starknetUsdc, stellarUsdc], routed);
    expect(networks.map((n) => [n.key, n.assets.map((a) => a.key)])).toEqual([
      ['starknet-sepolia', ['USDC_STARKNET_DIRECT']], ['stellar-testnet', ['USDC_STELLAR_DIRECT', 'XLM']], ['base-sepolia', ['USDC_BASE']],
    ]);
  });

  test('the slippage sent to the router never allows less than the accepted minimum', () => {
    expect(slippageForMinimum(1_000_000n, 990_000n, 100)).toBe(100);
    expect(slippageForMinimum(1_000_000n, 995_001n, 100)).toBe(49);
    expect(slippageForMinimum(1_000_000n, 1_000_000n, 100)).toBe(0);
    expect(slippageForMinimum(980_000n, 990_000n, 100)).toBeNull();
  });

  test('an address for another network is refused', () => {
    expect(validRefundAddress('stellar', '0x1111111111111111111111111111111111111111')).toBe(false);
    expect(validRefundAddress('evm', 'GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR')).toBe(false);
    expect(validRefundAddress('solana', '0x1111111111111111111111111111111111111111')).toBe(false);
  });
});

describe('Delivery evidence', () => {
  const hash = '0x' + 'a'.repeat(64);
  const to = '0x' + '1'.repeat(40);
  const check = (over: Partial<SettlementCheck> = {}): SettlementCheck =>
    ({ hashes: [hash], network: 'base-sepolia', token: '0x' + '3'.repeat(40), issuer: null, symbol: 'USDC', native: false, recipient: to, minAmount: 100n, confirmations: 2, ...over });
  const pad = (a: string) => '0x' + a.slice(2).padStart(64, '0');
  const rpc = (receipt: unknown, head = '0x10') => ({ call: async (method: string) => (method === 'eth_blockNumber' ? head : receipt) as never });
  const receipt = (recipient: string, amount: bigint, status = '0x1') => ({
    status, blockNumber: '0x5', logs: [{ address: '0x' + '3'.repeat(40), topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', pad('0x' + '9'.repeat(40)), pad(recipient)], data: pad('0x' + amount.toString(16)) }],
  });

  test('an EVM delivery needs the right token, wallet, amount and confirmations', async () => {
    expect(await evmVerifier('base-sepolia', rpc(receipt(to, 100n))).verify(check())).toMatchObject({ state: 'verified', txHash: hash, amount: 100n });
    expect(await evmVerifier('base-sepolia', rpc(receipt(to, 99n))).verify(check())).toMatchObject({ state: 'mismatch' });
    expect(await evmVerifier('base-sepolia', rpc(receipt('0x' + '2'.repeat(40), 100n))).verify(check())).toMatchObject({ state: 'mismatch' });
    expect(await evmVerifier('base-sepolia', rpc(receipt(to, 100n, '0x0'))).verify(check())).toMatchObject({ state: 'mismatch', reason: 'reverted' });
    expect(await evmVerifier('base-sepolia', rpc(receipt(to, 100n), '0x5')).verify(check())).toEqual({ state: 'pending' });
    expect(await evmVerifier('base-sepolia', rpc(null)).verify(check())).toEqual({ state: 'pending' });
  });

  test('hashes from other chains are ignored and no hash means not settled yet', async () => {
    expect(await evmVerifier('base-sepolia', rpc(receipt(to, 100n))).verify(check({ hashes: ['6vPnearhash'] }))).toEqual({ state: 'pending' });
    expect(await stellarVerifier('stellar-testnet', 'https://horizon.example').verify(check({ hashes: [] }))).toEqual({ state: 'pending' });
  });

  test('a network without a verifier never counts as delivered', async () => {
    expect(await new SettlementVerifiers([]).verify(check({ network: 'near-testnet' }))).toEqual({ state: 'mismatch', reason: 'unsupported_network' });
  });

  test('a Solana delivery is measured from balance changes', async () => {
    const wallet = '4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T';
    const signature = '5'.repeat(88);
    const row = (amount: string) => [{ owner: wallet, mint: 'MintA', uiTokenAmount: { amount } }];
    const respond = (meta: unknown) => (async () => new Response(JSON.stringify({ result: { meta, transaction: { message: { accountKeys: [{ pubkey: wallet }] } } } }))) as unknown as typeof fetch;
    const base = check({ network: 'solana-devnet', hashes: [signature], token: 'MintA', recipient: wallet });
    const meta = { err: null, preBalances: [10], postBalances: [210], preTokenBalances: row('5'), postTokenBalances: row('105') };
    expect(await solanaVerifier('solana-devnet', 'https://rpc', respond(meta)).verify(base)).toMatchObject({ state: 'verified', amount: 100n });
    expect(await solanaVerifier('solana-devnet', 'https://rpc', respond(meta)).verify({ ...base, native: true })).toMatchObject({ state: 'verified', amount: 200n });
    expect(await solanaVerifier('solana-devnet', 'https://rpc', respond({ ...meta, postTokenBalances: row('50') })).verify(base)).toMatchObject({ state: 'mismatch' });
    expect(await solanaVerifier('solana-devnet', 'https://rpc', respond({ ...meta, err: {} })).verify(base)).toMatchObject({ state: 'mismatch', reason: 'reverted' });
  });
});
