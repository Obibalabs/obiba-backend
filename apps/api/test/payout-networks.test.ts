import { listExternalNetworks } from '@obiba/confidential';
import { FORWARD_DESTINATIONS, maxEmployerFeeUnits6, supportedPayoutNetworks } from '@obiba/intents';
import { maxFeeUnits6For } from '@obiba/confidential';

const RAIL = { direct: 'stellar_withdrawal', starknet_direct: 'starknet_withdrawal', intents: 'intents_withdrawal' } as const;

describe.each(['testnet', 'mainnet'] as const)('%s payout networks', (env) => {
  const routed = supportedPayoutNetworks(env);
  const payroll = listExternalNetworks(env);

  it('payroll and routing agree on every network, route, minimum and fee limit', () => {
    const view = (n: string, route: string, min: bigint) => ({ n, route, min });
    expect(payroll.map((p) => view(p.network, p.route, p.minUnits7)).sort((a, b) => a.n.localeCompare(b.n)))
      .toEqual(routed.map((r) => view(r.network, RAIL[r.executionRail], r.minUnits6 * 10n)).sort((a, b) => a.n.localeCompare(b.n)));
    process.env.NEAR_NETWORK = env;
    for (const r of routed) expect([r.network, maxFeeUnits6For(25_000_000n, r.network)]).toEqual([r.network, maxEmployerFeeUnits6(25_000_000n, r)]);
  });

  it('every delivery network is one payroll offers', () => {
    const offered = new Set(payroll.map((p) => p.network));
    expect(FORWARD_DESTINATIONS[env].every((d) => offered.has(d.network))).toBe(true);
  });
});
