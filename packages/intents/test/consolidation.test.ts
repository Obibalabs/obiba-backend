import {
  CONSOLIDATION_NETWORKS, ConsolidationQuoter, exchangeBudget, attestedTransfer, byteArrayCalldata, chooseCombinedRoute, chooseRoute, combinedLimits, movedUnits, readTransferMessage, routeLimits,
  type PayoutRail, type WithdrawalAsset, type WithdrawalSource,
} from '../src';

const MESSAGE = '0x000000010000001b0000001941edb414d3d139b1b2b8e05b7865ce739bd853e26d954e6cae5b6e4ba2473c4ada6f9ee0786c812344d82817ef19b648b4af120f8bd10bf658e6b99eacff24b804bdde1e09a4b09a2f95d893d94a967b7717eb85a3f6deca8c080ee01fbc33700000000000000000000000000000000000000000000000000000000000000000000003e8000007d0000000015045cd5ec0729a768fd5ad02505852df4f028dce830e5ac52209ba48483b2f0100fc4d75e0b09aa2fed66fd5d5a310eb9a354df752ce27b796d0fe37d39cc384000000000000000000000000000000000000000000000000000000000007a120944bf37c260b450bed4ec583a855de93f8b6d2bcdb833f067cc0ca8563414b40000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000';
const RECIPIENT = '0xfc4d75e0b09aa2fed66fd5d5a310eb9a354df752ce27b796d0fe37d39cc384';
const net = CONSOLIDATION_NETWORKS.testnet;
const M = 1_000_000n;
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const usdc: WithdrawalAsset = { key: 'USDC_STARKNET_DIRECT', symbol: 'USDC', decimals: 6, chain: 'starknet', network: 'starknet-sepolia', networkName: 'Starknet Sepolia', assetId: null, token: '0x1', issuer: null, native: false, confirmations: 1 };
const rail = (roomUnits: bigint, topUp: PayoutRail['topUp'] = { network: 'stellar-testnet', minUnits: M / 10n, maxUnits: 10n * M, dailyUnits: 1000n * M }): PayoutRail =>
  ({ id: 'starknet_direct', enabled: true, minUnits: 1n, maxUnits: 500n * M, roomUnits, topUp, settles: (a) => a.key === usdc.key });
const stellar: WithdrawalSource = { kind: 'SAVINGS', providerId: 's', network: 'stellar-testnet', availableUnits: null, directUnits: 100n * M, directAssetKey: 'USDC_STELLAR_DIRECT', custodyAddress: 'G' };
const starknet: WithdrawalSource = { kind: 'SAVINGS', providerId: 'k', network: 'starknet-sepolia', availableUnits: null, directUnits: 100n * M, directAssetKey: usdc.key, custodyAddress: '0x2' };

describe('Moving money between networks', () => {
  test('an exchange has a small margin and is refused when it costs too much', async () => {
    const priced = (source_amount: string) => (async () => json({ _embedded: { records: [{ source_amount, path: [] }] } })) as unknown as typeof fetch;
    expect(await exchangeBudget(net, 'https://h', 5n * M, priced('2.6600000'))).toBe(27_132_001n);
    expect(await exchangeBudget(net, 'https://h', 5n * M, priced('10.0000000'))).toBeNull();
    expect(await exchangeBudget(net, 'https://h', 5n * M, (async () => json({ _embedded: { records: [] } })) as unknown as typeof fetch)).toBeNull();
  });

  test('the whole balance is reachable on Starknet however little is held there', () => {
    const rails = [rail(3_155_000n)];
    const parts = [{ source: stellar, units: 6_510_000n }, { source: starknet, units: 2_000_000n }];
    expect(chooseCombinedRoute(parts, usdc, rails, 8_510_000n)).toMatchObject({ ok: true, route: { execution: 'COMBINED', rail: 'starknet_direct', movedUnits: 5_355_000n } });
    expect(chooseCombinedRoute(parts, usdc, [rail(20_000n)], 8_510_000n)).toMatchObject({ ok: true, route: { movedUnits: 6_510_000n } });
    expect(chooseCombinedRoute(parts, usdc, [rail(50n * M)], 8_510_000n)).toMatchObject({ ok: true, route: { movedUnits: 0n } });
    expect(combinedLimits(starknet, usdc, rails)!.maxUnits).toBe(13_155_000n);
  });

  test('without a working transfer nothing above the float is offered', () => {
    const parts = [{ source: stellar, units: 6_510_000n }, { source: starknet, units: 2_000_000n }];
    expect(chooseCombinedRoute(parts, usdc, [rail(3_155_000n, null)], 8_510_000n)).toMatchObject({ ok: false, problem: 'ABOVE_MAXIMUM' });
    expect(combinedLimits(stellar, usdc, [rail(3_155_000n, null)])!.maxUnits).toBe(3_155_000n);
  });

  test('one source on another network can also arrive in full, and only from where the transfer starts', () => {
    expect(chooseRoute(stellar, usdc, [rail(0n)], 6n * M)).toMatchObject({ ok: true, route: { execution: 'SAVINGS_ROUTED', movedUnits: 6n * M } });
    expect(routeLimits(stellar, usdc, [rail(M)])!.maxUnits).toBe(11n * M);
    expect(chooseRoute({ ...starknet, directAssetKey: null }, usdc, [rail(M)], 6n * M)).toMatchObject({ ok: false });
  });

  test('a share too small to move is refused before anything starts', () => {
    expect(movedUnits(rail(M), 2n * M, 50_000n)).toBeNull();
    expect(movedUnits(rail(M), M + 1n, 5n * M)).toBe(M / 10n);
    expect(movedUnits(rail(M), 5n * M, 3n * M, true)).toBeNull();
    expect(movedUnits(rail(M), 50n * M, 49n * M)).toBeNull();
  });

  test('a transfer message is accepted only for the exact amount and recipient', () => {
    expect(readTransferMessage(net, MESSAGE, { units: 500_000n, recipient: RECIPIENT })!.nonce).toBeGreaterThan(0n);
    expect(readTransferMessage(net, MESSAGE, { units: 500_001n, recipient: RECIPIENT })).toBeNull();
    expect(readTransferMessage(net, MESSAGE, { units: 500_000n, recipient: '0x1' })).toBeNull();
    expect(readTransferMessage(CONSOLIDATION_NETWORKS.testnet, MESSAGE.slice(0, -2), { units: 500_000n, recipient: RECIPIENT })).toBeNull();
    expect(byteArrayCalldata('0x' + 'ab'.repeat(33))).toEqual(['0x1', '0x' + 'ab'.repeat(31), '0xabab', '0x2']);
  });

  test('an unconfirmed transfer waits and a mismatched one is refused', async () => {
    const check = { units: 500_000n, recipient: RECIPIENT };
    const attestation = '0x' + 'a'.repeat(260);
    expect(await attestedTransfer(net, 'a', check, async () => json(null, 404))).toBeNull();
    expect(await attestedTransfer(net, 'a', check, async () => json({ messages: [{ status: 'pending_confirmations', message: '0x', attestation: 'PENDING' }] }))).toBeNull();
    expect(await attestedTransfer(net, 'a', check, async () => json({ messages: [{ status: 'complete', message: MESSAGE, attestation }] }))).toMatchObject({ attestation });
    await expect(attestedTransfer(net, 'a', { ...check, units: 1n }, async () => json({ messages: [{ status: 'complete', message: MESSAGE, attestation }] }))).rejects.toThrow();
  });

  test('a quote needs a free transfer and a swap that covers the full amount', async () => {
    const http = (fee: number, source = '3.4463347') => (async (url: string) => json(String(url).includes('/fees/')
      ? [{ finalityThreshold: 1000, minimumFee: fee }, { finalityThreshold: 2000, minimumFee: 0 }] : { _embedded: { records: [{ source_amount: source, path: [] }] } })) as unknown as typeof fetch;
    const router = (minAmountOut: string) => ({ quoteRoute: jest.fn(async () => ({ minAmountOut, deadline: new Date(Date.now() + 1e6).toISOString() }) as never) });
    const quoter = (minOut: string, fee = 0) => new ConsolidationQuoter(net, router(minOut), { horizonUrl: 'https://h', heldIssuer: 'GOTHER', heldAssetId: 'nep141:x', fetchImpl: http(fee) });
    expect(await quoter('536799921').quote(6_510_000n, 'G', true)).toMatchObject({ units: '6510000', etaSeconds: 90 });
    await expect(quoter('34463347').quote(6_510_000n, 'G', true)).rejects.toThrow();
    await expect(quoter('536799921', 1.3).quote(6_510_000n, 'G', true)).rejects.toThrow();
    const same = new ConsolidationQuoter(net, router('0'), { horizonUrl: 'https://h', heldIssuer: net.issuer, heldAssetId: null, fetchImpl: http(0) });
    expect(await same.quote(M, 'G', true)).toMatchObject({ swap: null, etaSeconds: 45 });
  });
});
