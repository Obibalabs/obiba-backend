import {
  OneClickError, SettlementVerifiers, bitcoinVerifier, buildDynamicDestinations, liveRouteLimits, nearVerifier, probeLadder, routedPayoutNetwork, suiVerifier, TESTNET_SETTLEMENT_URLS, validPayoutAddress, xrpVerifier, chooseCombinedRoute, chooseRoute, combinedLimits, evmVerifier, routeLimits, routedAssets, slippageForMinimum, solanaVerifier, stellarVerifier, validRefundAddress, withdrawalNetworks,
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

describe('One withdrawal from several places', () => {
  const second: WithdrawalSource = { ...savings, providerId: 'q', network: 'stellar-testnet', availableUnits: null, directAssetKey: stellarUsdc.key, custodyAddress: 'G' };
  const parts = (a: bigint, b: bigint) => [{ source: savings, units: a * M }, { source: second, units: b * M }];

  test('collects every part and pays out on one rail for the full amount', () => {
    expect(chooseCombinedRoute(parts(2n, 6n), baseUsdc, rails, 8n * M)).toMatchObject({ ok: true, route: { execution: 'COMBINED', rail: 'intents' } });
    expect(chooseCombinedRoute(parts(2n, 6n), starknetUsdc, rails, 8n * M)).toMatchObject({ ok: true, route: { execution: 'COMBINED', rail: 'starknet_direct', sameAsset: true } });
  });

  test('refuses parts that do not add up, repeat a source, overdraw or cannot be collected', () => {
    expect(chooseCombinedRoute(parts(2n, 5n), baseUsdc, rails, 8n * M)).toMatchObject({ ok: false, problem: 'UNAVAILABLE' });
    expect(chooseCombinedRoute([{ source: savings, units: M }, { source: savings, units: M }], baseUsdc, rails, 2n * M)).toMatchObject({ ok: false, problem: 'UNAVAILABLE' });
    expect(chooseCombinedRoute(parts(101n, 1n), baseUsdc, rails, 102n * M)).toMatchObject({ ok: false, problem: 'INSUFFICIENT_FUNDS' });
    expect(chooseCombinedRoute([{ source: savings, units: M }, { source: { ...second, custodyAddress: null }, units: M }], baseUsdc, rails, 2n * M)).toMatchObject({ ok: false, problem: 'UNAVAILABLE' });
  });

  test('the total, not each part, must fit the payout limits', () => {
    expect(combinedLimits(savings, baseUsdc, rails)).toEqual({ minUnits: M, maxUnits: 500n * M });
    expect(combinedLimits(publicSource, baseUsdc, rails)).toBeNull();
    expect(chooseCombinedRoute([{ source: savings, units: M / 2n }, { source: second, units: M / 2n }], baseUsdc, rails, M)).toMatchObject({ ok: true });
    expect(chooseCombinedRoute(parts(1n, 500n), baseUsdc, rails, 501n * M)).toMatchObject({ ok: false, problem: 'ABOVE_MAXIMUM' });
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

const answer = (body: unknown, status = 200) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe('Delivery evidence on the newer networks', () => {
  const near58 = 'HbvZkKh7tW9QmmHQDQG71HLpMvXjYtucbrmH75ffTXqF';
  const base = { issuer: null, confirmations: 1, minAmount: 100n };

  test('NEAR counts only the right token paid to the right account', async () => {
    const wallet = '5c'.repeat(32);
    const token = 'usdc.tidepool-sandbox.testnet';
    const tx = (over: { receiver?: string; owner?: string; amount?: string; status?: object } = {}) => ({ transactions: [{
      execution_outcome: { outcome: { status: { SuccessReceiptId: 'x' } } },
      receipts: [{ receipt: { receiver_id: over.receiver ?? token }, execution_outcome: { outcome: { status: over.status ?? { SuccessValue: '' }, logs: [
        'note', `EVENT_JSON:${JSON.stringify({ standard: 'nep141', event: 'ft_transfer', data: [{ old_owner_id: 'v', new_owner_id: over.owner ?? wallet, amount: over.amount ?? '100' }] })}`] } } }],
    }] });
    const check = { ...base, hashes: [near58], network: 'near-testnet', token, symbol: 'USDC', native: false, recipient: wallet };
    expect(await nearVerifier('near-testnet', 'https://x', answer(tx())).verify(check)).toMatchObject({ state: 'verified', amount: 100n, txHash: near58 });
    expect(await nearVerifier('near-testnet', 'https://x', answer(tx({ amount: '99' }))).verify(check)).toMatchObject({ state: 'mismatch', reason: 'amount' });
    expect(await nearVerifier('near-testnet', 'https://x', answer(tx({ receiver: 'fake.testnet' }))).verify(check)).toEqual({ state: 'pending' });
    expect(await nearVerifier('near-testnet', 'https://x', answer(tx({ owner: 'other.testnet' }))).verify(check)).toEqual({ state: 'pending' });
    expect(await nearVerifier('near-testnet', 'https://x', answer(tx({ status: { Failure: {} } }))).verify(check)).toEqual({ state: 'pending' });
    expect(await nearVerifier('near-testnet', 'https://x', answer({}, 503)).verify(check)).toEqual({ state: 'pending' });
  });

  test('Sui needs a final transaction and the exact coin', async () => {
    const wallet = '0x' + 'a7'.repeat(32);
    const coin = '0x71a32ced7702bba9a8d23a122971d5973baa610f1689306176ac4f364d68bb3c::tusdc::TUSDC';
    const tx = (over: { status?: string; checkpoint?: object | null; coin?: string; owner?: string } = {}) => ({ data: { transaction: { effects: {
      status: over.status ?? 'SUCCESS', checkpoint: over.checkpoint === undefined ? { sequenceNumber: 1 } : over.checkpoint,
      balanceChanges: { nodes: [{ owner: { address: over.owner ?? wallet }, amount: '100', coinType: { repr: over.coin ?? coin } }] } } } } });
    const check = { ...base, hashes: ['AnKoQ2JjWSK2bPVdcxznBX4gYcsJknPwWGZV1U8BHWhq'], network: 'sui-testnet', token: coin, symbol: 'USDC', native: false, recipient: wallet };
    const run = (body: unknown, over = {}) => suiVerifier('sui-testnet', 'https://x', answer(body)).verify({ ...check, ...over });
    expect(await run(tx())).toMatchObject({ state: 'verified', amount: 100n });
    expect(await run(tx({ coin: `0x${'0'.repeat(63)}2::sui::SUI` }), { native: true, token: null })).toMatchObject({ state: 'verified' });
    expect(await run(tx({ coin: '0x1::tusdc::TUSDC' }))).toMatchObject({ state: 'mismatch' });
    expect(await run(tx({ owner: '0x' + '1'.repeat(64) }))).toMatchObject({ state: 'mismatch' });
    expect(await run(tx({ status: 'FAILURE' }))).toMatchObject({ state: 'mismatch', reason: 'reverted' });
    expect(await run(tx({ checkpoint: null }))).toEqual({ state: 'pending' });
    expect(await run({ data: { transaction: null } })).toEqual({ state: 'pending' });
  });

  test('XRP uses the delivered amount of a validated payment', async () => {
    const wallet = 'rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe';
    const tx = (over = {}, meta = {}) => ({ result: { validated: true, Destination: wallet, TransactionType: 'Payment', Amount: '900', meta: { TransactionResult: 'tesSUCCESS', delivered_amount: '100', ...meta }, ...over } });
    const check = { ...base, hashes: ['98C5B2E846FEF88AD08D465B10573CDFA441372E14F3ADE07630C6235CF8645A'], network: 'xrp-testnet', token: null, symbol: 'XRP', native: true, recipient: wallet };
    const run = (body: unknown) => xrpVerifier('xrp-testnet', 'https://x', answer(body)).verify(check);
    expect(await run(tx())).toMatchObject({ state: 'verified', amount: 100n });
    expect(await run(tx({}, { delivered_amount: '1' }))).toMatchObject({ state: 'mismatch', reason: 'amount' });
    expect(await run(tx({}, { delivered_amount: { currency: 'USD', value: '100' } }))).toMatchObject({ state: 'mismatch' });
    expect(await run(tx({ Destination: 'rOther' }))).toMatchObject({ state: 'mismatch' });
    expect(await run(tx({ validated: false }))).toEqual({ state: 'pending' });
    expect(await run({ result: { error: 'txnNotFound' } })).toEqual({ state: 'pending' });
  });

  test('Bitcoin waits for a block and ignores change outputs', async () => {
    const wallet = 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx';
    const tx = (confirmed: boolean, value = 100, to = wallet) => ({ vout: [{ scriptpubkey_address: to, value }, { scriptpubkey_address: 'tb1qchange', value: 9_999 }], status: { confirmed } });
    const check = { ...base, hashes: ['2f294a58d155730d36b578ba8306004260e4831b55c874afeda1eefb77ce3c1a'], network: 'bitcoin-testnet', token: null, symbol: 'BTC', native: true, recipient: wallet };
    const run = (body: unknown, status = 200) => bitcoinVerifier('bitcoin-testnet', 'https://x/', answer(body, status)).verify(check);
    expect(await run(tx(true))).toMatchObject({ state: 'verified', amount: 100n });
    expect(await run(tx(false))).toEqual({ state: 'pending' });
    expect(await run(tx(true, 99))).toMatchObject({ state: 'mismatch', reason: 'amount' });
    expect(await run(tx(true, 100, 'tb1qother'))).toMatchObject({ state: 'mismatch' });
    expect(await run({}, 404)).toEqual({ state: 'pending' });
  });
});

test('every testnet network with a delivery check can also be paid', () => {
  for (const network of Object.keys(TESTNET_SETTLEMENT_URLS)) expect(routedPayoutNetwork(network, false)).toBe(true);
  expect(routedPayoutNetwork('bitcoin-testnet', true)).toBe(false);
  expect(routedPayoutNetwork('zcash-testnet', false)).toBe(false);
});

describe('Addresses on the newer networks', () => {
  test.each([
    ['btc', 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx', true], ['btc', 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsy', false],
    ['btc', 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', false], ['btc', '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa', false], ['btc', 'mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn', true],
    ['xrp', 'rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe', true], ['xrp', 'rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYf', false],
    ['sui', '0x' + 'a7'.repeat(32), true], ['sui', '0x' + '0'.repeat(64), false], ['sui', '0x' + '1'.repeat(40), false],
    ['near', 'ama.testnet', true], ['near', 'ama.near', false], ['near', '5c'.repeat(32), true], ['near', 'ama', false],
    ['solana', '11111111111111111111111111111111', false],
  ] as const)('%s %s is %s on testnet', (chain, address, ok) => {
    expect(validPayoutAddress(chain, address, true)).toBe(ok);
  });
});

describe('What a route can carry right now', () => {
  const ask = (accepts: (units: bigint) => boolean | 'down') => {
    const quote = jest.fn(async (body: { amount: string; dry: boolean }) => {
      const verdict = accepts(BigInt(body.amount) / 10n);
      if (verdict === true) return {} as never;
      throw new OneClickError('x', verdict === 'down' ? 'ONECLICK_UNAVAILABLE' : 'ROUTE_UNSUPPORTED');
    });
    return { quote } as never as Parameters<typeof liveRouteLimits>[0] & { quote: jest.Mock };
  };
  const options = { originAsset: 'nep141:o', refundTo: 'G', minUnits: M, maxUnits: 10n * M, inputScale: 10n };
  const btc = { assetId: 'nep141:btc', chain: 'btc' as const };

  test('asks the provider with trial quotes only and returns the range it accepts', async () => {
    expect(probeLadder(M, 10n * M)).toEqual([M, 2n * M, 5n * M, 10n * M]);
    const client = ask((u) => u >= 5n * M);
    expect(await liveRouteLimits(client, btc, options)).toEqual({ state: 'open', minUnits: 5n * M, maxUnits: 10n * M });
    expect(client.quote.mock.calls.every(([body]) => body.dry === true)).toBe(true);
  });

  test('a refused route is closed and an outage is not mistaken for a refusal', async () => {
    expect(await liveRouteLimits(ask(() => false), btc, options)).toEqual({ state: 'closed' });
    expect(await liveRouteLimits(ask(() => 'down'), btc, options)).toEqual({ state: 'unknown' });
    expect(await liveRouteLimits(ask(() => true), btc, { ...options, maxUnits: M / 2n })).toEqual({ state: 'closed' });
  });

  test('those limits narrow the routed rail but never a direct one', () => {
    const narrowed = { ...baseUsdc, routeMinUnits: 5n * M, routeMaxUnits: 20n * M };
    expect(routeLimits(publicSource, narrowed, rails)).toMatchObject({ minUnits: 5n * M, maxUnits: 20n * M });
    expect(routeLimits(publicSource, { ...starknetUsdc, routeMinUnits: 5n * M, routeMaxUnits: 6n * M }, rails)).toMatchObject({ minUnits: 1n, maxUnits: 500n * M });
  });

  test('the extra networks are listed only where they are asked for', () => {
    const tokens = ['sui', 'btc', 'xrp', 'zec', 'hypercore', 'base'].map((blockchain) => ({ assetId: 'nep141:' + blockchain, symbol: 'USDC', blockchain, decimals: 6, contractAddress: blockchain === 'base' ? '0x' + '1'.repeat(40) : undefined })) as never;
    const list = (everyChain?: boolean) => buildDynamicDestinations(tokens, { sourceAssetId: 'x', isTestnet: true, everyChain }).map((d) => d.network);
    expect(list()).toEqual(['base-sepolia']);
    expect(list(true).sort()).toEqual(['base-sepolia', 'bitcoin-testnet', 'sui-testnet', 'xrp-testnet']);
  });
});
