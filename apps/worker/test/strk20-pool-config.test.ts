import { STRK20_OFFICIAL_SEPOLIA_POOL, STRK20_SEPOLIA_POOL_CLASS } from '@obiba/starknet-service';
import { loadWorkerConfig } from '../src/config';

const ISOLATED_POOL = '0x15f6ee7675ebdcc3fec295d44497733dadd3b98f93b17a056d2d363c286f4dd';

const baseline: NodeJS.ProcessEnv = {
  NODE_ENV: 'test',
  NEAR_NETWORK: 'testnet',
  NEAR_RPC_URLS: 'https://rpc.example.test',
  DATABASE_URL: 'postgres://obiba@127.0.0.1:5432/obiba',
  REDIS_URL: 'redis://127.0.0.1:6379',
  FACTORY_ACCOUNT: 'factory.testnet',
  RELAYER_ACCOUNT: 'relayer.testnet',
  PAY_CONTRACT: 'pay.testnet',
  TOKENS: '[{"token":"usdc.testnet","decimals":6,"currency":"USDC"}]',
  GUARDIAN_PUBLIC_KEY: 'ed25519:11111111111111111111111111111111111111111111',
  ACCOUNT_FUNDING_YOCTO: '1000000000000000000000',
  DEVICE_ALLOWANCE_YOCTO: '1000000000000000000000',
  STORAGE_DEPOSIT_YOCTO: '1000000000000000000000',
  EVM_RPC_URLS: '{}',
  EVM_VERIFY_RPC_URLS: '{}',
  SIGNER: 'local',
  FACTORY_SEED_HEX: 'a'.repeat(64),
  RELAYER_SEED_HEX: 'b'.repeat(64),
  ACCOUNT_CODE_HASH: 'A'.repeat(44),
  APP_ORIGIN: 'https://app.example.test',
};

test('the worker accepts our own STRK20 pool', () => {
  const cfg = loadWorkerConfig({ ...baseline, STRK20_POOL_CONTRACT: ISOLATED_POOL, STRK20_POOL_CLASS_HASH: STRK20_SEPOLIA_POOL_CLASS });
  expect(cfg.STRK20_POOL_CONTRACT).toBe(ISOLATED_POOL);
});

test('the worker refuses the official shared STRK20 pool', () => {
  for (const written of [STRK20_OFFICIAL_SEPOLIA_POOL, `0x${BigInt(STRK20_OFFICIAL_SEPOLIA_POOL).toString(16)}`]) {
    expect(() => loadWorkerConfig({ ...baseline, STRK20_POOL_CONTRACT: written, STRK20_POOL_CLASS_HASH: STRK20_SEPOLIA_POOL_CLASS }))
      .toThrow('STRK20_POOL_CONTRACT must be our own pool');
  }
});
