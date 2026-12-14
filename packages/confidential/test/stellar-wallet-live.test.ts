import { appendFileSync } from 'node:fs';
import { Asset, BASE_FEE, Keypair, Networks, Operation, Transaction, TransactionBuilder, rpc } from '@stellar/stellar-sdk';
import type { VerifiedCaller } from '../src/business/identity';
import { HorizonFeed, StellarWallets, WALLET_DEFAULTS } from '../src/personal/wallet';
import { SorobanWalletChain, resolveWalletAsset } from '../src/personal/wallet-chain';
import { point } from './personal-fixtures';
import { startTwoDatabases, type TwoDatabases } from './live-db';

const LIVE = process.env.OBIBA_LIVE_STELLAR === '1';
const RPC = 'https://soroban-testnet.stellar.org';
const HORIZON = 'https://horizon-testnet.stellar.org';
const TOKEN = 'CC3Y62YZQ6N2OVCAASO43RZPYTQ43MJLN3AYUCCWLZSM6XJBZWZVHJV5';
const CIRCLE = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const LOG = process.env.OBIBA_LIVE_LOG ?? '/tmp/codex/dep-live-hashes.log';

const suite = LIVE ? describe : describe.skip;
const now = () => Math.floor(Date.now() / 1000);
const caller = (uid: string): VerifiedCaller => ({ uid, email: null, emailVerified: true, authTime: now() });
const note = (line: string) => appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

suite('Stellar testnet wallet lifecycle (live)', () => {
  const server = new rpc.Server(RPC);
  let dbs: TwoDatabases;
  let funder: Keypair;
  let usdcSource: Keypair;

  async function classic(source: Keypair, build: (b: TransactionBuilder) => TransactionBuilder): Promise<string> {
    const tx = build(new TransactionBuilder(await server.getAccount(source.publicKey()), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })).setTimeout(60).build();
    tx.sign(source);
    const sent = await server.sendTransaction(tx);
    if (sent.status !== 'PENDING') throw new Error(`send ${sent.status}`);
    for (let i = 0; i < 30; i++) {
      const got = await server.getTransaction(sent.hash);
      if (got.status === rpc.Api.GetTransactionStatus.SUCCESS) return sent.hash;
      if (got.status === rpc.Api.GetTransactionStatus.FAILED) throw new Error('failed');
      await sleep(1_000);
    }
    throw new Error('timeout');
  }

  beforeAll(async () => {
    funder = Keypair.fromSecret(process.env.CONFIDENTIAL_PERSONAL_FUNDER_SECRET!);
    usdcSource = Keypair.fromSecret(process.env.LIVE_USDC_SOURCE_SECRET!);
    dbs = await startTwoDatabases();
  }, 300_000);

  afterAll(async () => {
    await dbs?.stop();
  });

  test('backfills an existing 1 XLM wallet, verifies the trustline on chain, and detects outside USDC and XLM', async () => {
    const asset = await resolveWalletAsset(server, Networks.TESTNET, TOKEN, funder.publicKey());
    expect(asset).toEqual({ code: 'USDC', issuer: CIRCLE, sac: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA' });

    const device = Keypair.random();
    const created = await classic(funder, (b) => b.addOperation(Operation.createAccount({ destination: device.publicKey(), startingBalance: '1' })));
    note(`wallet ${device.publicKey()} created_with_1xlm ${created}`);

    const opts = { ...WALLET_DEFAULTS, token: TOKEN, passphrase: Networks.TESTNET, asset, now, system: [funder.publicKey()] };
    const worker = new StellarWallets(dbs.confidential, new SorobanWalletChain(server, Networks.TESTNET, funder, funder.publicKey()), opts, null, new HorizonFeed(HORIZON), true);
    const api = new StellarWallets(dbs.confidential, new SorobanWalletChain(server, Networks.TESTNET, null, funder.publicKey()), opts, null, null, false);
    await dbs.confidential.query('insert into auditor_key_pool(auditor_id, point, uid, assigned_at) values (7001, $1, $2, now())', [point(), 'u-live']);
    await dbs.confidential.query(
      `insert into personal_accounts (uid, account, spending_key, viewing_key, auditor_id, state, next_run_at, created_at, updated_at)
       values ('u-live', $1, $2, $3, 7001, 'active', now(), now(), now())`,
      [device.publicKey(), point(), point()],
    );

    expect(await api.status(caller('u-live'))).toMatchObject({ state: 'provisioning', address: null });
    await worker.sweep();
    const topUp = (await dbs.confidential.query("select reserve_hash from wallet_usdc where uid = 'u-live'")).rows[0].reserve_hash;
    expect(topUp).toMatch(/^[0-9a-f]{64}$/);
    note(`wallet ${device.publicKey()} reserve_top_up ${topUp}`);
    for (let i = 0; i < 20; i++) {
      await sleep(2_000);
      await dbs.confidential.query("update wallet_usdc set next_run_at = to_timestamp($1) where uid = 'u-live'", [now()]);
      await worker.sweep();
      const s = await api.status(caller('u-live'));
      if (s?.needsSignature) break;
    }
    expect(await api.status(caller('u-live'))).toMatchObject({ state: 'trustline_pending', address: null, needsSignature: true });

    const draft = (await api.prepareTrustline(caller('u-live')))!;
    const tx = new Transaction(draft.envelope, draft.networkPassphrase);
    tx.sign(device);
    const ready = await api.submitTrustline(caller('u-live'), tx.toXDR());
    note(`wallet ${device.publicKey()} trustline ${Buffer.from(tx.hash()).toString('hex')} state=${ready.state}`);
    expect(ready).toMatchObject({ state: 'verified', address: device.publicKey(), assetIssuer: CIRCLE });
    const horizon = (await (await fetch(`${HORIZON}/accounts/${device.publicKey()}`)).json()) as { balances: Array<{ asset_code?: string; asset_issuer?: string }> };
    expect(horizon.balances.some((b) => b.asset_code === 'USDC' && b.asset_issuer === CIRCLE)).toBe(true);

    const outside = Keypair.random();
    const fb = await fetch(`https://friendbot.stellar.org/?addr=${outside.publicKey()}`);
    expect(fb.ok).toBe(true);
    await classic(outside, (b) => b.addOperation(Operation.changeTrust({ asset: new Asset('USDC', CIRCLE) })));
    const seed = await classic(usdcSource, (b) => b.addOperation(Operation.payment({ destination: outside.publicKey(), asset: new Asset('USDC', CIRCLE), amount: '0.5' })));
    note(`outside ${outside.publicKey()} seeded_0.5_usdc ${seed}`);
    const usdcIn = await classic(outside, (b) => b.addOperation(Operation.payment({ destination: device.publicKey(), asset: new Asset('USDC', CIRCLE), amount: '0.25' })));
    const xlmIn = await classic(outside, (b) => b.addOperation(Operation.payment({ destination: device.publicKey(), asset: Asset.native(), amount: '5' })));
    note(`deposit usdc_0.25 ${usdcIn}`);
    note(`deposit xlm_5 ${xlmIn}`);

    let found = 0;
    for (let i = 0; i < 10 && found < 2; i++) {
      found += await worker.incoming();
      if (found < 2) await sleep(2_000);
    }
    const deposits = await api.deposits(caller('u-live'));
    expect(deposits.map((d) => [d.kind, d.units, d.state, d.txHash]).sort()).toEqual([
      ['usdc', '2500000', 'received', usdcIn],
      ['xlm', '50000000', 'held', xlmIn],
    ].sort());
    expect(await worker.incoming()).toBe(0);
    await expect(api.prepareShield(caller('u-live'), deposits.find((d) => d.kind === 'usdc')!.id)).rejects.toBeTruthy();
  }, 600_000);
});
