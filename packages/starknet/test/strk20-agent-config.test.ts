import {
  createStrk20ScreeningBackend, readStrk20AgentConfig, strk20AgentPinMismatches,
  STRK20_OFFICIAL_SEPOLIA_POOL, STRK20_PINS, STRK20_SEPOLIA_POOL_CLASS,
} from '../src';

const ISOLATED_POOL = '0x15f6ee7675ebdcc3fec295d44497733dadd3b98f93b17a056d2d363c286f4dd';
const PERSONAL_CLASS = '0x540d7f5ec7ecf317e68d48564934cb99259781b1ee3cedbbc37ec5337f8e688';

function env(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    STRK20_AGENT_PORT: '4100',
    STRK20_AGENT_TOKEN: 'a'.repeat(43),
    STRK20_VIEWING_KEY_KEK: Buffer.alloc(32, 7).toString('base64'),
    DATABASE_URL: 'postgres://obiba@127.0.0.1:5432/obiba',
    STARKNET_RPC_URL: 'http://127.0.0.1:9545',
    STRK20_WITNESS_RPC_URL: 'https://starknet-sepolia-rpc.publicnode.com',
    STRK20_PROVER_URL: 'http://127.0.0.1:3000',
    STRK20_PROVER_TOKEN: 'prover-token',
    STRK20_COMPILER_TOKEN: 'compiler-token',
    STRK20_SDK_DIR: '/srv/strk20/sdk',
    STARKNET_PERSONAL_CLASS_HASH: PERSONAL_CLASS,
    STRK20_POOL_CONTRACT: ISOLATED_POOL,
    STRK20_POOL_CLASS_HASH: STRK20_SEPOLIA_POOL_CLASS,
    STRK20_POOL_START_BLOCK: '19970668',
    STRK20_SCREENER_KEY: '0x5f7a1b',
    STRK20_PROVER_RELEASE: STRK20_PINS.proverRelease,
    STRK20_PROVER_GIT_SHA: STRK20_PINS.proverGitSha,
    STRK20_PROVER_CIRCUIT_REVISION: STRK20_PINS.proverCircuitRevision,
    STRK20_L1_GAS_MAX_PRICE: '0x289270a61a83',
    STRK20_L1_DATA_GAS_MAX_PRICE: '0xae40',
    STRK20_L2_GAS_MAX_PRICE: '0x61dac980d',
    ...overrides,
  };
}

test('a complete environment yields the pinned agent configuration', () => {
  const config = readStrk20AgentConfig(env());
  expect(config.host).toBe('127.0.0.1');
  expect(config.port).toBe(4100);
  expect(config.network).toBe('starknet-sepolia');
  expect(config.rpcUrls).toHaveLength(2);
  expect(config.pool.address).toBe(ISOLATED_POOL);
  expect(config.compilerEndpoint).toBe('http://127.0.0.1:9545/');
  expect(config.bounds.l2_gas.max_amount).toBe('0x5f5e100');
  expect(config.keyTtlMs).toBe(300_000);
  expect(config.gasPriceFactor).toBe(4);
  expect(strk20AgentPinMismatches(config)).toEqual([]);
});

test('the agent refuses to leave loopback', () => {
  expect(() => readStrk20AgentConfig(env({ STRK20_AGENT_HOST: '0.0.0.0' }))).toThrow('STRK20_AGENT_HOST');
});

test('the agent refuses the shared pool', () => {
  expect(() => readStrk20AgentConfig(env({ STRK20_POOL_CONTRACT: STRK20_OFFICIAL_SEPOLIA_POOL })))
    .toThrow('STRK20_POOL_CONTRACT');
});

test('the two RPC peers must be independent', () => {
  expect(() => readStrk20AgentConfig(env({ STRK20_WITNESS_RPC_URL: 'http://127.0.0.1:9545/witness' })))
    .toThrow('STRK20_WITNESS_RPC_URL');
});

test('a plaintext non-loopback endpoint is refused', () => {
  expect(() => readStrk20AgentConfig(env({ STRK20_PROVER_URL: 'http://10.0.0.3:3000' })))
    .toThrow('STRK20_PROVER_URL');
});

test('a remote compiler endpoint must be allowlisted', () => {
  expect(() => readStrk20AgentConfig(env({ STRK20_COMPILER_URL: 'https://rpc.example.com' })))
    .toThrow('STRK20_COMPILER_TRUSTED_HOSTS');
  const allowed = readStrk20AgentConfig(env({
    STRK20_COMPILER_URL: 'https://rpc.example.com',
    STRK20_COMPILER_TRUSTED_HOSTS: 'rpc.example.com',
  }));
  expect(allowed.compilerTrustedHosts).toEqual(['rpc.example.com']);
});

test('a short agent token is refused', () => {
  expect(() => readStrk20AgentConfig(env({ STRK20_AGENT_TOKEN: 'short' }))).toThrow('STRK20_AGENT_TOKEN');
  expect(() => readStrk20AgentConfig(env({ STRK20_VIEWING_KEY_KEK: undefined }))).toThrow('STRK20_VIEWING_KEY_KEK');
  expect(() => readStrk20AgentConfig(env({ STRK20_VIEWING_KEY_KEK: Buffer.alloc(16).toString('base64') })))
    .toThrow('STRK20_VIEWING_KEY_KEK');
});

test('the l2 gas bound may not drop below the documented amount', () => {
  expect(() => readStrk20AgentConfig(env({ STRK20_L2_GAS_MAX_AMOUNT: '0x4c4b40' })))
    .toThrow('STRK20_L2_GAS_MAX_AMOUNT');
});

test('a prover pinned to another release is reported', () => {
  const config = readStrk20AgentConfig(env({ STRK20_PROVER_RELEASE: 'PRIVACY-0.14.4-RC.2' }));
  expect(strk20AgentPinMismatches(config)).toEqual(['prover.release']);
});

test('screening consults the depositor account state', async () => {
  const calls: unknown[][] = [];
  const db = {
    query: async (_text: string, values: unknown[]) => {
      calls.push(values);
      return { rows: values[0] === '0x1' ? [{ ok: true }] : values[0] === '0x2' ? [{ ok: false }] : [] };
    },
  };
  const backend = createStrk20ScreeningBackend(db as never);
  const request = { asset: '0x512feac6339ff7889822cb5aa2a86c848e9d392bb0e3e237c008674feed8343', amountUnits: 1n };
  await expect(backend.review({ ...request, depositor: '0x1', chainId: '0x534e5f5345504f4c4941' })).resolves.toBe(true);
  await expect(backend.review({ ...request, depositor: '0x2', chainId: '0x534e5f5345504f4c4941' })).resolves.toBe(false);
  await expect(backend.review({ ...request, depositor: '0x3', chainId: '0x534e5f5345504f4c4941' })).resolves.toBe(false);
  expect(calls).toHaveLength(3);
});

it('runs as a full agent unless asked for a discovery-only one', () => {
  expect(readStrk20AgentConfig(env()).role).toBe('full');
  expect(readStrk20AgentConfig(env({ STRK20_AGENT_ROLE: 'discovery' })).role).toBe('discovery');
  expect(() => readStrk20AgentConfig(env({ STRK20_AGENT_ROLE: 'reader' }))).toThrow('STRK20_AGENT_ROLE');
});

const KMS_KEY = 'projects/obiba-test-project/locations/us-central1/keyRings/obiba-strk20/cryptoKeys/viewing-key-kek';

test('takes a Cloud KMS key in place of a local viewing key secret', () => {
  const config = readStrk20AgentConfig(env({ STRK20_VIEWING_KEY_KEK: undefined, STRK20_VIEWING_KEY_KMS_KEY: KMS_KEY }));
  expect(config.viewingKeyKmsKey).toBe(KMS_KEY);
  expect(config.viewingKeyStoreSecret).toBeNull();
  expect(config.viewingKeyKmsCredentials).toBeNull();
});

test('keeps the local viewing key secret when no Cloud KMS key is set', () => {
  const config = readStrk20AgentConfig(env({}));
  expect(config.viewingKeyKmsKey).toBeNull();
  expect(config.viewingKeyStoreSecret).toBe(Buffer.alloc(32, 7).toString('base64'));
});

test('refuses a Cloud KMS key name that is not a crypto key', () => {
  for (const value of ['viewing-key-kek', KMS_KEY + '/cryptoKeyVersions/1', 'projects/p/locations/l/keyRings/r']) {
    expect(() => readStrk20AgentConfig(env({ STRK20_VIEWING_KEY_KMS_KEY: value }))).toThrow('STRK20_VIEWING_KEY_KMS_KEY');
  }
});

test('takes a service account credential file for Cloud KMS', () => {
  const config = readStrk20AgentConfig(env({
    STRK20_VIEWING_KEY_KEK: undefined, STRK20_VIEWING_KEY_KMS_KEY: KMS_KEY,
    STRK20_VIEWING_KEY_KMS_CREDENTIALS: '/var/run/secrets/indexer.json',
  }));
  expect(config.viewingKeyKmsCredentials).toBe('/var/run/secrets/indexer.json');
});

test('refuses a credential path that is relative or escapes its directory', () => {
  for (const value of ['indexer.json', '/var/run/secrets/../root/key.json', '/var/run/secrets/key json']) {
    expect(() => readStrk20AgentConfig(env({ STRK20_VIEWING_KEY_KMS_KEY: KMS_KEY, STRK20_VIEWING_KEY_KMS_CREDENTIALS: value })))
      .toThrow('STRK20_VIEWING_KEY_KMS_CREDENTIALS');
  }
});

test('refuses credentials without a Cloud KMS key', () => {
  expect(() => readStrk20AgentConfig(env({ STRK20_VIEWING_KEY_KMS_CREDENTIALS: '/var/run/secrets/indexer.json' })))
    .toThrow('STRK20_VIEWING_KEY_KMS_KEY');
});

test('takes a separate connection for the viewing key store', () => {
  const url = 'postgres://savings_indexer_user:secret@127.0.0.1:5432/obiba';
  const config = readStrk20AgentConfig(env({ STRK20_KEY_STORE_DATABASE_URL: url }));
  expect(config.keyStoreDatabaseUrl).toBe(url);
  expect(config.databaseUrl).not.toBe(url);
});

test('leaves the key store on the main connection when none is set', () => {
  for (const value of [undefined, '', '   ']) {
    expect(readStrk20AgentConfig(env({ STRK20_KEY_STORE_DATABASE_URL: value })).keyStoreDatabaseUrl).toBeNull();
  }
});
