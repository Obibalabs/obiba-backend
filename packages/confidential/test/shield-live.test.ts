import { appendFileSync, chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair, Networks, rpc, xdr } from '@stellar/stellar-sdk';
import { MemorySink } from '../src/alerts';
import { NativeProver } from '../src/custody/native';
import { TestnetKeyStore } from '../src/custody/testnet-keystore';
import { TreasurySetup } from '../src/custody/treasury';
import { Indexer } from '../src/indexer';
import { SorobanPersonalChain } from '../src/personal/chain';
import { commit, pointToHex } from '../src/personal/request-proof';
import { PERSONAL_DEFAULTS, importAuditorKeys } from '../src/personal/service';
import { DepositShielding, SHIELD_DEFAULTS, SHIELD_SCHEMA } from '../src/personal/shielding';
import { BOUND_FUNCTIONS, DEFAULT_OPTIONS, Relayer } from '../src/relayer';
import { RpcPool } from '../src/rpc';
import { KeypairSigner } from '../src/signer';
import { SorobanRpcProvider, SorobanTxFactory, type InvocationRequest } from '../src/soroban';
import { startTwoDatabases, type TwoDatabases } from './live-db';

const LIVE = process.env.OBIBA_LIVE_STELLAR === '1';
const RPC = 'https://soroban-testnet.stellar.org';
const HORIZON = 'https://horizon-testnet.stellar.org';
const TOKEN = 'CCIYYENMLXS37H2NKAO3EJMRU3EGF7ZCEIHMIMY2AZFDGWTDJO2KTZM5';
const AUDITOR = 'CD4DKS2SQSM6WZJMMI3TVQI372P7H745UDZIGP7TMIEWTMYRDGT65WPQ';
const TIDEPOOL = 'USDC:GDXABUSRHP4YA5CELHLNJQ4M3TX2BSJ6PEMDFCG2RA4PQLAQLRMFFQAN';
const Q = 21888242871839275222246405745257275088696311157297823662689037894645226208583n;
const SETTLED = (process.env.E2E_SETTLED ?? '').split(',').filter(Boolean).map((pair) => {
  const [units, tx] = pair.split(':');
  return { units: BigInt(units!), tx: tx! };
});
const LOG = process.env.OBIBA_LIVE_LOG ?? '/tmp/codex/sf-e2e-hashes.log';
const PAYMENT_FUNCTIONS = ['register', 'deposit', 'merge', 'withdraw', 'confidential_transfer', 'confidential_transfer_from', 'set_spender', 'revoke_spender', 'confidential_transfer_batch', 'rekey'];

const suite = LIVE ? describe : describe.skip;
const now = () => Math.floor(Date.now() / 1000);
const note = (line: string) => appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const secret = (name: string) => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
};
const traced = <T extends object>(name: string, target: T): T =>
  new Proxy(target, {
    get(t, key, receiver) {
      const value = Reflect.get(t, key, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const report = (error: unknown) => {
          note(`trace ${name}.${String(key)} ${String(error instanceof Error ? error.stack ?? error.message : error).slice(0, 600).replace(/\n/g, ' | ')}`);
          throw error;
        };
        try {
          const out = value.apply(t, args);
          return out instanceof Promise ? out.catch(report) : out;
        } catch (error) {
          return report(error);
        }
      };
    },
  });
const raw = (v: xdr.ScVal): Buffer => {
  if (v.type !== 'scvBytes') throw new Error('expected bytes');
  const b = v.bytes as unknown as Uint8Array | { value: Uint8Array };
  return Buffer.from(b instanceof Uint8Array ? b : b.value);
};
const hex = (v: xdr.ScVal) => raw(v).toString('hex');
const field = (m: xdr.ScVal, key: string): xdr.ScVal => {
  if (m.type !== 'scvMap') throw new Error('expected map');
  return (m.map ?? []).find((e) => e.key.type === 'scvSymbol' && e.key.sym.toString() === key)!.val;
};
const items = (v: xdr.ScVal): xdr.ScVal[] => {
  if (v.type !== 'scvVec') throw new Error('expected vec');
  return v.vec ?? [];
};

suite('confidential deposit shielding on testnet (live)', () => {
  const server = new rpc.Server(RPC);
  const toolchain = { stellarRoot: secret('OBIBA_STELLAR_ROOT'), nargo: secret('NARGO'), bb: secret('BB'), srs: secret('SRS') };
  const custody = Keypair.fromSecret(secret('E2E_SHIELD_CUSTODY_SECRET'));
  let dbs: TwoDatabases;
  let stopped = false;
  let pump: Promise<void> = Promise.resolve();

  beforeAll(async () => {
    dbs = await startTwoDatabases();
    await dbs.confidential.query(SHIELD_SCHEMA);
  }, 300_000);

  afterAll(async () => {
    stopped = true;
    await pump;
    await dbs?.stop();
  });

  test('custody-held deposits fund the omnibus, one shuffled batch credits the user, and every amount reconciles on chain', async () => {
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
    const relayAlerts = new MemorySink();
    const relayer = new Relayer(db, new RpcPool([traced('rpc', new SorobanRpcProvider('primary', RPC, Networks.TESTNET))]), traced('factory', new SorobanTxFactory(new KeypairSigner(relaySigner), Networks.TESTNET)), relayAlerts, {
      ...DEFAULT_OPTIONS, owner: randomUUID(), source: relaySigner.publicKey(), allow: { [TOKEN]: PAYMENT_FUNCTIONS }, bound: BOUND_FUNCTIONS,
      quotaPerHour: { user: 30, business: 2_000 }, feeFloor: 10_000_000n, leaseSeconds: 90, pollSeconds: 3, now,
    });
    const requests = new Map<string, InvocationRequest>();
    const submitter = {
      submit: (id: string, request: InvocationRequest, caller: never) => {
        requests.set(id, request);
        return relayer.submit(id, request, caller);
      },
      job: (id: string) => relayer.job(id),
    };
    const indexer = new Indexer(db, provider, provider, new MemorySink(), {
      stream: `testnet-${TOKEN}`, contracts: [TOKEN, AUDITOR], startLedger: (await chain.latestLedger()) - 5, batchLedgers: 100, safetyLag: 0, now,
    });
    const treasuries = new TreasurySetup(db, store, chain, submitter as never, { groupId: 1, allowanceLedgers: PERSONAL_DEFAULTS.allowanceLedgers, maxAttempts: 5, now });
    pump = (async () => {
      while (!stopped) {
        await relayer.drain(10).catch((e) => note(`relayer_error ${String(e).slice(0, 160)}`));
        for (let i = 0; i < 20; i++) {
          const s = await indexer.step().catch((e) => { note(`indexer_error ${String(e).slice(0, 160)}`); return { kind: 'idle' as const }; });
          if (s.kind !== 'indexed') break;
        }
        await treasuries.recordDeposits().catch((e) => note(`record_error ${String(e).slice(0, 160)}`));
        await sleep(2_000);
      }
    })();
    const waitJob = async (id: string, minutes = 5) => {
      const deadline = Date.now() + minutes * 60_000;
      for (;;) {
        const job = await relayer.job(id);
        if (job?.state === 'confirmed' || job?.state === 'failed') return job;
        const row = (await db.query('SELECT state, attempt, last_error FROM relay_jobs WHERE operation_id = $1', [id])).rows[0];
        note(`wait ${id} ${JSON.stringify(row ?? null)} alerts=${relayAlerts.rules().join(',')}`);
        if (Date.now() > deadline) throw new Error(`${id} did not finish`);
        await sleep(15_000);
      }
    };

    await importAuditorKeys(db, JSON.parse(readFileSync(secret('CONFIDENTIAL_AUDITOR_POOL'), 'utf8')));
    const uid = `e2e-shield-${randomBytes(4).toString('hex')}`;
    await dbs.liveAdmin.query('insert into identity.users(uid, display_name, handle, email, phone_e164, account_name) values ($1, $2, $2, $3, $4, $2)', [
      uid, uid.replace(/-/g, ''), `${uid}@example.com`, `+23326${String(Date.now()).slice(-7)}`,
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
    await submitter.submit('e2e-register', reg, { kind: 'business', id: 'e2e', account: recipient.account } as never);
    expect((await waitJob('e2e-register'))?.state).toBe('confirmed');
    note(`recipient ${recipient.account} registered ${(await relayer.job('e2e-register'))?.txHash}`);
    await db.query(
      "INSERT INTO personal_accounts (uid, account, spending_key, viewing_key, auditor_id, state, next_run_at, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, 'active', now(), now(), now())",
      [uid, recipient.account, recipient.spendingKey, recipient.viewingKey, auditorId],
    );

    const ids: string[] = [];
    for (const s of SETTLED) {
      const { rows } = await dbs.liveAdmin.query(
        `insert into ops.deposits(uid, origin_asset, deposit_address, amount_in, min_amount_out, quote, status, destination_chain, destination_network, destination_address,
                                  destination_usdc_contract, destination_tx_hash, requires_shielding, privacy_mode, actual_settled_amount, shielding_status, shielding_next_at)
         values ($1, 'nep141:wrap.testnet', $2, '1', 1, '{}'::jsonb, 'SHIELDING_PENDING', 'stellar', 'stellar-testnet', $3, $4, $5, true, 'confidential', $6, 'PENDING', now())
         returning id`,
        [uid, `0x${randomBytes(20).toString('hex')}`, custody.publicKey(), TIDEPOOL, s.tx, s.units.toString()],
      );
      ids.push(rows[0].id);
    }
    const total = SETTLED.reduce((t, s) => t + s.units, 0n);

    const accounts = {
      async view(caller: { uid: string }) {
        const { rows } = await db.query('SELECT state, account FROM personal_accounts WHERE uid = $1', [caller.uid]);
        return rows[0] ?? null;
      },
    };
    const desk = new DepositShielding(db, dbs.bridge, accounts, chain, store, submitter as never, custody, {
      ...SHIELD_DEFAULTS, groupId: 1, allowanceLedgers: PERSONAL_DEFAULTS.allowanceLedgers, asset: TIDEPOOL, unlabeledAsset: TIDEPOOL, windowSeconds: 0, jitterSeconds: 0, now,
    });
    const deadline = Date.now() + 25 * 60_000;
    for (;;) {
      const tick = await desk.run();
      note(`tick ${JSON.stringify(tick, (_, v) => (typeof v === 'bigint' ? v.toString() : v))}`);
      const { rows } = await dbs.liveAdmin.query("select count(*)::int as n from ops.deposits where id = any($1::uuid[]) and status = 'CREDITED'", [ids]);
      if (rows[0].n === ids.length) break;
      if (Date.now() > deadline) throw new Error('shielding did not finish');
      await sleep(5_000);
    }

    const deposits = (await dbs.liveAdmin.query('select status, shielding_batch, shielding_tx_hash from ops.deposits where id = any($1::uuid[])', [ids])).rows;
    const batch = (await db.query("SELECT id, state, lines, real_lines, operation_id, tx_hash FROM shield_batches WHERE state = 'confirmed'")).rows;
    expect(batch).toHaveLength(1);
    expect(deposits.every((d) => d.status === 'CREDITED' && d.shielding_batch === batch[0].id && d.shielding_tx_hash === batch[0].tx_hash)).toBe(true);
    expect(batch[0].lines).toHaveLength(8);
    expect(batch[0].real_lines).toBe(SETTLED.length);
    const fundings = (await db.query('SELECT hash, source, units::text AS units, state FROM shield_fundings')).rows;
    expect(fundings).toEqual([expect.objectContaining({ source: custody.publicKey(), units: total.toString(), state: 'sent' })]);
    note(`funding ${fundings[0].hash} batch ${batch[0].tx_hash}`);

    const omnibus = (await store.handle('shield'))!;
    const books = await desk.reconcile(omnibus);
    expect(books).toMatchObject({ omnibus: 0n, funded: total, paid: total, owed: 0n, unfunded: 0n, backed: true });

    const request = requests.get(batch[0].operation_id)!;
    const outer = xdr.ScVal.fromXDR(request.args[2]!, 'base64');
    const inner = xdr.ScVal.fromXDR(raw(outer));
    const payload = field(inner, 'payload');
    const rE = hex(field(payload, 'r_e_point'));
    const lines = items(field(payload, 'lines'));
    const sealed = (await db.query('SELECT sealed FROM testnet_custody_keys WHERE key_ref = $1', [recipient.keyRef])).rows[0].sealed;
    const vk = BigInt((store as unknown as { unseal(k: string, l: string, s: string): { vk: string } }).unseal(recipient.keyRef, 'secret', sealed).vk);
    const prover = new NativeProver(toolchain);
    let v = 0n;
    let r = 0n;
    const mine = (batch[0].lines as Array<{ account: string }>).flatMap((l, i) => (l.account === recipient.account ? [i] : []));
    expect(mine).toHaveLength(SETTLED.length);
    for (const i of mine) {
      const line = lines[i]!;
      const [ov, or] = await prover.generate('recipient_open', [vk, BigInt(`0x${rE.slice(0, 64)}`), BigInt(`0x${rE.slice(64)}`), BigInt(`0x${hex(field(line, 'sigma'))}`), BigInt(`0x${hex(field(line, 'v_tilde'))}`)]);
      v += ov!;
      r = (r + or!) % Q;
    }
    expect(v).toBe(total);
    const onChain = await chain.confidentialAccount(recipient.account);
    expect(onChain?.receiving).toBe(pointToHex(commit(v, r)!));

    const horizon = await (await fetch(`${HORIZON}/accounts/${custody.publicKey()}`)).json() as { balances: Array<{ asset_code?: string; asset_issuer?: string; balance: string }> };
    expect(horizon.balances.find((b) => `${b.asset_code}:${b.asset_issuer}` === TIDEPOOL)?.balance).toBe('0.0000000');
  }, 40 * 60_000);
});
