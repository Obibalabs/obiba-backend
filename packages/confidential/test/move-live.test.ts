import { appendFileSync, chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Asset, Keypair, Networks, rpc } from '@stellar/stellar-sdk';
import { MemorySink } from '../src/alerts';
import { TestnetKeyStore } from '../src/custody/testnet-keystore';
import { TreasurySetup } from '../src/custody/treasury';
import { Indexer } from '../src/indexer';
import { SorobanPersonalChain } from '../src/personal/chain';
import { PERSONAL_DEFAULTS, importAuditorKeys } from '../src/personal/service';
import { DepositShielding, SHIELD_DEFAULTS, SHIELD_SCHEMA } from '../src/personal/shielding';
import { BOUND_FUNCTIONS, DEFAULT_OPTIONS, Relayer } from '../src/relayer';
import { RpcPool } from '../src/rpc';
import { KeypairSigner } from '../src/signer';
import { SorobanRpcProvider, SorobanTxFactory } from '../src/soroban';
import { startTwoDatabases, type TwoDatabases } from './live-db';

const LIVE = process.env.OBIBA_LIVE_STELLAR === '1';
const RPC = 'https://soroban-testnet.stellar.org';
const TOKEN = 'CCIYYENMLXS37H2NKAO3EJMRU3EGF7ZCEIHMIMY2AZFDGWTDJO2KTZM5';
const AUDITOR = 'CD4DKS2SQSM6WZJMMI3TVQI372P7H745UDZIGP7TMIEWTMYRDGT65WPQ';
const TIDEPOOL = 'USDC:GDXABUSRHP4YA5CELHLNJQ4M3TX2BSJ6PEMDFCG2RA4PQLAQLRMFFQAN';
const UNDERLYING = new Asset('USDC', 'GDXABUSRHP4YA5CELHLNJQ4M3TX2BSJ6PEMDFCG2RA4PQLAQLRMFFQAN').contractId(Networks.TESTNET);
const MOVE_UNITS = Number(process.env.E2E_MOVE_UNITS ?? '1000000');
const LOG = process.env.OBIBA_LIVE_LOG ?? '/tmp/codex/move-live.log';
const PAYMENT_FUNCTIONS = ['register', 'deposit', 'merge', 'withdraw', 'confidential_transfer', 'confidential_transfer_from', 'set_spender', 'revoke_spender', 'confidential_transfer_batch', 'rekey'];

const suite = LIVE ? describe : describe.skip;
const now = () => Math.floor(Date.now() / 1000);
const note = (line: string) => appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let clockStart = 0;
const timed = <T extends object>(name: string, target: T, keys: string[]): T =>
  new Proxy(target, {
    get(t, key, receiver) {
      const value = Reflect.get(t, key, receiver);
      if (typeof value !== 'function' || !keys.includes(String(key)) || !clockStart) return value;
      return async (...args: unknown[]) => {
        const at = Date.now();
        try {
          return await value.apply(t, args);
        } finally {
          const kind = (args[1] as { kind?: string } | undefined)?.kind ?? (typeof args[0] === 'string' ? args[0].slice(0, 24) : '');
          note(`step ${((at - clockStart) / 1000).toFixed(1)}s +${((Date.now() - at) / 1000).toFixed(1)}s ${name}.${String(key)} ${kind}`);
        }
      };
    },
  });
const secret = (name: string) => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
};

suite('moving Public to Confidential on testnet (live)', () => {
  const server = new rpc.Server(RPC);
  const toolchain = { stellarRoot: secret('OBIBA_STELLAR_ROOT'), nargo: secret('NARGO'), bb: secret('BB'), srs: secret('SRS') };
  const custody = Keypair.fromSecret(secret('E2E_SHIELD_CUSTODY_SECRET'));
  let dbs: TwoDatabases;
  let stopped = false;
  const loops: Promise<void>[] = [];

  beforeAll(async () => {
    dbs = await startTwoDatabases();
    await dbs.confidential.query(SHIELD_SCHEMA);
  }, 300_000);

  afterAll(async () => {
    stopped = true;
    await Promise.all(loops);
    await dbs?.stop();
  });

  test('a move is credited to the private account in under 30 seconds', async () => {
    const db = dbs.confidential;
    const chain = new SorobanPersonalChain(server, Networks.TESTNET, TOKEN, AUDITOR, {
      funder: Keypair.fromSecret(secret('CONFIDENTIAL_PERSONAL_FUNDER_SECRET')),
      registrar: Keypair.fromSecret(secret('CONFIDENTIAL_PERSONAL_REGISTRAR_SECRET')),
      owner: Keypair.fromSecret(secret('CONFIDENTIAL_PERSONAL_OWNER_SECRET')),
    });
    const wrap = join(mkdtempSync(join(tmpdir(), 'obiba-wrap-')), 'wrap.key');
    writeFileSync(wrap, randomBytes(32).toString('hex'));
    chmodSync(wrap, 0o600);
    const store = await TestnetKeyStore.open(db, {
      passphrase: Networks.TESTNET, wrapKeyFile: wrap, token: TOKEN, toolchain, chain, now, rpcPassphrase: async () => (await server.getNetwork()).passphrase,
    });
    const relaySigner = Keypair.fromSecret(secret('CONFIDENTIAL_RELAYER_SECRET'));
    const provider = new SorobanRpcProvider('primary', RPC, Networks.TESTNET);
    const relayer = new Relayer(db, new RpcPool([new SorobanRpcProvider('primary', RPC, Networks.TESTNET)]), new SorobanTxFactory(new KeypairSigner(relaySigner), Networks.TESTNET), new MemorySink(), {
      ...DEFAULT_OPTIONS, owner: randomUUID(), source: relaySigner.publicKey(), allow: { [TOKEN]: PAYMENT_FUNCTIONS }, bound: BOUND_FUNCTIONS,
      quotaPerHour: { user: 30, business: 2_000 }, feeFloor: 10_000_000n, leaseSeconds: 90, pollSeconds: 1, now,
    });
    const indexer = new Indexer(db, provider, provider, new MemorySink(), {
      stream: `testnet-${TOKEN}`, contracts: [TOKEN, AUDITOR], startLedger: (await chain.latestLedger()) - 5, batchLedgers: 100, safetyLag: 0, now,
    });
    const treasuries = new TreasurySetup(db, store, chain, relayer as never, { groupId: 1, allowanceLedgers: PERSONAL_DEFAULTS.allowanceLedgers, maxAttempts: 5, now });
    const every = (ms: number, step: () => Promise<unknown>) => {
      loops.push((async () => {
        while (!stopped) {
          await step().catch((e) => note(`loop_error ${String(e).slice(0, 200)}`));
          await sleep(ms);
        }
      })());
    };
    every(1_000, () => relayer.drain(10));
    every(1_000, async () => {
      for (let i = 0; i < 20; i++) if ((await indexer.step()).kind !== 'indexed') break;
    });
    every(5_000, () => treasuries.recordDeposits());
    const waitJob = async (id: string) => {
      for (let i = 0; i < 60; i++) {
        const job = await relayer.job(id);
        if (job?.state === 'confirmed' || job?.state === 'failed') return job;
        await sleep(5_000);
      }
      throw new Error(`${id} did not finish`);
    };

    await importAuditorKeys(db, JSON.parse(readFileSync(secret('CONFIDENTIAL_AUDITOR_POOL'), 'utf8')));
    const uid = `e2e-move-${randomBytes(4).toString('hex')}`;
    await dbs.liveAdmin.query('insert into identity.users(uid, display_name, handle, email, phone_e164, account_name) values ($1, $2, $2, $3, $4, $2)', [
      uid, uid.replace(/-/g, ''), `${uid}@example.com`, `+23327${String(Date.now()).slice(-7)}`,
    ]);
    const recipient = await store.generate('business_prover', uid);
    const free = (await db.query('SELECT auditor_id, point FROM auditor_key_pool WHERE uid IS NULL ORDER BY auditor_id DESC LIMIT 40')).rows;
    let picked: { auditor_id: number; point: string } | undefined;
    for (const row of free) {
      if ((await chain.auditorAccount(Number(row.auditor_id))) === null) {
        picked = row;
        break;
      }
    }
    if (!picked) throw new Error('no unbound auditor key');
    const auditorId = Number(picked.auditor_id);
    await db.query('UPDATE auditor_key_pool SET uid = $1, assigned_at = now() WHERE auditor_id = $2', [uid, auditorId]);
    await chain.createAccount(recipient.account);
    await chain.bindAuditorKey(auditorId, picked.point, recipient.account);
    await chain.allowRegistration(recipient.account, auditorId, 1, (await chain.latestLedger()) + PERSONAL_DEFAULTS.allowanceLedgers, randomBytes(32));
    const reg = await store.authorize(recipient.keyRef, { kind: 'register', auditorId, latestLedger: await chain.latestLedger() });
    await relayer.submit('e2e-move-register', reg, { kind: 'business', id: 'e2e', account: recipient.account } as never);
    expect((await waitJob('e2e-move-register'))?.state).toBe('confirmed');
    await db.query(
      "INSERT INTO personal_accounts (uid, account, spending_key, viewing_key, auditor_id, state, next_run_at, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, 'active', now(), now(), now())",
      [uid, recipient.account, recipient.spendingKey, recipient.viewingKey, auditorId],
    );

    const accounts = {
      async view(caller: { uid: string }) {
        const { rows } = await db.query('SELECT state, account FROM personal_accounts WHERE uid = $1', [caller.uid]);
        return rows[0] ?? null;
      },
    };
    const tChain = timed('chain', chain, ['prepareDeposit', 'settleDeposit', 'confidentialAccount', 'auditorKey', 'latestLedger', 'assetBalance']);
    const tStore = timed('custody', store, ['authorize', 'balance']);
    const tRelayer = timed('relayer', relayer, ['submit']);
    const tTreasuries = timed('treasuries', treasuries, ['recordDeposits']);
    const desk = new DepositShielding(db, dbs.bridge, accounts, tChain, tStore, tRelayer as never, custody, {
      ...SHIELD_DEFAULTS, groupId: 1, allowanceLedgers: PERSONAL_DEFAULTS.allowanceLedgers, asset: TIDEPOOL, unlabeledAsset: TIDEPOOL, now,
      custodyBalance: (holder) => tChain.assetBalance(UNDERLYING, holder), record: () => tTreasuries.recordDeposits(),
    });
    for (let i = 0; i < 60 && !(await store.handle('shield')); i++) {
      await desk.run();
      await sleep(5_000);
    }
    const omnibus = (await store.handle('shield'))!;
    for (let i = 0; i < 60 && !(await chain.confidentialAccount(omnibus.account)); i++) {
      await desk.run();
      await sleep(5_000);
    }
    note(`ready recipient ${recipient.account} omnibus ${omnibus.account}`);

    const ref = `pa-${uid}`;
    const pub = (await dbs.liveAdmin.query(
      `insert into identity.personal_accounts(uid, account_type, slot, label, status, network, network_name, asset, asset_decimals, wallet_address, ledger_ref)
       values ($1, 'PUBLIC', 1, 'Public Personal 1', 'ACTIVE', 'stellar-testnet', 'Stellar Testnet', 'USDC', 6, $2, $2) returning id`,
      [uid, ref],
    )).rows[0].id as string;
    await dbs.liveAdmin.query(
      `select ledger.post_journal_internal('REAL', $1, 'DEPOSIT', jsonb_build_array(
         jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'stellar_settlement', 'USDC'), 'amount', (-$2::numeric)::text, 'currency', 'USDC'),
         jsonb_build_object('account_id', ledger.ensure_account('REAL', 'WALLET', $3, 'USDC'), 'amount', $2::text, 'currency', 'USDC')), '{}'::jsonb)`,
      [`e2e_dep:${randomUUID()}`, String(MOVE_UNITS), ref],
    );
    const savings = (await dbs.liveAdmin.query(
      `insert into identity.personal_accounts(uid, account_type, slot, label, status, network, network_name, asset, asset_decimals, wallet_address, ledger_ref)
       values ($1, 'CONFIDENTIAL', 1, 'Savings', 'ACTIVE', 'stellar-testnet', 'Stellar Testnet', 'USDC', 7, $2, null) returning id`,
      [uid, recipient.account],
    )).rows[0].id as string;

    const id = randomUUID();
    const c = await dbs.liveAdmin.connect();
    try {
      await c.query('begin');
      await c.query("select set_config('obiba.uid', $1, true)", [uid]);
      await c.query(
        `insert into ops.personal_account_transfers(id, uid, source_account_id, destination_account_id, asset, amount, source_decimals, destination_decimals, fee_amount,
                                                    source_network, destination_network, direction, execution_method, status, disclosure_accepted)
         values ($1, $2, $3, $4, 'USDC', $5, 6, 7, 0, 'stellar-testnet', 'stellar-testnet', 'PUBLIC_TO_CONFIDENTIAL', 'CUSTODY_SHIELD_BATCH', 'PENDING', false)`,
        [id, uid, pub, savings, MOVE_UNITS],
      );
      await c.query('select ledger.hold_personal_private_move($1, $2, $3)', [id, pub, MOVE_UNITS]);
      await c.query('commit');
    } finally {
      c.release();
    }

    const started = Date.now();
    clockStart = started;
    const marks: string[] = [];
    let done: Record<string, unknown> | undefined;
    while (Date.now() - started < 180_000) {
      const tickStart = Date.now();
      const tick = await desk.run();
      marks.push(`${((Date.now() - started) / 1000).toFixed(1)}s ${JSON.stringify(tick, (_, v) => (typeof v === 'bigint' ? v.toString() : v))} took ${((Date.now() - tickStart) / 1000).toFixed(1)}s`);
      done = (await dbs.liveAdmin.query('select status, shielding_tx_hash from ops.personal_account_transfers where id = $1', [id])).rows[0];
      if (done?.status === 'COMPLETED' || done?.status === 'FAILED') break;
      await sleep(2_000);
    }
    const elapsed = (Date.now() - started) / 1000;
    for (const m of marks) note(`tick ${m}`);
    note(`move ${id} ${String(done?.status)} in ${elapsed.toFixed(1)}s tx ${String(done?.shielding_tx_hash)}`);
    expect(done?.status).toBe('COMPLETED');
    expect(elapsed).toBeLessThan(30);
  }, 30 * 60_000);
});
