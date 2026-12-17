import { createHash } from 'node:crypto';
import { Address, Keypair, Networks, StrKey, authorizeEntry, xdr } from '@stellar/stellar-sdk';
import type { Pool } from 'pg';
import { PERSONAL_DEFAULTS, PersonalAccounts } from '../src/personal/service';
import type { PersonalChain } from '../src/personal/chain';
import { PROOF_BYTES } from '../src/personal/validate';
import type { Relayer } from '../src/relayer';
import type { InvocationRequest } from '../src/soroban';

const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 7));
const KEY_A = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 11));
const OMNIBUS = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 19));
const SPEND = '11'.repeat(64);
const VIEW = '22'.repeat(64);
const CALLER = { uid: 'uid-emp-1', email: 'emp@example.com', emailVerified: true, authTime: 1_700_000_000 };

async function signedRegister(account: Keypair, auditorId: number, latestLedger: number, nonce = 1): Promise<InvocationRequest> {
  const proof = Buffer.alloc(PROOF_BYTES, nonce);
  const payload = xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('pvk'), val: xdr.ScVal.scvBytes(Buffer.from(VIEW, 'hex')) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('y'), val: xdr.ScVal.scvBytes(Buffer.from(SPEND, 'hex')) }),
  ]);
  const data = xdr.ScVal.scvBytes(
    xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('payload'), val: payload }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('proof'), val: xdr.ScVal.scvBytes(proof) }),
    ]).toXDR(),
  );
  const args = [
    new Address(account.publicKey()).toScVal(),
    xdr.ScVal.scvU32(auditorId),
    data,
  ];
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(account.publicKey()).toScAddress(),
        nonce: xdr.Int64.fromString(String(nonce)),
        signatureExpirationLedger: latestLedger + 50,
        signature: xdr.ScVal.scvVec([]),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: Address.fromString(TOKEN).toScAddress(),
          functionName: 'register',
          args,
        }),
      ),
      subInvocations: [],
    }),
  });
  const signed = await authorizeEntry(entry, account, latestLedger + 50, Networks.TESTNET);
  return {
    contract: TOKEN,
    fn: 'register',
    args: args.map((a) => a.toXDR('base64')),
    auth: [signed.toXDR('base64')],
  };
}

interface AccountRow {
  uid: string;
  account: string;
  spending_key: string;
  viewing_key: string;
  auditor_id: number;
  state: string;
  register_request: InvocationRequest | null;
  register_operation: string | null;
  attempts: number;
  failure: string | null;
  prepared_at: number | null;
  next_run_at: number;
}

function makeFakeDb(initial?: Partial<AccountRow>) {
  const row: AccountRow = {
    uid: CALLER.uid,
    account: KEY_A.publicKey(),
    spending_key: SPEND,
    viewing_key: VIEW,
    auditor_id: 42,
    state: 'awaiting_registration',
    register_request: null,
    register_operation: null,
    attempts: 0,
    failure: null,
    prepared_at: null,
    next_run_at: 1_700_000_000,
    ...initial,
  };
  const query = async (sql: string, params: any[] = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') return { rows: [], rowCount: 0 };
    if (s.startsWith('SELECT state, account, spending_key, viewing_key, auditor_id, failure FROM personal_accounts')) {
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (s.startsWith('SELECT * FROM personal_accounts WHERE uid = $1 FOR UPDATE')) {
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (s.startsWith('SELECT state, register_request FROM personal_accounts WHERE uid = $1')) {
      return { rows: [{ state: row.state, register_request: row.register_request }], rowCount: 1 };
    }
    if (s.startsWith('SELECT point FROM auditor_key_pool')) {
      return { rows: [{ point: '33'.repeat(64) }], rowCount: 1 };
    }
    if (s.startsWith("UPDATE personal_accounts SET state = 'awaiting_registration'")) {
      row.state = 'awaiting_registration';
      row.attempts = 0;
      row.failure = null;
      row.register_request = null;
      row.register_operation = null;
      row.next_run_at = Number(params[1]);
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("UPDATE personal_accounts SET state = 'provisioning'")) {
      row.state = 'provisioning';
      row.register_request = JSON.parse(params[1]);
      row.register_operation = null;
      row.attempts = 0;
      row.failure = null;
      const now = Number(params[2]);
      row.next_run_at = row.prepared_at === null && row.next_run_at > now ? Math.min(row.next_run_at, now + 30) : now;
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith('UPDATE personal_accounts SET next_run_at = to_timestamp($2 + 30)')) {
      const now = Number(params[1]);
      const eligible =
        (row.state === 'provisioning' || row.state === 'registering' || (row.state === 'awaiting_registration' && row.prepared_at === null)) &&
        row.next_run_at <= now;
      if (!eligible) return { rows: [], rowCount: 0 };
      row.next_run_at = now + 30;
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (s.startsWith('UPDATE personal_accounts SET prepared_at = to_timestamp($2)')) {
      row.prepared_at = Number(params[1]);
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("UPDATE personal_accounts SET state = 'registering'")) {
      row.state = 'registering';
      row.register_operation = params[1];
      row.next_run_at = Number(params[2]);
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith('UPDATE personal_accounts SET state = $2, failure = $3')) {
      row.state = params[1];
      row.failure = params[2];
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith('UPDATE personal_accounts SET next_run_at = to_timestamp($2)')) {
      row.next_run_at = Number(params[1]);
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`unexpected sql: ${s}`);
  };
  const db = {
    query,
    connect: async () => ({ query, release: () => undefined }),
  } as unknown as Pool;
  return { db, row };
}

describe('PersonalAccounts provisioning race, retry recovery, and payroll shield wake-up', () => {
  it('submits registration immediately when register() arrives while prepare() is in flight without colliding or stalling', async () => {
    let now = 1_700_000_000;
    const { db, row } = makeFakeDb();
    const submitted: string[] = [];
    const activated: string[] = [];
    let releaseCreate!: () => void;
    const createStarted = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    let allowCreateFinish!: () => void;
    const createGate = new Promise<void>((resolve) => {
      allowCreateFinish = resolve;
    });

    const chain: PersonalChain = {
      latestLedger: async () => 5_000,
      accountExists: async () => false,
      createAccount: async () => {
        releaseCreate();
        await createGate;
        return 'tx-create';
      },
      auditorAccount: async () => null,
      auditorKey: async () => '44'.repeat(64),
      bindAuditorKey: async () => 'tx-bind',
      membershipPending: async () => false,
      allowRegistration: async () => 'tx-allow',
      confidentialAccount: async () => null,
    };
    const jobs = new Map<string, { state: string; txHash: string | null }>();
    const relayer = {
      job: async (opId: string) => jobs.get(opId) ?? null,
      submit: async (opId: string) => {
        submitted.push(opId);
        jobs.set(opId, { state: 'queued', txHash: null });
        return { state: 'queued', txHash: null };
      },
    } as unknown as Relayer;
    const directory = {
      profile: async () => ({ uid: CALLER.uid, active: true, handle: 'emp', displayName: 'Emp' }),
    } as any;

    const svc = new PersonalAccounts(db, directory, chain, relayer, {
      ...PERSONAL_DEFAULTS,
      token: TOKEN,
      passphrase: Networks.TESTNET,
      groupId: 1,
      now: () => now,
      onActivated: async (uid) => {
        activated.push(uid);
      },
    });

    const provisionPromise = svc.provision();
    await createStarted;

    const req = await signedRegister(KEY_A, 42, 5_000, 1);
    const regView = await svc.register(CALLER, req);
    expect(regView.state).toBe('provisioning');
    expect(row.next_run_at).toBeGreaterThan(now);

    const concurrentClaim = await svc.provision();
    expect(concurrentClaim).toBe(0);

    allowCreateFinish();
    await provisionPromise;

    expect(submitted).toHaveLength(1);
    expect(row.state).toBe('registering');

    jobs.set(submitted[0]!, { state: 'confirmed', txHash: 'a'.repeat(64) });
    now += 2;
    await svc.provision();

    expect(row.state).toBe('active');
    expect(activated).toEqual([CALLER.uid]);
  });

  it('recovers from failed registration by resetting state on setup() and using a fresh relay operationId on retry', async () => {
    const now = 1_700_000_000;
    const baseOp = `pr-${createHash('sha256').update(`${CALLER.uid}:${KEY_A.publicKey()}`).digest('hex').slice(0, 40)}`;
    const { db, row } = makeFakeDb({
      state: 'failed',
      failure: 'registration',
      attempts: 1,
      prepared_at: now - 10,
      register_operation: baseOp,
    });
    const jobs = new Map<string, { state: string; txHash: string | null }>([
      [baseOp, { state: 'failed', txHash: null }],
    ]);
    const submitted: string[] = [];
    const relayer = {
      job: async (opId: string) => jobs.get(opId) ?? null,
      submit: async (opId: string) => {
        submitted.push(opId);
        jobs.set(opId, { state: 'queued', txHash: null });
        return { state: 'queued', txHash: null };
      },
    } as unknown as Relayer;
    const chain: PersonalChain = {
      latestLedger: async () => 5_000,
      accountExists: async () => true,
      createAccount: async () => 'tx',
      auditorAccount: async () => KEY_A.publicKey(),
      auditorKey: async () => '44'.repeat(64),
      bindAuditorKey: async () => 'tx',
      membershipPending: async () => true,
      allowRegistration: async () => 'tx',
      confidentialAccount: async () => null,
    };
    const directory = {
      profile: async () => ({ uid: CALLER.uid, active: true, handle: 'emp', displayName: 'Emp' }),
    } as any;

    const svc = new PersonalAccounts(db, directory, chain, relayer, {
      ...PERSONAL_DEFAULTS,
      token: TOKEN,
      passphrase: Networks.TESTNET,
      groupId: 1,
      now: () => now,
    });

    const resetView = await svc.setup(CALLER, { account: KEY_A.publicKey(), spendingKey: SPEND, viewingKey: VIEW });
    expect(resetView.state).toBe('awaiting_registration');

    const freshReq = await signedRegister(KEY_A, 42, 5_000, 2);
    await svc.register(CALLER, freshReq);
    await svc.provision();

    expect(submitted).toHaveLength(1);
    expect(submitted[0]).not.toBe(baseOp);
    expect(row.state).toBe('registering');
  });

  it('tags confidential payroll batch events in wallet() as :payroll:<payoutId> instead of :deposit', async () => {
    const payoutId = '11111111-2222-3333-4444-555555555555';
    const batchTxHash = 'b'.repeat(64);
    const db = {
      query: async (sql: string) => {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s.startsWith('SELECT state, account, auditor_id FROM personal_accounts')) {
          return { rows: [{ state: 'active', account: KEY_A.publicKey(), auditor_id: 42 }], rowCount: 1 };
        }
        if (s.startsWith('SELECT id, ledger, topics, value, tx_hash, closed_at FROM chain_events')) {
          return {
            rows: [
              {
                id: 'evt-1',
                ledger: 5001,
                topics: [new Address(OMNIBUS.publicKey()).toScVal().toXDR('base64'), new Address(KEY_A.publicKey()).toScVal().toXDR('base64')],
                value: '',
                tx_hash: batchTxHash,
                closed_at: 1_700_000_100,
              },
            ],
            rowCount: 1,
          };
        }
        if (s.startsWith('SELECT uid, account FROM personal_accounts')) return { rows: [], rowCount: 0 };
        if (s.startsWith('SELECT account FROM testnet_custody_keys')) return { rows: [{ account: OMNIBUS.publicKey() }], rowCount: 1 };
        if (s.startsWith('SELECT b.tx_hash, c.kind, c.deposit_id::text AS deposit_id FROM shield_credits')) {
          return { rows: [{ tx_hash: batchTxHash, kind: 'payroll', deposit_id: payoutId }], rowCount: 1 };
        }
        throw new Error(`unexpected sql: ${s}`);
      },
      connect: async () => {
        throw new Error('unexpected connect');
      },
    } as unknown as Pool;
    const chain: PersonalChain = {
      latestLedger: async () => 5_005,
      accountExists: async () => true,
      createAccount: async () => 'tx',
      auditorAccount: async () => KEY_A.publicKey(),
      auditorKey: async () => '44'.repeat(64),
      bindAuditorKey: async () => 'tx',
      membershipPending: async () => false,
      allowRegistration: async () => 'tx',
      confidentialAccount: async () => ({
        spendingKey: SPEND,
        viewingKey: VIEW,
        spendable: '0'.repeat(128),
        receiving: '0'.repeat(128),
        auditorId: 42,
      }),
    };
    const svc = new PersonalAccounts(db, {} as any, chain, {} as any, {
      ...PERSONAL_DEFAULTS,
      token: TOKEN,
      passphrase: Networks.TESTNET,
      groupId: 1,
      now: () => 1_700_000_200,
    });
    const w = await svc.wallet(CALLER, null);
    expect(w?.events).toHaveLength(1);
    expect(w?.events[0]?.counterparty).toBe(`:payroll:${payoutId}`);
  });
});
