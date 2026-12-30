import { createHash, generateKeyPairSync, randomInt, randomUUID } from 'node:crypto';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import { Pool } from 'pg';
import { constants, hash } from 'starknet';
import {
  CIRCLE_SEPOLIA_USDC,
  PgStarknetStore,
  RpcStarknetClient,
  STARKNET_SEPOLIA_CHAIN_ID,
  StarknetAccountProvisioning,
  StarknetAccountService,
  StarknetPaymentOrchestrator,
  normalizeHex,
  splitU256,
  type StarknetDeploymentConfig,
} from '../src';

const connectionString = process.env.STARKNET_PROVISIONING_PG_TEST_URL;
const describePg = connectionString ? describe : describe.skip;
const classHash = '0x2003';
const appOrigin = 'https://app.obiba.test';
const config: StarknetDeploymentConfig = {
  chainId: STARKNET_SEPOLIA_CHAIN_ID,
  rpcUrl: 'https://starknet-sepolia.invalid',
  asset: CIRCLE_SEPOLIA_USDC,
  gatewayAddress: '0x1001',
  ledgerAddress: '0x1002',
  vaultAddress: '0x1003',
  complianceRegistryAddress: '0x1005',
  personalAccountClassHash: classHash,
  businessAccountClassHash: '0x2002',
  requireLockedLedger: true,
};

describePg('Starknet account provisioning on PostgreSQL', () => {
  const admin = new Pool({ connectionString });
  const worker = new Pool({ connectionString, options: '-c role=obiba_worker' });
  const app = new Pool({ connectionString, options: '-c role=obiba_app' });

  afterAll(async () => {
    await app.end();
    await worker.end();
    await admin.end();
  });

  it.each([false, true])('links a new sponsored account after a lost response (automatic admission: %s)', async (automaticAdmission) => {
    const uid = 'test-' + randomUUID();
    const waitingUid = 'test-' + randomUUID();
    const disabledUid = 'test-' + randomUUID();
    const phone = randomInt(1_000_000, 9_999_997);
    for (const [index, user] of [uid, waitingUid, disabledUid].entries()) {
      await admin.query(
        `insert into identity.users (uid, display_name, email, phone_e164, status)
         values ($1, $2, $3, $4, $5)`,
        [user, 'Test user', user + '@example.test', '+23320' + (phone + index), user === disabledUid ? 'disabled' : 'active'],
      );
    }
    const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const { x, y } = publicKey.export({ format: 'jwk' });
    const xBytes = Buffer.from(x!, 'base64url');
    const yBytes = Buffer.from(y!, 'base64url');
    const point = new Map<number, number | Uint8Array>([[1, 2], [3, -7], [-1, 1], [-2, xBytes], [-3, yBytes]]);
    const rpIdHash = BigInt('0x' + createHash('sha256').update(new URL(appOrigin).hostname).digest('hex'));
    const signer = 'ed25519:' + ('a'.repeat(11) + randomUUID().replaceAll('-', '').replaceAll('0', '1'));
    await admin.query("insert into identity.devices (uid, public_key, status) values ($1, $2, 'active')", [uid, signer]);
    await admin.query(
      `insert into identity.passkeys (uid, credential_id, public_key, device_public_key, status, wrapped_key, wrap_iv, prf_salt, usable_at)
       values ($1, $2, $3, $4, 'active', $5, $6, $7, now() + interval '23 hours')`,
      [uid, randomUUID(), Buffer.from(isoCBOR.encode(point)).toString('base64url'), signer, 'a'.repeat(64), 'a'.repeat(16), 'a'.repeat(43)],
    );

    let deployed: string | null = null;
    let admitted = false;
    const admissionContract = '0x2010';
    const admission = { address: admissionContract, sponsor: '0x2011' };
    let currentTime = new Date();
    const chain = new RpcStarknetClient(config.rpcUrl);
    jest.spyOn(chain, 'getChainId').mockResolvedValue(config.chainId);
    jest.spyOn(chain, 'getBlockNumber').mockResolvedValue(42);
    jest.spyOn(chain, 'getClassHashAt').mockImplementation(async (address) => address === deployed ? classHash : null);
    jest.spyOn(chain, 'callContractAt').mockResolvedValue(['0x0', '0x0']);
    jest.spyOn(chain, 'callContract').mockImplementation(async (_address, entrypoint) => {
      switch (entrypoint) {
        case 'account_class': return ['0x1'];
        case 'get_public_key': return ['0x0'];
        case 'get_passkey': return ['0x1', ...splitU256(BigInt('0x' + xBytes.toString('hex'))), ...splitU256(BigInt('0x' + yBytes.toString('hex')))];
        case 'get_passkey_rp_id_hash': return splitU256(rpIdHash);
        case 'get_recovery_state': return ['0x0', '0x0', '0x0', '0x0', '0x0'];
        case 'get_policy': return [config.gatewayAddress, config.ledgerAddress];
        case 'get_admission_config': return [config.gatewayAddress, admission.sponsor, classHash];
        case 'get_account_status': return admitted ? ['0x1', '0x1', '0x1', '0x0', '0x0', '0x0'] : ['0x0', '0x0', '0x0', '0x0', '0x0', '0x0'];
        default: throw new Error('Unexpected account RPC');
      }
    });
    const submitted = jest.spyOn(chain, 'submitRelayedCalls').mockImplementation(async (request) => {
      expect(request.calls).toHaveLength(automaticAdmission ? 2 : 1);
      const call = request.calls[0]!;
      expect(call.contractAddress).toBe(constants.UDC.ADDRESS);
      expect(call.entrypoint).toBe(constants.UDC.ENTRYPOINT);
      const [deployedClass, salt, uniqueness, size, ...constructor] = call.calldata;
      expect([deployedClass, uniqueness, Number(size)]).toEqual([classHash, '0x0', 12]);
      expect(constructor.slice(0, 6)).toEqual(['0x0', '0x0', '0x0', config.gatewayAddress, config.ledgerAddress, '0x0']);
      deployed = normalizeHex(hash.calculateContractAddressFromHash(salt!, classHash, constructor, '0x0'));
      if (automaticAdmission) {
        expect(request.calls[1]).toEqual({ contractAddress: admissionContract, entrypoint: 'admit_provisioned_account', calldata: [deployed] });
        expect(request.outsideNonce).toBeNull();
        admitted = true;
      }
      throw new Error('RPC response lost');
    });
    const store = new PgStarknetStore(worker);
    const accounts = new StarknetAccountService(store, chain, config);
    const provisioner = new StarknetAccountProvisioning(worker, store, accounts, chain, config, classHash, appOrigin,
      () => currentTime, automaticAdmission ? admission : undefined);
    await Promise.all([provisioner.run(), provisioner.run()]);
    expect(submitted).toHaveBeenCalledTimes(1);
    expect(await store.listAccountsByOwner(uid)).toHaveLength(0);

    await expect(accounts.registerAccount({
      ownerUid: waitingUid,
      accountClass: 'PERSONAL',
      smartAccountAddress: deployed!,
      starkPublicKey: '0x0',
    })).rejects.toThrow('Account registration mode mismatch');

    currentTime = new Date(currentTime.getTime() + 61_000);
    await expect(provisioner.run()).resolves.toEqual({ linked: 1, failed: 0 });
    await expect(provisioner.run()).resolves.toEqual({ linked: 0, failed: 0 });
    expect(submitted).toHaveBeenCalledTimes(1);
    expect(await store.listAccountsByOwner(uid)).toMatchObject([
      { ownerUid: uid, smartAccountAddress: deployed, starkPublicKey: '0x0', passkeyEnabled: true,
        gatewayAdmitted: automaticAdmission, canReceive: automaticAdmission, status: automaticAdmission ? 'ACTIVE' : 'PROVISIONING' },
    ]);
    const jobs = await admin.query(
      'select owner_uid, account_id, admission_completed_at from starknet.account_provisioning where owner_uid = any($1)',
      [[uid, waitingUid, disabledUid]],
    );
    expect(jobs.rows).toHaveLength(2);
    expect(jobs.rows).toEqual(expect.arrayContaining([
      { owner_uid: uid, account_id: expect.any(String), admission_completed_at: automaticAdmission ? expect.any(Date) : null },
      { owner_uid: waitingUid, account_id: null, admission_completed_at: null },
    ]));
    const accountId = (await store.listAccountsByOwner(uid))[0]!.id;
    if (!automaticAdmission) {
      submitted.mockImplementationOnce(async (request) => {
        expect(request.outsideNonce).toBeNull();
        expect(request.calls).toEqual([{ contractAddress: admissionContract, entrypoint: 'admit_provisioned_account', calldata: [deployed] }]);
        return { txHash: '0x5001' };
      });
      jest.spyOn(chain, 'getTransactionReceipt').mockResolvedValue(null);
      const backfill = new StarknetAccountProvisioning(worker, store, accounts, chain, config, classHash, appOrigin,
        () => currentTime, admission);
      await Promise.all([backfill.run(), backfill.run()]);
      currentTime = new Date(currentTime.getTime() + 8_000);
      await backfill.run();
      expect(submitted).toHaveBeenCalledTimes(2);
      admitted = true;
      currentTime = new Date(currentTime.getTime() + 8_000);
      await backfill.run();
      expect((await admin.query('select admission_completed_at from starknet.account_provisioning where account_id = $1', [accountId])).rows)
        .toEqual([{ admission_completed_at: currentTime }]);
      expect(await store.listAccountsByOwner(uid)).toMatchObject([{ id: accountId, status: 'ACTIVE', gatewayAdmitted: true, canReceive: true }]);
      expect(submitted).toHaveBeenCalledTimes(2);
    }
    const queueAccess = await admin.query<{ allowed: boolean }>(
      "select has_table_privilege('obiba_app', 'starknet.account_provisioning', 'SELECT, INSERT, UPDATE') as allowed",
    );
    expect(queueAccess.rows[0]?.allowed).toBe(false);
    const session = await app.connect();
    try {
      await session.query('begin');
      await session.query("select set_config('obiba.uid', $1, true)", [waitingUid]);
      expect((await session.query('select * from starknet.savings_passkey($1)', [accountId])).rows).toEqual([]);
      const backup = [accountId, '0xa', '0xb', 'a'.repeat(64), 'b'.repeat(16)];
      const storeBackup = 'select starknet.save_savings_key_backup($1,$2,$3,$4,$5) as stored';
      expect((await session.query(storeBackup, backup)).rows).toEqual([{ stored: false }]);
      await session.query("select set_config('obiba.uid', $1, true)", [uid]);
      expect((await session.query(storeBackup, backup)).rows).toEqual([{ stored: true }]);
      expect((await session.query(storeBackup, [accountId, '0xc', '0xd', ...backup.slice(3)])).rows).toEqual([{ stored: false }]);
      expect((await session.query('select wrapped_key, wrap_iv from starknet.savings_passkey($1)', [accountId])).rows)
        .toEqual([{ wrapped_key: backup[3], wrap_iv: backup[4] }]);
      const appStore = new PgStarknetStore(app);
      const orchestrator = new StarknetPaymentOrchestrator(appStore, config);
      const operation = {
        accountId, operationType: 'KEY_REGISTER' as const, idempotencyKey: 'test-savings-key', outsideNonce: '0x1',
        publicAmountUnits: null, destinationAddress: null,
        callPayload: [{ contractAddress: deployed!, entrypoint: 'execute_from_outside', calldata: ['0x1'] }],
      };
      expect((await orchestrator.enqueueOperation(operation, session)).created).toBe(true);
      expect((await orchestrator.enqueueOperation(operation, session)).created).toBe(false);
      expect(await appStore.listOperationsByAccount(accountId, session)).toHaveLength(1);
      await session.query("select set_config('obiba.uid', $1, true)", [waitingUid]);
      expect(await appStore.listOperationsByAccount(accountId, session)).toHaveLength(0);
    } finally {
      await session.query('rollback');
      session.release();
    }

    const firstAddress = deployed;
    const statusOf = async () => (await admin.query('select status from starknet.accounts where id = $1', [accountId])).rows[0].status;
    await admin.query("update starknet.accounts set status = 'ACTIVE', public_balance_units = 5 where id = $1", [accountId]);
    await admin.query('delete from starknet.savings_key_backups where account_id = $1', [accountId]);
    const passkeyId = (await admin.query('select passkey_id from starknet.account_provisioning where account_id = $1', [accountId])).rows[0].passkey_id;
    const setPasskey = (status: string) => admin.query(
      `update identity.passkeys set status = $2, wrapped_key = case when $2 = 'active' then $3 end, wrap_iv = case when $2 = 'active' then $4 end,
         revoked_at = case when $2 = 'revoked' then now() end where id = $1`, [passkeyId, status, 'a'.repeat(64), 'a'.repeat(16)]);
    let onChain = 7n;
    const reads = (chain.callContract as unknown as jest.SpyInstance).getMockImplementation()!;
    jest.spyOn(chain, 'callContract').mockImplementation(async (address, entrypoint, calldata) =>
      entrypoint === 'balance_of' ? splitU256(onChain) : reads(address, entrypoint, calldata));
    await setPasskey('revoked');
    await provisioner.run();
    expect(await statusOf()).toBe('ACTIVE');
    await admin.query('update starknet.accounts set public_balance_units = 0 where id = $1', [accountId]);
    await provisioner.run();
    expect(await statusOf()).toBe('ACTIVE');
    onChain = 0n;
    await setPasskey('active');
    await provisioner.run();
    expect(await statusOf()).toBe('ACTIVE');
    await setPasskey('revoked');
    await provisioner.run();
    expect(await statusOf()).toBe('ARCHIVED');
    expect((await admin.query("select count(*)::int as n from audit.log where action = 'savings.account.retired' and target = $1", [accountId])).rows).toEqual([{ n: 1 }]);
    expect(submitted).toHaveBeenCalledTimes(automaticAdmission ? 1 : 2);
    currentTime = new Date(currentTime.getTime() + 16 * 60_000);
    await setPasskey('active');
    expect(await store.listAccountsByOwner(uid)).toEqual([]);
    admitted = false;
    submitted.mockImplementationOnce(async (request) => {
      const call = request.calls[0]!;
      const [, salt, , , ...constructor] = call.calldata;
      deployed = normalizeHex(hash.calculateContractAddressFromHash(salt!, classHash, constructor, '0x0'));
      if (automaticAdmission) admitted = true;
      return { txHash: '0x6001' };
    });
    currentTime = new Date(currentTime.getTime() + 61_000);
    await provisioner.run();
    expect(deployed).not.toBe(firstAddress);
    currentTime = new Date(currentTime.getTime() + 61_000);
    await expect(provisioner.run()).resolves.toEqual({ linked: 1, failed: 0 });
    expect(await store.listAccountsByOwner(uid)).toMatchObject([
      { ownerUid: uid, smartAccountAddress: deployed, starkPublicKey: '0x0', passkeyEnabled: true },
    ]);
    expect((await admin.query('select status from starknet.accounts where id = $1', [accountId])).rows)
      .toEqual([{ status: 'ARCHIVED' }]);
  });

  it('creates new accounts under the recovery council and keeps them when the passkey is lost', async () => {
    const council = '0x2020';
    const uid = 'test-' + randomUUID();
    await admin.query("insert into identity.users (uid, display_name, email, phone_e164, status) values ($1, 'Test user', $1 || '@example.test', $2, 'active')", [uid, '+23324' + randomInt(1_000_000, 9_999_999)]);
    const { x, y } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'jwk' });
    const [xBytes, yBytes] = [Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')];
    const point = new Map<number, number | Uint8Array>([[1, 2], [3, -7], [-1, 1], [-2, xBytes], [-3, yBytes]]);
    const signer = 'ed25519:' + ('b'.repeat(11) + randomUUID().replaceAll('-', '').replaceAll('0', '1'));
    await admin.query("insert into identity.devices (uid, public_key, status) values ($1, $2, 'active')", [uid, signer]);
    await admin.query(
      `insert into identity.passkeys (uid, credential_id, public_key, device_public_key, status, wrapped_key, wrap_iv, prf_salt)
       values ($1, $2, $3, $4, 'active', $5, $6, $7)`,
      [uid, randomUUID(), Buffer.from(isoCBOR.encode(point)).toString('base64url'), signer, 'a'.repeat(64), 'a'.repeat(16), 'a'.repeat(43)]);
    const rpIdHash = BigInt('0x' + createHash('sha256').update(new URL(appOrigin).hostname).digest('hex'));
    const admission = { address: '0x2010', sponsor: '0x2011' };
    let deployed: string | null = null;
    let admissionCouncil = '0x0';
    const constructors: string[][] = [];
    const chain = new RpcStarknetClient(config.rpcUrl);
    jest.spyOn(chain, 'getChainId').mockResolvedValue(config.chainId);
    jest.spyOn(chain, 'getBlockNumber').mockResolvedValue(42);
    jest.spyOn(chain, 'getClassHashAt').mockImplementation(async (address) => (address === deployed ? classHash : null));
    jest.spyOn(chain, 'callContractAt').mockResolvedValue(['0x0', '0x0']);
    jest.spyOn(chain, 'callContract').mockImplementation(async (_address, entrypoint) => {
      switch (entrypoint) {
        case 'account_class': return ['0x1'];
        case 'get_public_key': return ['0x0'];
        case 'get_passkey': return ['0x1', ...splitU256(BigInt('0x' + xBytes.toString('hex'))), ...splitU256(BigInt('0x' + yBytes.toString('hex')))];
        case 'get_passkey_rp_id_hash': return splitU256(rpIdHash);
        case 'get_recovery_state': return [council, '0x15180', '0x0', '0x0', '0x0'];
        case 'get_policy': return [config.gatewayAddress, config.ledgerAddress];
        case 'get_admission_config': return [config.gatewayAddress, admission.sponsor, classHash, admissionCouncil];
        case 'get_account_status': return ['0x1', '0x1', '0x1', '0x0', '0x0', '0x0'];
        case 'balance_of': return ['0x0', '0x0'];
        default: throw new Error('Unexpected account RPC');
      }
    });
    jest.spyOn(chain, 'submitRelayedCalls').mockImplementation(async ({ calls }) => {
      const [, salt, , , ...constructor] = calls[0]!.calldata;
      const address = normalizeHex(hash.calculateContractAddressFromHash(salt!, classHash, constructor, '0x0'));
      if (constructor.includes('0x' + BigInt('0x' + xBytes.toString('hex').slice(32)).toString(16))) {
        constructors.push(constructor);
        deployed = address;
      }
      throw new Error('RPC response lost');
    });
    let time = Date.now();
    const store = new PgStarknetStore(worker);
    const provisioner = new StarknetAccountProvisioning(worker, store, new StarknetAccountService(store, chain, config), chain, config, classHash, appOrigin, () => new Date(time), admission, council);
    const step = async () => {
      time += 20 * 60_000;
      return provisioner.run().catch(() => null);
    };
    await step();
    expect(constructors).toHaveLength(0);
    admissionCouncil = council;
    await step();
    expect(constructors).toHaveLength(1);
    expect(constructors[0]!.slice(0, 5)).toEqual(['0x0', council, '0x15180', config.gatewayAddress, config.ledgerAddress]);
    await step();
    const row = async () => (await admin.query('select guardian_address, recovery_delay_sec::int as delay, status from starknet.accounts where owner_uid = $1', [uid])).rows;
    expect(await row()).toEqual([{ guardian_address: council, delay: 86400, status: 'ACTIVE' }]);
    await admin.query("update identity.passkeys set status = 'revoked', wrapped_key = null, wrap_iv = null, revoked_at = now() where uid = $1", [uid]);
    await step();
    expect(await row()).toEqual([{ guardian_address: council, delay: 86400, status: 'ACTIVE' }]);
  });
});
