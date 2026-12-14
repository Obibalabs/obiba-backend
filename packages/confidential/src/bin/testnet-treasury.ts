import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Keypair, rpc as stellarRpc } from '@stellar/stellar-sdk';
import { Pool } from 'pg';
import { BUSINESS_SCHEMA } from '../business/schema';
import { TestnetKeyStore, testnetCustodyConfig } from '../custody/testnet-keystore';
import { TreasurySetup } from '../custody/treasury';
import { SorobanPersonalChain } from '../personal/chain';
import { PERSONAL_SCHEMA } from '../personal/schema';
import { PERSONAL_DEFAULTS } from '../personal/service';
import { BOUND_FUNCTIONS, DEFAULT_OPTIONS, Relayer } from '../relayer';
import { SCHEMA } from '../schema';

class UsageError extends Error {}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new UsageError(`${name} is required`);
  return value;
}

async function main(): Promise<void> {
  const [businessId, ...rest] = process.argv.slice(2);
  if (!businessId || rest.length) throw new UsageError('usage: testnet-treasury <businessId>');
  const manifest = JSON.parse(readFileSync(required('CONFIDENTIAL_MANIFEST'), 'utf8'));
  const token: string = manifest.contracts.token;
  const rpcUrl = required('CONFIDENTIAL_RPC_PRIMARY');
  const server = new stellarRpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith('http:') });
  const passphrase = (await server.getNetwork()).passphrase;
  const custody = testnetCustodyConfig(process.env, passphrase);
  if (!custody) throw new UsageError('CONFIDENTIAL_TESTNET_CUSTODY_* settings are required');
  const [funder, registrar, owner] = ['FUNDER', 'REGISTRAR', 'OWNER'].map((k) => Keypair.fromSecret(required(`CONFIDENTIAL_PERSONAL_${k}_SECRET`)));
  const chain = new SorobanPersonalChain(server, passphrase, token, manifest.contracts.auditor, { funder: funder!, registrar: registrar!, owner: owner! });
  const now = () => Math.floor(Date.now() / 1000);
  const db = new Pool({ connectionString: required('DATABASE_URL'), connectionTimeoutMillis: 5_000 });
  try {
    await db.query(SCHEMA);
    await db.query(BUSINESS_SCHEMA);
    await db.query(PERSONAL_SCHEMA);
    if (!(await db.query('SELECT 1 FROM businesses WHERE id = $1', [businessId])).rows[0]) throw new UsageError('Unknown business');
    const store = await TestnetKeyStore.open(db, { passphrase, wrapKeyFile: custody.wrapKeyFile, token, toolchain: custody.toolchain, chain, now, rpcPassphrase: async () => passphrase });
    const relayer = new Relayer(db, null as never, null as never, null as never, {
      ...DEFAULT_OPTIONS, owner: randomUUID(), source: '', allow: { [token]: ['register'] }, bound: BOUND_FUNCTIONS, feeFloor: 0n, now,
    });
    const setup = new TreasurySetup(db, store, chain, relayer, { groupId: Number(manifest.personal_group), allowanceLedgers: PERSONAL_DEFAULTS.allowanceLedgers, maxAttempts: 5, now });
    const deadline = Date.now() + 180_000;
    let account: string | null = null;
    while (!(account = await setup.ensure(businessId))) {
      if (Date.now() > deadline) throw new UsageError('Registration did not confirm; is the relayer running?');
      await new Promise((r) => setTimeout(r, 3_000));
    }
    console.log(JSON.stringify({ account, deposits: await setup.recordDeposits() }));
  } finally {
    await db.end();
  }
}

void main().catch((error) => {
  console.error(error instanceof UsageError ? error.message : `testnet-treasury failed: ${error instanceof Error ? error.constructor.name : 'error'}`);
  process.exitCode = 1;
});
