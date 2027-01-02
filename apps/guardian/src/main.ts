import 'reflect-metadata';
import { KeyManagementServiceClient } from '@google-cloud/kms';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';
import { createPool, useNetwork } from '@obiba/db';
import { RpcStarknetClient } from '@obiba/starknet-service';
import { KmsSigner, LocalSigner, NearRpc } from '@obiba/near';
import { GuardianModule } from './app';
import { loadGuardianConfig } from './config';
import { Guardian } from './guardian';
import { Safeguards } from './safeguards';
import { RecoveryKeys, readRecoverySeed } from './recovery-keys';
import { DevCallerVerifier, FirebaseUserVerifier, GoogleCallerVerifier } from './verifiers';

async function main() {
  const cfg = loadGuardianConfig();
  const pool = createPool({ connectionString: cfg.DATABASE_URL });
  await useNetwork(pool, cfg.NEAR_NETWORK);
  const signer = cfg.SIGNER === 'kms' ? new KmsSigner(new KeyManagementServiceClient() as never, cfg.GUARDIAN_KMS_KEY!) : new LocalSigner(cfg.GUARDIAN_SEED_HEX!, cfg.NODE_ENV === 'production');
  const rpc = new NearRpc(cfg.NEAR_RPC_URLS);
  const users = new FirebaseUserVerifier(cfg.IDP_PROJECT_ID);
  const guardian = new Guardian(pool, rpc, signer, users, {
    networkId: cfg.NEAR_NETWORK,
    tokens: cfg.TOKENS,
    stepUpMaxAgeSeconds: cfg.STEP_UP_MAX_AGE_SECONDS,
    newPasskeyCapUsd: BigInt(cfg.NEW_PASSKEY_CAP_USD) * 1_000_000n,
    recovery: cfg.RECOVERY_SEED_FILE ? { keys: new RecoveryKeys(readRecoverySeed(cfg.RECOVERY_SEED_FILE)), savings: cfg.STARKNET_RPC_URL ? { chain: new RpcStarknetClient(cfg.STARKNET_RPC_URL), chainId: cfg.STARKNET_CHAIN_ID!, council: cfg.STARKNET_RECOVERY_COUNCIL! } : null } : null,
    passkeyAccounts: cfg.PASSKEY_RP_ID && cfg.PAY_CONTRACT ? { rpId: cfg.PASSKEY_RP_ID, payContract: cfg.PAY_CONTRACT, desks: cfg.RECOVERY_DESKS?.map((d) => d.publicKey) } : null,
  });
  const safeguards = cfg.PASSKEY_RP_ID
    ? new Safeguards(pool, rpc, signer, users, {
        networkId: cfg.NEAR_NETWORK,
        rpId: cfg.PASSKEY_RP_ID,
        decimals: new Map(cfg.TOKENS.map((t) => [t.token, t.decimals])),
        treasury: cfg.TREASURY_CONTRACT ? { contract: cfg.TREASURY_CONTRACT, orderMaxUsd: BigInt(cfg.TREASURY_ORDER_MAX_USD!) * 1_000_000n, dailyMaxUsd: BigInt(cfg.TREASURY_DAILY_MAX_USD!) * 1_000_000n } : null,
      })
    : null;
  const callers = cfg.DEV_CALLER_TOKENS ? new DevCallerVerifier(cfg.DEV_CALLER_TOKENS) : new GoogleCallerVerifier(cfg.CALLER_AUDIENCE, new Set([...cfg.ALLOWED_CALLERS, ...cfg.SUPPORT_CALLERS]));
  const app = await NestFactory.create<NestExpressApplication>(GuardianModule.create(guardian, callers, new Set(cfg.SUPPORT_CALLERS), safeguards), {
    logger: ['error', 'warn'],
    bodyParser: false,
  });
  app.disable('x-powered-by');
  app.useBodyParser('json', { limit: '8kb' });
  app.use(helmet());
  app.enableShutdownHooks();
  await app.listen(cfg.PORT, '0.0.0.0');
}

main().catch((err: unknown) => {
  process.stderr.write(`fatal: ${err instanceof Error ? err.message : 'startup failed'}\n`);
  process.exit(1);
});
