const TEST_ONLY = /^(STELLAR|STARKNET|STRK20|PRIVATE_BALANCE|CONFIDENTIAL)_/;
const SWITCHES = new Set(['WITHDRAWAL_CONSOLIDATION', 'PRIVATE_MOVES_ENABLED']);
const OFF = new Set(['', 'off', 'false']);

export function testRailSettings(env: Record<string, string | undefined>): string[] {
  return Object.keys(env).filter((k) => (TEST_ONLY.test(k) || SWITCHES.has(k)) && !OFF.has((env[k] ?? '').trim())).sort();
}

export function testRailProblem(env: Record<string, string | undefined>): string | null {
  if (env.NEAR_NETWORK !== 'mainnet') return null;
  const found = testRailSettings(env);
  return found.length ? `a mainnet service must not hold test-network settings: ${found.join(', ')}` : null;
}
