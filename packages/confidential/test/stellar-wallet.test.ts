import { Account, Address, Asset, Keypair, Memo, Networks, Operation, Transaction, TransactionBuilder, authorizeEntry, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { MemorySink } from '../src/alerts';
import type { VerifiedCaller } from '../src/business/identity';
import { BOUND_FUNCTIONS, DEFAULT_OPTIONS, Relayer } from '../src/relayer';
import { RpcPool } from '../src/rpc';
import type { InvocationRequest } from '../src/soroban';
import { type PaymentFeed, type PaymentRecord, StellarWallets, WALLET_DEFAULTS, parseIncoming, stroops } from '../src/personal/wallet';
import { BASE_RESERVE, FEE_HEADROOM, type EnvelopeSent, type TxOutcome, type WalletAsset, type WalletChain, type WalletSnapshot } from '../src/personal/wallet-chain';
import { FakeChain, FakeFactory, FakeRpc } from './fakes';
import { TOKEN, point } from './personal-fixtures';
import { startTwoDatabases, type TwoDatabases } from './live-db';

const ISSUER = Keypair.random().publicKey();
const USDC: WalletAsset = { code: 'USDC', issuer: ISSUER, sac: new Asset('USDC', ISSUER).contractId(Networks.TESTNET) };
const FUNDER = Keypair.random().publicKey();

interface FakeAccount { native: bigint; subentries: number; trust: boolean; usdc: bigint; seq: bigint }

class FakeWalletChain implements WalletChain {
  accounts = new Map<string, FakeAccount>();
  outcomes = new Map<string, TxOutcome>();
  topUps: Array<{ account: string; stroops: bigint }> = [];
  envelopes = new Map<string, { kind: 'topup' | 'trust'; account: string; stroops: bigint }>();
  down = false;
  funderBroke = false;
  hold = false;
  ledger = 5_000;

  private guard() {
    if (this.down) throw new Error('rpc down');
  }
  async latestLedger() { this.guard(); return this.ledger; }
  async snapshot(account: string): Promise<WalletSnapshot> {
    this.guard();
    const a = this.accounts.get(account);
    if (!a) return { exists: false, native: 0n, subentries: 0, sponsoring: 0, sponsored: 0, sellingNative: 0n, trustline: false, authorized: false, usdc: 0n };
    return { exists: true, native: a.native, subentries: a.subentries, sponsoring: 0, sponsored: 0, sellingNative: 0n, trustline: a.trust, authorized: a.trust, usdc: a.usdc };
  }
  async prepareTopUp(account: string, amount: bigint) {
    this.guard();
    const hash = `${this.envelopes.size}`.padStart(64, 'a');
    const envelope = `topup:${hash}`;
    this.envelopes.set(envelope, { kind: 'topup', account, stroops: amount });
    return { envelope, hash };
  }
  async prepareTrustline(account: string, asset: WalletAsset, ttl: number) {
    this.guard();
    const a = this.accounts.get(account)!;
    const tx = new TransactionBuilder(new Account(account, a.seq.toString()), { fee: '100', networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.changeTrust({ asset: new Asset(asset.code, asset.issuer) }))
      .setTimebounds(0, clock + ttl)
      .build();
    return { envelope: tx.toXDR(), hash: Buffer.from(tx.hash()).toString('hex') };
  }
  payments: Array<{ from: string; to: string; stroops: bigint; memo: string }> = [];
  async preparePayment(account: string, destination: string, amount: bigint, memoId: string, ttl: number) {
    this.guard();
    const a = this.accounts.get(account)!;
    const tx = new TransactionBuilder(new Account(account, a.seq.toString()), { fee: '100', networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.payment({ destination, asset: Asset.native(), amount: (Number(amount) / 1e7).toFixed(7) }))
      .addMemo(Memo.id(memoId))
      .setTimebounds(0, clock + ttl)
      .build();
    return { envelope: tx.toXDR(), hash: Buffer.from(tx.hash()).toString('hex') };
  }
  async send(envelope: string): Promise<EnvelopeSent> {
    this.guard();
    const top = this.envelopes.get(envelope);
    if (top) {
      if (this.funderBroke) return 'rejected';
      const hash = envelope.slice(6);
      if (this.outcomes.has(hash)) return 'duplicate';
      if (this.hold) { this.outcomes.set(hash, 'pending'); return 'pending'; }
      this.topUps.push({ account: top.account, stroops: top.stroops });
      this.accounts.get(top.account)!.native += top.stroops;
      this.outcomes.set(hash, 'success');
      return 'pending';
    }
    const tx = new Transaction(envelope, Networks.TESTNET);
    const hash = Buffer.from(tx.hash()).toString('hex');
    if (this.outcomes.get(hash) === 'success') return 'duplicate';
    if (this.hold) { this.outcomes.set(hash, 'pending'); return 'pending'; }
    const a = this.accounts.get(tx.source)!;
    const op = tx.operations[0]!;
    if (op.type === 'payment') {
      const units = BigInt(Math.round(Number(op.amount) * 1e7));
      a.native -= units;
      this.payments.push({ from: tx.source, to: op.destination, stroops: units, memo: String(tx.memo.value) });
      this.outcomes.set(hash, 'success');
      return 'pending';
    }
    a.trust = true;
    a.subentries += 1;
    this.outcomes.set(hash, 'success');
    return 'pending';
  }
  async outcome(hash: string): Promise<TxOutcome> { this.guard(); return this.outcomes.get(hash) ?? 'pending'; }
  async shieldAuth(account: string, token: string, units: bigint): Promise<string> {
    const holder = new Address(account).toScVal();
    const amount = nativeToScVal(units, { type: 'i128' });
    const call = (contract: string, fn: string, args: xdr.ScVal[], subs: xdr.SorobanAuthorizedInvocation[] = []) => new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({ contractAddress: Address.fromString(contract).toScAddress(), functionName: fn, args }),
      ),
      subInvocations: subs,
    });
    const tree = call(token, 'deposit', [holder, holder, amount], [call(USDC.sac, 'transfer', [holder, new Address(token).toScVal(), amount])]);
    const entry = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
        new xdr.SorobanAddressCredentials({ address: new Address(account).toScAddress(), nonce: xdr.Int64.fromString('7'), signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid() }),
      ),
      rootInvocation: tree,
    });
    return entry.toXDR('base64');
  }
}

class FakeFeed implements PaymentFeed {
  records = new Map<string, PaymentRecord[]>();
  calls = 0;
  down = false;
  async page(account: string, cursor: string | null, limit: number) {
    this.calls++;
    if (this.down) throw new Error('horizon 503');
    const all = this.records.get(account);
    if (!all) return { records: [], missing: true };
    const start = cursor === null ? 0 : all.findIndex((r) => r.paging_token === cursor) + 1;
    return { records: all.slice(start, start + limit), missing: false };
  }
}

let opSeq = 1000;
function payment(to: string, o: { from?: string; amount?: string; native?: boolean; issuer?: string; code?: string; type?: string; ok?: boolean } = {}): PaymentRecord {
  const id = String(++opSeq);
  return {
    id, paging_token: id, type: o.type ?? 'payment', transaction_successful: o.ok ?? true, transaction_hash: Buffer.from(id.padStart(32, '0')).toString('hex'),
    created_at: '2026-12-14T10:00:00Z', from: o.from ?? Keypair.random().publicKey(), to, amount: o.amount ?? '12.5000000',
    asset_type: o.native ? 'native' : 'credit_alphanum4', asset_code: o.native ? undefined : (o.code ?? 'USDC'), asset_issuer: o.native ? undefined : (o.issuer ?? ISSUER),
  };
}

let dbs: TwoDatabases;
let clock = 1_900_000_000;
const now = () => clock;
const caller = (uid: string): VerifiedCaller => ({ uid, email: null, emailVerified: true, authTime: clock });
let chain: FakeWalletChain;
let feed: FakeFeed;
let relayer: Relayer;
let worker: StellarWallets;
let api: StellarWallets;
const opts = () => ({ ...WALLET_DEFAULTS, token: TOKEN, passphrase: Networks.TESTNET, asset: USDC, now, system: [FUNDER], pageSize: 3 });

let auditor = 3000;
async function person(uid: string, kp: Keypair, onChain: Partial<FakeAccount> | null, state = 'active') {
  const id = ++auditor;
  await dbs.confidential.query('insert into auditor_key_pool(auditor_id, point, uid, assigned_at) values ($1, $2, $3, now())', [id, point(), uid]);
  await dbs.confidential.query(
    `insert into personal_accounts (uid, account, spending_key, viewing_key, auditor_id, state, next_run_at, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, now(), now(), now())`,
    [uid, kp.publicKey(), point(), point(), id, state],
  );
  if (onChain) chain.accounts.set(kp.publicKey(), { native: 10_000_000n, subentries: 0, trust: false, usdc: 0n, seq: 100n, ...onChain });
}

async function walletRow(uid: string) {
  return (await dbs.confidential.query('select * from wallet_usdc where uid = $1', [uid])).rows[0];
}

async function due() {
  clock += 1_000;
}

async function deviceTrust(uid: string, kp: Keypair, signer = kp): Promise<string> {
  const draft = await api.prepareTrustline(caller(uid));
  const tx = new Transaction(draft!.envelope, draft!.networkPassphrase);
  tx.sign(signer);
  return tx.toXDR();
}

beforeAll(async () => {
  dbs = await startTwoDatabases();
  relayer = new Relayer(dbs.confidential, new RpcPool([new FakeRpc('a', new FakeChain())]), new FakeFactory(), new MemorySink(), {
    ...DEFAULT_OPTIONS, owner: 'w', source: Keypair.random().publicKey(), feeFloor: 0n, now,
    allow: { [TOKEN]: ['register', 'confidential_transfer', 'merge', 'deposit'] }, bound: BOUND_FUNCTIONS, quotaPerHour: { user: 30, business: 50 },
  });
}, 300_000);

beforeEach(async () => {
  await dbs.confidential.query('truncate wallet_usdc, wallet_cursors, wallet_incoming, personal_accounts, auditor_key_pool cascade');
  chain = new FakeWalletChain();
  feed = new FakeFeed();
  worker = new StellarWallets(dbs.confidential, chain, opts(), relayer, feed, true);
  api = new StellarWallets(dbs.confidential, chain, opts(), relayer, null, false);
});

afterAll(async () => {
  await dbs?.stop();
});

describe('USDC trustline lifecycle', () => {
  test('a new wallet gets a trustline signed on the device and is ready only after the network shows it', async () => {
    const kp = Keypair.random();
    await person('u-new', kp, null, 'provisioning');
    await worker.sweep();
    expect((await walletRow('u-new')).state).toBe('provisioning');
    expect((await api.status(caller('u-new')))!.address).toBeNull();

    chain.accounts.set(kp.publicKey(), { native: 20_000_000n, subentries: 0, trust: false, usdc: 0n, seq: 1n });
    await due();
    await worker.sweep();
    const pending = await api.status(caller('u-new'));
    expect(pending).toMatchObject({ state: 'trustline_pending', address: null, needsSignature: true, assetCode: 'USDC', assetIssuer: ISSUER });
    expect(chain.topUps).toHaveLength(0);

    const ready = await api.submitTrustline(caller('u-new'), await deviceTrust('u-new', kp));
    expect(ready).toMatchObject({ state: 'verified', address: kp.publicKey() });
    expect((await walletRow('u-new')).verified_at).not.toBeNull();
  });

  test('existing wallets with 1 XLM are topped up once, then wait for the device', async () => {
    const [a, b] = [Keypair.random(), Keypair.random()];
    await person('u-old-a', a, { native: 10_000_000n });
    await person('u-old-b', b, { native: 10_000_000n });
    chain.hold = true;
    await worker.sweep();
    expect((await walletRow('u-old-a')).reserve_hash).not.toBeNull();
    await due();
    await worker.sweep();
    expect(chain.topUps).toHaveLength(0);
    chain.hold = false;
    for (const env of chain.envelopes.keys()) chain.outcomes.delete(env.slice(6));
    await due();
    await worker.sweep();
    await due();
    await worker.sweep();
    expect(chain.topUps).toHaveLength(2);
    const needed = 3n * BASE_RESERVE + FEE_HEADROOM - 10_000_000n;
    expect(chain.topUps.every((t) => t.stroops === needed)).toBe(true);
    expect((await walletRow('u-old-a')).state).toBe('trustline_pending');
    expect((await api.status(caller('u-old-a')))!.needsSignature).toBe(true);
    await due();
    await worker.sweep();
    expect(chain.topUps).toHaveLength(2);
  });

  test('wallets that already trust the asset are marked ready without any transaction', async () => {
    const kp = Keypair.random();
    await person('u-has', kp, { trust: true, subentries: 1 });
    await worker.sweep();
    expect((await walletRow('u-has')).state).toBe('verified');
    expect(chain.topUps).toHaveLength(0);
    expect(chain.outcomes.size).toBe(0);
    expect(await api.prepareTrustline(caller('u-has'))).toBeNull();
  });

  test('a funder without XLM leaves the wallet in recovery, and it recovers later', async () => {
    const kp = Keypair.random();
    await person('u-broke', kp, { native: 10_000_000n });
    chain.funderBroke = true;
    await worker.sweep();
    expect(await walletRow('u-broke')).toMatchObject({ state: 'failed', failure: 'reserve', reserve_hash: null });
    await expect(api.prepareTrustline(caller('u-broke'))).rejects.toMatchObject({ code: 'NOT_READY' });
    chain.funderBroke = false;
    clock += 400;
    await worker.sweep();
    clock += 10;
    await worker.sweep();
    expect((await walletRow('u-broke')).state).toBe('trustline_pending');
    expect(chain.topUps).toHaveLength(1);
  });

  test('bad or foreign signatures and tampered setups are refused and nothing changes', async () => {
    const kp = Keypair.random();
    await person('u-sign', kp, { native: 20_000_000n });
    await worker.sweep();
    await expect(api.submitTrustline(caller('u-sign'), await deviceTrust('u-sign', kp, Keypair.random()))).rejects.toMatchObject({ code: 'SUSPICIOUS' });
    const evil = new TransactionBuilder(new Account(kp.publicKey(), '1'), { fee: '100', networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.changeTrust({ asset: new Asset('USDC', Keypair.random().publicKey()) }))
      .setTimebounds(0, clock + 300)
      .build();
    evil.sign(kp);
    await expect(api.submitTrustline(caller('u-sign'), evil.toXDR())).rejects.toMatchObject({ code: 'SUSPICIOUS' });
    const extra = new TransactionBuilder(new Account(kp.publicKey(), '1'), { fee: '100', networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.changeTrust({ asset: new Asset('USDC', ISSUER) }))
      .addOperation(Operation.payment({ destination: Keypair.random().publicKey(), asset: Asset.native(), amount: '1' }))
      .setTimebounds(0, clock + 300)
      .build();
    extra.sign(kp);
    await expect(api.submitTrustline(caller('u-sign'), extra.toXDR())).rejects.toMatchObject({ code: 'SUSPICIOUS' });
    const draft = await deviceTrust('u-sign', kp);
    clock += 10_000;
    await expect(api.submitTrustline(caller('u-sign'), draft)).rejects.toMatchObject({ code: 'EXPIRED' });
    expect(await walletRow('u-sign')).toMatchObject({ state: 'trustline_pending', trust_hash: null });
    expect(chain.accounts.get(kp.publicKey())!.trust).toBe(false);
  });

  test('RPC outages retry with backoff, end in recovery, and recover without losing state', async () => {
    const kp = Keypair.random();
    await person('u-rpc', kp, { native: 20_000_000n });
    chain.down = true;
    for (let i = 0; i < WALLET_DEFAULTS.maxAttempts; i++) {
      await worker.sweep();
      clock += 2_000;
    }
    expect(await walletRow('u-rpc')).toMatchObject({ state: 'failed', failure: 'network' });
    chain.down = false;
    await worker.sweep();
    expect((await walletRow('u-rpc')).state).toBe('trustline_pending');
  });

  test('a submitted trustline is not ready until the network confirms it, and an expired one can be signed again', async () => {
    const kp = Keypair.random();
    await person('u-wait', kp, { native: 20_000_000n });
    await worker.sweep();
    chain.hold = true;
    const view = await api.submitTrustline(caller('u-wait'), await deviceTrust('u-wait', kp));
    expect(view).toMatchObject({ state: 'submitted', address: null, needsSignature: false });
    await expect(api.prepareTrustline(caller('u-wait'))).rejects.toMatchObject({ code: 'IN_PROGRESS' });
    clock += 2_000;
    await worker.sweep();
    expect(await walletRow('u-wait')).toMatchObject({ state: 'trustline_pending', failure: 'expired', trust_hash: null });
    chain.hold = false;
    const done = await api.submitTrustline(caller('u-wait'), await deviceTrust('u-wait', kp));
    expect(done).toMatchObject({ state: 'verified', address: kp.publicKey() });
  });

  test('a removed trustline takes the address away again', async () => {
    const kp = Keypair.random();
    await person('u-gone', kp, { trust: true, subentries: 1 });
    expect((await api.status(caller('u-gone')))!.address).toBe(kp.publicKey());
    chain.accounts.get(kp.publicKey())!.trust = false;
    expect(await api.status(caller('u-gone'))).toMatchObject({ state: 'trustline_pending', address: null });
  });
});

describe('incoming Stellar payments', () => {
  test('USDC from an outside wallet and native XLM are recorded for the right person exactly once', async () => {
    const [ama, kofi] = [Keypair.random(), Keypair.random()];
    await person('u-ama', ama, { trust: true });
    await person('u-kofi', kofi, { trust: true });
    const varial = Keypair.random().publicKey();
    feed.records.set(ama.publicKey(), [
      { id: '900', paging_token: '900', type: 'create_account', transaction_hash: 'f'.repeat(64), created_at: '2026-12-14T09:00:00Z', funder: FUNDER, account: ama.publicKey(), starting_balance: '2.0000000' },
      payment(ama.publicKey(), { from: FUNDER, native: true, amount: '0.6000000' }),
      payment(ama.publicKey(), { from: varial, amount: '25.0000000' }),
      payment(ama.publicKey(), { native: true, amount: '100.0000000' }),
      payment(ama.publicKey(), { issuer: Keypair.random().publicKey(), amount: '5.0000000' }),
      payment(ama.publicKey(), { amount: '3.0000000', ok: false }),
      payment(Keypair.random().publicKey(), { amount: '9.0000000' }),
    ]);
    feed.records.set(kofi.publicKey(), [payment(kofi.publicKey(), { type: 'path_payment_strict_receive', amount: '7.0000000' })]);
    expect(await worker.incoming()).toBe(4);
    feed.records.get(ama.publicKey())!.push(payment(ama.publicKey(), { native: true, amount: '1.5000000' }));
    await dbs.confidential.query("update wallet_cursors set cursor = '900'");
    expect(await worker.incoming()).toBe(1);
    const mine = await api.deposits(caller('u-ama'));
    expect(mine.map((d) => [d.kind, d.units, d.state]).sort()).toEqual([
      ['other', '50000000', 'held'],
      ['usdc', '250000000', 'received'],
      ['xlm', '1000000000', 'held'],
      ['xlm', '15000000', 'held'],
    ]);
    expect(mine.find((d) => d.kind === 'usdc')!.sender).toBe(varial);
    expect((await api.deposits(caller('u-kofi'))).map((d) => [d.kind, d.units])).toEqual([['usdc', '70000000']]);
  });

  test('pages are followed, the cursor survives a restart, and outages lose nothing', async () => {
    const kp = Keypair.random();
    await person('u-page', kp, { trust: true });
    feed.records.set(kp.publicKey(), Array.from({ length: 8 }, () => payment(kp.publicKey(), { native: true, amount: '1.0000000' })));
    expect(await worker.incoming()).toBe(8);
    feed.down = true;
    await expect(worker.incoming()).rejects.toThrow('horizon 503');
    feed.down = false;
    feed.records.get(kp.publicKey())!.push(payment(kp.publicKey(), { amount: '2.0000000' }));
    const restarted = new StellarWallets(dbs.confidential, chain, opts(), relayer, feed, true);
    expect(await restarted.incoming()).toBe(1);
    expect(await restarted.incoming()).toBe(0);
    expect((await api.deposits(caller('u-page'), 50))).toHaveLength(9);
  });

  test('received USDC goes into the private balance once, only after the chain shows it', async () => {
    const kp = Keypair.random();
    await person('u-shield', kp, { trust: true, usdc: 250_000_000n });
    feed.records.set(kp.publicKey(), [payment(kp.publicKey(), { amount: '25.0000000' })]);
    await worker.incoming();
    const [dep] = await api.deposits(caller('u-shield'));
    const draft = (await api.prepareShield(caller('u-shield'), dep!.id))!;
    expect(draft.units).toBe('250000000');
    const entry = await authorizeEntry(xdr.SorobanAuthorizationEntry.fromXDR(draft.auth, 'base64'), kp, draft.latestLedger + 100, Networks.TESTNET);
    const request: InvocationRequest = { contract: draft.contract, fn: 'deposit', args: draft.args, auth: [entry.toXDR('base64')] };

    const tampered: InvocationRequest = { ...request, args: [draft.args[0]!, draft.args[1]!, nativeToScVal(250_000_001n, { type: 'i128' }).toXDR('base64')] };
    await expect(api.submitShield(caller('u-shield'), dep!.id, tampered)).rejects.toMatchObject({ code: 'SUSPICIOUS' });

    const first = await api.submitShield(caller('u-shield'), dep!.id, request);
    const again = await api.submitShield(caller('u-shield'), dep!.id, request);
    expect(first.state).toBe('shielding');
    expect(again.state).toBe('shielding');
    expect((await dbs.confidential.query("select count(*)::int as n from relay_jobs where operation_id like 'sh-%'")).rows[0].n).toBe(1);

    const op = (await dbs.confidential.query('select shield_operation from wallet_incoming where op_id = $1', [dep!.id])).rows[0].shield_operation;
    const txHash = 'c'.repeat(64);
    await dbs.confidential.query("update relay_jobs set state = 'confirmed', tx_hash = $2 where operation_id = $1", [op, txHash]);
    expect(await worker.settleShields()).toBe(0);
    await dbs.confidential.query(
      `insert into chain_events (id, stream, ledger, contract, topics, value, tx_hash, closed_at, source) values ($1, 's', 10, $2, $3, 'AAAAAQ==', $4, 1, 'rpc')`,
      ['ev-shield', TOKEN, JSON.stringify([xdr.ScVal.scvSymbol('deposit').toXDR('base64'), new Address(kp.publicKey()).toScVal().toXDR('base64')]), txHash],
    );
    expect(await worker.settleShields()).toBe(1);
    expect(await worker.settleShields()).toBe(0);
    expect((await api.deposits(caller('u-shield')))[0]).toMatchObject({ state: 'shielded', shieldTx: txHash });
    expect(await api.prepareShield(caller('u-shield'), dep!.id)).toBeNull();
  });

  test('a failed shield returns the deposit for another try under a new operation', async () => {
    const kp = Keypair.random();
    await person('u-retry', kp, { trust: true, usdc: 50_000_000n });
    feed.records.set(kp.publicKey(), [payment(kp.publicKey(), { amount: '5.0000000' })]);
    await worker.incoming();
    const [dep] = await api.deposits(caller('u-retry'));
    const sign = async () => {
      const d = (await api.prepareShield(caller('u-retry'), dep!.id))!;
      const e = await authorizeEntry(xdr.SorobanAuthorizationEntry.fromXDR(d.auth, 'base64'), kp, d.latestLedger + 100, Networks.TESTNET);
      return { contract: d.contract, fn: 'deposit', args: d.args, auth: [e.toXDR('base64')] };
    };
    await api.submitShield(caller('u-retry'), dep!.id, await sign());
    const first = (await dbs.confidential.query('select shield_operation from wallet_incoming where op_id = $1', [dep!.id])).rows[0].shield_operation;
    await dbs.confidential.query("update relay_jobs set state = 'failed' where operation_id = $1", [first]);
    await worker.settleShields();
    expect((await api.deposits(caller('u-retry')))[0]!.state).toBe('received');
    await api.submitShield(caller('u-retry'), dep!.id, await sign());
    const second = (await dbs.confidential.query('select shield_operation from wallet_incoming where op_id = $1', [dep!.id])).rows[0].shield_operation;
    expect(second).not.toBe(first);
  });

  test('another person cannot add someone else\'s deposit', async () => {
    const [a, b] = [Keypair.random(), Keypair.random()];
    await person('u-own', a, { trust: true, usdc: 50_000_000n });
    await person('u-other', b, { trust: true });
    feed.records.set(a.publicKey(), [payment(a.publicKey(), { amount: '5.0000000' })]);
    await worker.incoming();
    const [dep] = await api.deposits(caller('u-own'));
    await expect(api.prepareShield(caller('u-other'), dep!.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('parsing', () => {
  test('amounts convert to stroops exactly and malformed ones are refused', () => {
    expect(stroops('0.0000001')).toBe(1n);
    expect(stroops('25')).toBe(250_000_000n);
    expect(stroops('12.3456789')).toBe(123_456_789n);
    expect(() => stroops('1.23456789')).toThrow();
    expect(() => stroops('-1')).toThrow();
  });

  test('outgoing payments and contract transfers from the pool are ignored', () => {
    const me = Keypair.random().publicKey();
    const out = payment(Keypair.random().publicKey(), { from: me });
    expect(parseIncoming(me, out, USDC, new Set())).toBeNull();
    const fromPool: PaymentRecord = { ...payment(me), type: 'invoke_host_function', asset_balance_changes: [{ asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: ISSUER, type: 'transfer', from: TOKEN, to: me, amount: '3.0000000' }] };
    expect(parseIncoming(me, fromPool, USDC, new Set())).toBeNull();
    const sac: PaymentRecord = { ...fromPool, asset_balance_changes: [{ ...fromPool.asset_balance_changes![0]!, from: Keypair.random().publicKey() }] };
    expect(parseIncoming(me, sac, USDC, new Set())).toMatchObject({ kind: 'usdc', units: 30_000_000n });
  });
});

describe('manual XLM deposits routed to USDC', () => {
  const TIDEPOOL = Keypair.random().publicKey();
  async function xlmDeposit(uid: string, kp: Keypair, amount = '20.0000000', native = 216_000_000n) {
    await person(uid, kp, { trust: true, subentries: 1, native });
    feed.records.set(kp.publicKey(), [payment(kp.publicKey(), { native: true, amount })]);
    await worker.incoming();
    return (await api.deposits(caller(uid)))[0]!;
  }
  const quoteFor = (units: bigint, depositId = 'dep-1') => ({ depositId, address: TIDEPOOL, memo: '4815162342', units, expiresAt: clock + 3_600 });
  async function signed(uid: string, kp: Keypair, id: string, depositId = 'dep-1') {
    const candidate = (await api.routeCandidate(caller(uid), id))!;
    const draft = await api.prepareRoute(caller(uid), candidate, quoteFor(candidate.units, depositId));
    const tx = new Transaction(draft.envelope, draft.networkPassphrase);
    tx.sign(kp);
    return tx;
  }

  test('a manual XLM deposit is sent to the quoted conversion address with its memo, once', async () => {
    const kp = Keypair.random();
    const dep = await xlmDeposit('u-xlm', kp);
    expect(dep).toMatchObject({ kind: 'xlm', units: '200000000', state: 'held', autoRoute: true, routeState: null });
    const tx = await signed('u-xlm', kp, dep.id);
    const view = await api.submitRoute(caller('u-xlm'), dep.id, tx.toXDR());
    expect(view).toMatchObject({ routeState: 'submitted', routeDepositId: 'dep-1', routeTx: Buffer.from(tx.hash()).toString('hex') });
    expect(chain.payments).toEqual([{ from: kp.publicKey(), to: TIDEPOOL, stroops: 200_000_000n, memo: '4815162342' }]);
    expect(await api.submitRoute(caller('u-xlm'), dep.id, tx.toXDR())).toMatchObject({ routeState: 'submitted' });
    expect(await api.routeCandidate(caller('u-xlm'), dep.id)).toBeNull();
    await api.routeOutcome(caller('u-xlm'), dep.id, 'routed');
    expect((await api.deposits(caller('u-xlm')))[0]).toMatchObject({ routeState: 'routed' });
  });

  test('a payment to another address, for another amount or memo, or signed by someone else is refused', async () => {
    const kp = Keypair.random();
    const dep = await xlmDeposit('u-xlm-bad', kp);
    await signed('u-xlm-bad', kp, dep.id);
    const build = (o: { to?: string; amount?: string; memo?: string }) => {
      const tx = new TransactionBuilder(new Account(kp.publicKey(), '100'), { fee: '100', networkPassphrase: Networks.TESTNET })
        .addOperation(Operation.payment({ destination: o.to ?? TIDEPOOL, asset: Asset.native(), amount: o.amount ?? '20.0000000' }))
        .addMemo(Memo.id(o.memo ?? '4815162342'))
        .setTimebounds(0, clock + 300)
        .build();
      tx.sign(kp);
      return tx.toXDR();
    };
    await expect(api.submitRoute(caller('u-xlm-bad'), dep.id, build({ to: Keypair.random().publicKey() }))).rejects.toMatchObject({ code: 'SUSPICIOUS' });
    await expect(api.submitRoute(caller('u-xlm-bad'), dep.id, build({ amount: '21.0000000' }))).rejects.toMatchObject({ code: 'SUSPICIOUS' });
    await expect(api.submitRoute(caller('u-xlm-bad'), dep.id, build({ memo: '1' }))).rejects.toMatchObject({ code: 'SUSPICIOUS' });
    const stranger = new Transaction(build({}), Networks.TESTNET);
    stranger.signatures.length = 0;
    stranger.sign(Keypair.random());
    await expect(api.submitRoute(caller('u-xlm-bad'), dep.id, stranger.toXDR())).rejects.toMatchObject({ code: 'SUSPICIOUS' });
    expect(chain.payments).toHaveLength(0);
  });

  test('the wallet reserve is never spent and refunds from the converter are not sent back', async () => {
    const kp = Keypair.random();
    const dep = await xlmDeposit('u-xlm-low', kp, '20.0000000', 200_000_000n);
    await expect(api.routeCandidate(caller('u-xlm-low'), dep.id)).rejects.toMatchObject({ code: 'NOT_AVAILABLE' });
    const kp2 = Keypair.random();
    const dep2 = await xlmDeposit('u-xlm-refund', kp2);
    await api.submitRoute(caller('u-xlm-refund'), dep2.id, (await signed('u-xlm-refund', kp2, dep2.id)).toXDR());
    await api.routeOutcome(caller('u-xlm-refund'), dep2.id, 'refunded');
    feed.records.get(kp2.publicKey())!.push(payment(kp2.publicKey(), { from: TIDEPOOL, native: true, amount: '20.0000000' }));
    await worker.incoming();
    const refund = (await api.deposits(caller('u-xlm-refund'))).find((d) => d.sender === TIDEPOOL)!;
    expect(refund).toMatchObject({ kind: 'xlm', autoRoute: false });
    expect(await api.routeCandidate(caller('u-xlm-refund'), refund.id)).toBeNull();
  });

  test('a failed conversion can be quoted again under a new attempt', async () => {
    const kp = Keypair.random();
    const dep = await xlmDeposit('u-xlm-retry', kp);
    chain.hold = true;
    await api.submitRoute(caller('u-xlm-retry'), dep.id, (await signed('u-xlm-retry', kp, dep.id, 'dep-a')).toXDR());
    chain.hold = false;
    await api.routeOutcome(caller('u-xlm-retry'), dep.id, 'failed');
    const again = (await api.routeCandidate(caller('u-xlm-retry'), dep.id))!;
    expect(again).toMatchObject({ attempt: 1, routeState: 'failed' });
  });
});
