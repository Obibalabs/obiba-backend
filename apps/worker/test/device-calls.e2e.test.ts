import { randomBytes } from 'node:crypto';
import pino from 'pino';
import { LocalSigner, MemoryNonceSource, RpcError, type FinalTxStatus, type NearRpc } from '@obiba/near';
import { AccountCallRunner } from '../src/calls';
import { RecoveryRunner } from '../src/recovery';
import { KeyPair, signDelegate } from '../../api/test/setup';
import { startDb, type Harness } from '../../../packages/db/test/harness';

jest.setTimeout(180_000);

const RELAYER = 'relay.obibajk.near';
const OK: FinalTxStatus = { status: { SuccessValue: '' }, receipts_outcome: [] } as unknown as FinalTxStatus;
const REJECTED: FinalTxStatus = { status: { Failure: { ActionError: {} } }, receipts_outcome: [] } as unknown as FinalTxStatus;

let db: Harness;
let seq = 0;

class FakeRpc {
  sent = 0;
  height = 1_000n;
  send: () => Promise<FinalTxStatus> = async () => OK;
  status: () => Promise<FinalTxStatus> = async () => OK;
  async finalBlock() {
    return { height: this.height, hash: '11111111111111111111111111111111', timestampNs: 0n };
  }
  async viewAccessKey() {
    return { nonce: 1, permission: 'FullAccess' };
  }
  async sendTx() {
    this.sent += 1;
    return this.send();
  }
  async txStatus() {
    return this.status();
  }
}

function runner(rpc: FakeRpc, ensure: () => Promise<unknown> = async () => undefined) {
  return new AccountCallRunner(
    db.as.worker,
    rpc as unknown as NearRpc,
    new LocalSigner(randomBytes(32).toString('hex'), false),
    new MemoryNonceSource(),
    { take: async () => true },
    { relayerAccount: RELAYER, accountSuffix: '.obibajk.near', maxGas: 300_000_000_000_000n, maxRelaysPerUserPerDay: 100 },
    pino({ level: 'silent' }),
    { publish: async () => 0 },
    { ensure } as never,
  );
}

async function seed(method: 'add_device' | 'remove_device', kind: string, passkey: boolean) {
  seq += 1;
  const uid = `uid-devcall-${seq}`;
  const account = `u-devcall${String(seq).padStart(3, '0')}.obibajk.near`;
  const browser = KeyPair.fromRandom('ed25519');
  const target = KeyPair.fromRandom('ed25519').getPublicKey().toString();
  await db.admin.query("insert into identity.users(uid, display_name, phone_e164, email) values ($1, 'Ama', '+233241234567', $1 || '@example.com')", [uid]);
  await db.admin.query("insert into chain.accounts(account_id, uid, status) values ($1, $2, 'active')", [account, uid]);
  await db.admin.query("insert into identity.devices(uid, public_key, initial, status) values ($1, $2, true, 'active')", [uid, browser.getPublicKey().toString()]);
  await db.admin.query("insert into identity.devices(uid, public_key, initial, status, kind) values ($1, $2, false, $3, $4)", [uid, target, method === 'add_device' ? 'pending' : 'active', passkey ? 'passkey' : 'browser']);
  if (passkey) {
    await db.admin.query(
      `insert into identity.passkeys(uid, credential_id, public_key, device_public_key, wrapped_key, wrap_iv, prf_salt, status)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [uid, randomBytes(32).toString('base64url'), randomBytes(77).toString('base64url'), target, randomBytes(48).toString('base64'), randomBytes(12).toString('base64'), randomBytes(32).toString('base64url'), method === 'add_device' ? 'pending' : 'active'],
    );
  }
  const callId = randomBytes(16).toString('hex');
  const args = Buffer.from(JSON.stringify({ public_key: target, guardian_sig: 'G'.repeat(86) + '==', guardian_nonce: '1' })).toString('base64');
  await db.admin.query("insert into ops.account_calls(call_id, uid, account_id, method, args_b64, status, signed_delegate) values ($1, $2, $3, $4, $5, 'SUBMITTED', $6)", [
    callId,
    uid,
    account,
    method,
    args,
    signDelegate(browser, account, method, args),
  ]);
  await db.admin.query("insert into ops.device_grants(call_id, uid, public_key, kind, ref, expires_at) values ($1, $2, $3, $4, 'ref', now() + interval '10 minutes')", [callId, uid, target, kind]);
  return { uid, callId, target };
}

async function state(uid: string, target: string) {
  const device = (await db.admin.query('select status from identity.devices where public_key = $1', [target])).rows[0]?.status;
  const passkey = (await db.admin.query('select status, wrapped_key is null as wiped from identity.passkeys where device_public_key = $1', [target])).rows[0];
  const notes = (await db.admin.query('select kind from ops.notifications where uid = $1', [uid])).rows.map((r) => r.kind);
  const mails = (await db.admin.query("select payload->>'kind' as kind from infra.outbox where topic = 'notify.email' and payload->>'uid' = $1", [uid])).rows.map((r) => r.kind);
  return { device, passkey, notes, mails };
}

beforeAll(async () => {
  db = await startDb();
});

afterAll(async () => {
  await db?.stop();
});

describe('device calls settle into devices, passkeys and notifications', () => {
  it('activates an enrolled passkey and tells the user', async () => {
    const { uid, callId, target } = await seed('add_device', 'passkey_enroll', true);
    expect(await runner(new FakeRpc()).run(callId)).toBe('settled');
    expect(await state(uid, target)).toEqual({ device: 'active', passkey: { status: 'active', wiped: false }, notes: ['PASSKEY_ADDED'], mails: ['PASSKEY_ADDED'] });
  });

  it('activates a browser added with a passkey and tells the user about the new sign-in', async () => {
    const { uid, callId, target } = await seed('add_device', 'passkey_signin', false);
    expect(await runner(new FakeRpc()).run(callId)).toBe('settled');
    expect(await state(uid, target)).toEqual({ device: 'active', passkey: undefined, notes: ['DEVICE_ADDED'], mails: ['DEVICE_ADDED'] });
  });

  it('revokes the pending device and wipes the wrapped key when the chain rejects the add', async () => {
    const { uid, callId, target } = await seed('add_device', 'passkey_enroll', true);
    const rpc = new FakeRpc();
    rpc.send = async () => REJECTED;
    expect(await runner(rpc).run(callId)).toBe('failed');
    expect(await state(uid, target)).toEqual({ device: 'revoked', passkey: { status: 'revoked', wiped: true }, notes: [], mails: [] });
  });

  it('revokes a removed passkey and wipes its wrapped key', async () => {
    const { uid, callId, target } = await seed('remove_device', 'device_remove', true);
    expect(await runner(new FakeRpc()).run(callId)).toBe('settled');
    expect(await state(uid, target)).toEqual({ device: 'revoked', passkey: { status: 'revoked', wiped: true }, notes: ['PASSKEY_REMOVED'], mails: ['PASSKEY_REMOVED'] });
  });
});

describe('relay retries never send a device call twice', () => {
  it('rechecks by hash after an unknown outcome instead of resending', async () => {
    const { uid, callId, target } = await seed('add_device', 'passkey_signin', false);
    const rpc = new FakeRpc();
    rpc.send = async () => {
      throw new RpcError('timeout', 'transport');
    };
    await expect(runner(rpc).run(callId)).rejects.toThrow('timeout');
    expect((await db.admin.query('select status, tx_hash from ops.account_calls where call_id = $1', [callId])).rows[0]).toMatchObject({ status: 'SUBMITTED', tx_hash: expect.any(String) });
    rpc.status = async () => {
      throw new RpcError('UNKNOWN_TRANSACTION', 'handler');
    };
    await expect(runner(rpc).run(callId)).rejects.toThrow('UNKNOWN_TRANSACTION');
    rpc.status = async () => OK;
    expect(await runner(rpc).run(callId)).toBe('settled');
    expect(rpc.sent).toBe(1);
    expect((await state(uid, target)).device).toBe('active');
  });

  it('fails a dropped transaction only after its delegate can no longer execute', async () => {
    const { uid, callId, target } = await seed('add_device', 'passkey_signin', false);
    const rpc = new FakeRpc();
    rpc.send = async () => {
      throw new RpcError('timeout', 'transport');
    };
    await expect(runner(rpc).run(callId)).rejects.toThrow();
    rpc.status = async () => {
      throw new RpcError('UNKNOWN_TRANSACTION', 'handler');
    };
    rpc.height = 1_250n;
    await expect(runner(rpc).run(callId)).rejects.toThrow('UNKNOWN_TRANSACTION');
    rpc.height = 1_301n;
    expect(await runner(rpc).run(callId)).toBe('failed');
    expect(rpc.sent).toBe(1);
    expect((await db.admin.query('select reason from ops.account_calls where call_id = $1', [callId])).rows[0].reason).toBe('dropped');
    expect((await state(uid, target)).device).toBe('revoked');
  });

  it('clears the hash and rebuilds after the relayer nonce is rejected', async () => {
    const { callId } = await seed('add_device', 'passkey_signin', false);
    const rpc = new FakeRpc();
    rpc.send = async () => {
      throw new RpcError('InvalidNonce', 'handler');
    };
    await expect(runner(rpc).run(callId)).rejects.toThrow('InvalidNonce');
    expect((await db.admin.query('select tx_hash from ops.account_calls where call_id = $1', [callId])).rows[0].tx_hash).toBeNull();
    rpc.send = async () => OK;
    expect(await runner(rpc).run(callId)).toBe('settled');
  });
});

describe('a change that cannot be sent never blocks the next one', () => {
  const refused = async () => {
    throw new RpcError('INVALID_TRANSACTION: NotEnoughBalance', 'handler');
  };
  const age = (callId: string, seconds: number) =>
    db.admin.query('update ops.account_calls set created_at = now() - make_interval(secs => $2), updated_at = now() - make_interval(secs => $2) where call_id = $1', [callId, seconds]);

  it('retries at first, then gives up and clears the pending passkey', async () => {
    const { uid, callId, target } = await seed('add_device', 'passkey_enroll', true);
    await expect(runner(new FakeRpc(), refused).run(callId)).rejects.toThrow('NotEnoughBalance');
    await age(callId, 50);
    expect(await runner(new FakeRpc(), refused).run(callId)).toBe('failed');
    expect(await state(uid, target)).toMatchObject({ device: 'revoked', passkey: { status: 'revoked', wiped: true } });
  });

  it('never gives up on a change that may have reached the chain', async () => {
    const { callId } = await seed('add_device', 'passkey_enroll', true);
    const rpc = new FakeRpc();
    rpc.send = async () => {
      throw new RpcError('timeout', 'transport');
    };
    await expect(runner(rpc).run(callId)).rejects.toThrow('timeout');
    await age(callId, 500);
    rpc.status = async () => {
      throw new RpcError('UNKNOWN_TRANSACTION', 'handler');
    };
    await expect(runner(rpc).run(callId)).rejects.toThrow('UNKNOWN_TRANSACTION');
    rpc.status = async () => OK;
    expect(await runner(rpc).sweep()).toBeGreaterThanOrEqual(1);
    expect((await db.admin.query('select status from ops.account_calls where call_id = $1', [callId])).rows[0].status).toBe('SETTLED');
  });

  it('recovers from one rejected relayer nonce without waiting for a retry', async () => {
    const { callId } = await seed('add_device', 'passkey_enroll', true);
    const rpc = new FakeRpc();
    rpc.send = async () => {
      if (rpc.sent === 1) throw new RpcError('INVALID_TRANSACTION: InvalidNonce', 'handler');
      return OK;
    };
    expect(await runner(rpc).run(callId)).toBe('settled');
    expect(rpc.sent).toBe(2);
  });
});

describe('a completed recovery leaves no old way in', () => {
  it('revokes every other device and every passkey, and wipes the wrapped keys', async () => {
    const { uid, target } = await seed('remove_device', 'device_remove', true);
    const account = (await db.admin.query<{ account_id: string }>('select account_id from chain.accounts where uid = $1', [uid])).rows[0]!.account_id;
    const newKey = KeyPair.fromRandom('ed25519').getPublicKey().toString();
    await db.admin.query("insert into identity.devices(uid, public_key, initial, status) values ($1, $2, false, 'pending')", [uid, newKey]);
    await db.admin.query("insert into ops.recoveries(uid, account_id, new_public_key, status, method, executable_at, updated_at) values ($1, $2, $3, 'PENDING_TIMELOCK', 'KIT', now() - interval '1 hour', now() - interval '1 hour')", [uid, account, newKey]);
    const rpc = {
      view: async () => ({ devices: [newKey], recovery: null }),
      viewAccessKeyList: async () => [{ public_key: newKey, access_key: { permission: 'FullAccess' } }],
    } as unknown as NearRpc;
    const recoveries = new RecoveryRunner(db.as.worker, rpc, new LocalSigner(randomBytes(32).toString('hex'), false), new MemoryNonceSource(), { take: async () => true }, { relayerAccount: RELAYER, accountSuffix: '.obibajk.near', maxGas: 300_000_000_000_000n }, pino({ level: 'silent' }), { publish: async () => 0 }, { ensure: async () => undefined } as never);
    expect(await recoveries.tick()).toBeGreaterThanOrEqual(1);
    const devices = (await db.admin.query<{ public_key: string; status: string }>('select public_key, status from identity.devices where uid = $1', [uid])).rows;
    expect(devices.filter((d) => d.status !== 'revoked').map((d) => d.public_key)).toEqual([newKey]);
    expect((await state(uid, target)).passkey).toEqual({ status: 'revoked', wiped: true });
  });
});

describe('a device-signed cancel with no session', () => {
  async function cancelCall(tracked: boolean) {
    const { uid } = await seed('remove_device', 'device_remove', false);
    const account = (await db.admin.query<{ account_id: string }>('select account_id from chain.accounts where uid = $1', [uid])).rows[0]!.account_id;
    const browser = KeyPair.fromRandom('ed25519');
    const callId = randomBytes(16).toString('hex');
    await db.admin.query("insert into ops.account_calls(call_id, uid, account_id, method, args_b64, status, signed_delegate) values ($1, $2, $3, 'cancel_recovery', 'e30=', 'SUBMITTED', $4)", [callId, uid, account, signDelegate(browser, account, 'cancel_recovery', 'e30=')]);
    if (tracked) {
      await db.admin.query("insert into ops.recoveries(uid, account_id, new_public_key, status, method) values ($1, $2, $3, 'PENDING_TIMELOCK', 'SMS')", [uid, account, KeyPair.fromRandom('ed25519').getPublicKey().toString()]);
    }
    return { uid, callId };
  }

  it('relays it and tells the user when no tracked recovery will report it', async () => {
    const { uid, callId } = await cancelCall(false);
    expect(await runner(new FakeRpc()).run(callId)).toBe('settled');
    expect((await state(uid, 'ed25519:none')).notes).toEqual(['RECOVERY_CANCELLED']);
  });

  it('leaves the message to the recovery tracker when it knows the recovery', async () => {
    const { uid, callId } = await cancelCall(true);
    expect(await runner(new FakeRpc()).run(callId)).toBe('settled');
    expect((await state(uid, 'ed25519:none')).notes).toEqual([]);
  });
});
