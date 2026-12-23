import { Pool } from 'pg';
import { createStrk20ApprovalStore } from '../src/strk20-approval-store';
import { createStrk20Approvals } from '../src/strk20-custody';

const pgUrl = process.env.STARKNET_PG_TEST_URL;
const describePg = pgUrl ? describe : describe.skip;

const untilPending = async (
  approvals: { list: (userId: string) => Promise<{ digest: string } | null> }, userId: string, digest: string,
) => {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if ((await approvals.list(userId))?.digest === digest) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('approval never became pending');
};

const webAuthnSignature = (authenticatorBytes = 37, clientBytes = 134): string[] => {
  const felt = (value: bigint | number) => '0x' + value.toString(16);
  const authenticator = Array.from({ length: authenticatorBytes }, (_value, index) => index % 256);
  const client = Array.from({ length: clientBytes }, (_value, index) => (index * 7) % 256);
  return [2, 0xaaaa, 0xbbbb, 0xcccc, 0xdddd, 9, 36, authenticator.length,
    ...authenticator, client.length, ...client].map(felt);
};

describePg('STRK20 approval store', () => {
  const admin = new Pool({ connectionString: pgUrl });
  const store = createStrk20ApprovalStore(admin);

  beforeEach(async () => {
    await admin.query('truncate starknet.strk20_approvals');
  });

  afterAll(async () => {
    await admin.end();
  });

  it('accepts a real WebAuthn signature, which is far longer than a bare stark signature', async () => {
    const signature = webAuthnSignature();
    expect(signature.length).toBeGreaterThan(150);
    await store.open('user-1', { digest: '0x1', stage: 'SUBMIT' }, 60_000);
    await expect(store.approve('user-1', '0x1', signature)).resolves.toBe(true);
    const outcome = await store.outcome('0x1');
    expect(outcome).toEqual({ state: 'APPROVED', signature });
  });

  it('still refuses an empty or malformed signature', async () => {
    await store.open('user-1', { digest: '0x1', stage: 'SUBMIT' }, 60_000);
    await expect(store.approve('user-1', '0x1', [])).rejects.toThrow('STRK20 approval unavailable');
    await expect(store.approve('user-1', '0x1', ['0xAB'])).rejects.toThrow('STRK20 approval unavailable');
    await expect(store.approve('user-1', '0x1', ['nope'])).rejects.toThrow('STRK20 approval unavailable');
    expect(await store.outcome('0x1')).toEqual({ state: 'PENDING' });
  });

  it('refuses a signature with more words than any authenticator produces', async () => {
    await store.open('user-1', { digest: '0x1', stage: 'SUBMIT' }, 60_000);
    await expect(store.approve('user-1', '0x1', webAuthnSignature(37, 4_000)))
      .rejects.toThrow('STRK20 approval unavailable');
  });

  it('resolves a waiting request end to end with a WebAuthn signature', async () => {
    const approvals = createStrk20Approvals(5_000, store);
    const signature = webAuthnSignature();
    const waiting = approvals.request('user-1', { digest: '0x1', stage: 'SUBMIT' });
    await untilPending(approvals, 'user-1', '0x1');
    await approvals.approve('user-1', '0x1', signature);
    await expect(waiting).resolves.toEqual(signature);
  });

  it('keeps a waiting request answerable when the store rejects the write', async () => {
    const broken = { ...store, approve: async () => { throw new Error('store down'); } };
    const approvals = createStrk20Approvals(5_000, broken);
    const signature = webAuthnSignature();
    const waiting = approvals.request('user-1', { digest: '0x1', stage: 'SUBMIT' });
    await untilPending(approvals, 'user-1', '0x1');
    await approvals.approve('user-1', '0x1', signature);
    await expect(waiting).resolves.toEqual(signature);
  });

  it('reports a store failure when nothing is waiting in this process', async () => {
    const broken = { ...store, approve: async () => { throw new Error('store down'); } };
    const approvals = createStrk20Approvals(5_000, broken);
    await expect(approvals.approve('user-2', '0x1', webAuthnSignature())).rejects.toThrow('store down');
  });
});
