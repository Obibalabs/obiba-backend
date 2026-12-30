import { createHash, createPublicKey } from 'node:crypto';
import { cose, decodeCredentialPublicKey } from '@simplewebauthn/server/helpers';
import type { Pool, PoolClient } from 'pg';
import { constants, hash } from 'starknet';
import type { StarknetAccountService } from './accounts';
import { hexEquals, normalizeHex, splitU256, STARKNET_SEPOLIA_CHAIN_ID, unpackU256 } from './assets';
import type { RpcStarknetClient } from './rpc';
import { COUNCIL_DELAY_SECONDS } from './recovery-council';
import type { PgStarknetStore } from './store';
import type { StarknetAccountRecord, StarknetCallPayload, StarknetDeploymentConfig } from './types';

const WAITING_FOR_PASSKEY_MS = 15 * 60_000;
const DEPLOYMENT_RETRY_MS = 5 * 60_000;
const RPC_RETRY_MS = 60_000;
const CONFIRMATION_POLL_MS = 8_000;

interface Job {
  owner_uid: string;
  salt: string;
  passkey_id: string | null;
  deployment_address: string | null;
  deployment_tx_hash: string | null;
  deployment_retry_at: Date | null;
  account_id: string | null;
  admission_tx_hash: string | null;
  admission_retry_at: Date | null;
}

interface Credential {
  id: string;
  public_key: string;
}

interface Admission {
  address: string;
  sponsor: string;
}

export function passkeyPoint(publicKey: string): { x: string; y: string } | null {
  try {
    const key = decodeCredentialPublicKey(Buffer.from(publicKey, 'base64url'));
    if (!cose.isCOSEPublicKeyEC2(key) || key.get(cose.COSEKEYS.crv) !== cose.COSECRV.P256 ||
        key.get(cose.COSEKEYS.alg) !== cose.COSEALG.ES256) return null;
    const x = key.get(cose.COSEKEYS.x);
    const y = key.get(cose.COSEKEYS.y);
    if (x?.length !== 32 || y?.length !== 32) return null;
    const xBytes = Buffer.from(x);
    const yBytes = Buffer.from(y);
    createPublicKey({
      key: { kty: 'EC', crv: 'P-256', x: xBytes.toString('base64url'), y: yBytes.toString('base64url') },
      format: 'jwk',
    });
    return { x: normalizeHex('0x' + xBytes.toString('hex')), y: normalizeHex('0x' + yBytes.toString('hex')) };
  } catch {
    return null;
  }
}

function readPasskey(credential: Credential, rpIdHash: string) {
  const point = passkeyPoint(credential.public_key);
  return point && { id: credential.id, ...point, rpIdHash };
}

export class StarknetAccountProvisioning {
  private readonly chainId = normalizeHex(STARKNET_SEPOLIA_CHAIN_ID);
  private readonly asset: string;
  private readonly classHash: string;
  private readonly rpIdHash: string;

  constructor(
    private readonly pool: Pool,
    private readonly store: PgStarknetStore,
    private readonly accounts: StarknetAccountService,
    private readonly chain: RpcStarknetClient,
    private readonly config: StarknetDeploymentConfig,
    classHash: string,
    appOrigin: string,
    private readonly now: () => Date = () => new Date(),
    private readonly admission?: Admission,
    private readonly council?: string,
  ) {
    if (!hexEquals(config.chainId, this.chainId)) throw new Error('Starknet provisioning requires Sepolia');
    this.classHash = normalizeHex(classHash);
    if (this.classHash === '0x0') throw new Error('Starknet provisioning requires an account class');
    if (this.admission && (hexEquals(this.admission.address, '0x0') || hexEquals(this.admission.sponsor, '0x0'))) {
      throw new Error('Starknet admission requires a contract and a sponsor');
    }
    this.asset = normalizeHex(config.asset.address);
    this.rpIdHash = '0x' + createHash('sha256').update(new URL(appOrigin).hostname).digest('hex');
  }

  async run() {
    const db = await this.pool.connect();
    const lock = 'starknet.account_provisioning:' + this.chainId + ':' + this.asset;
    let locked = false;
    try {
      const result = await db.query<{ acquired: boolean }>(
        'select pg_try_advisory_lock(hashtextextended($1, 0)) as acquired', [lock],
      );
      locked = result.rows[0]?.acquired === true;
      if (!locked) return { linked: 0, failed: 0 };
      if (!hexEquals(await this.chain.getChainId(), this.chainId)) throw new Error('Starknet provisioning chain mismatch');

      await this.retireRemovedPasskeys(db);
      await db.query(
        `update starknet.account_provisioning p
         set salt = gen_random_uuid(), passkey_id = null, deployment_address = null, deployment_tx_hash = null,
             deployment_retry_at = null, account_id = null, admission_tx_hash = null, admission_retry_at = null,
             next_attempt_at = $3
         from starknet.accounts a
         where a.id = p.account_id and a.status = 'ARCHIVED'
           and p.chain_id = $1 and p.asset_contract = $2`,
        [this.chainId, this.asset, this.now()],
      );

      await db.query(
        `insert into starknet.account_provisioning (owner_uid, chain_id, asset_contract, next_attempt_at)
         select u.uid, $1, $2, $3 from identity.users u where u.status = 'active'
           and not exists (select 1 from starknet.account_provisioning p
             where p.owner_uid = u.uid and p.chain_id = $1 and p.asset_contract = $2)
           and not exists (select 1 from starknet.accounts a
             where a.owner_uid = u.uid and a.account_class = 'PERSONAL' and a.asset_contract = $2
               and a.status <> 'ARCHIVED')
         order by u.uid limit 100
         on conflict (owner_uid, chain_id, asset_contract) do nothing`,
        [this.chainId, this.asset, this.now()],
      );
      const jobs = await db.query<Job>(
        `select p.* from starknet.account_provisioning p
         join identity.users u on u.uid = p.owner_uid and u.status = 'active'
         where p.chain_id = $1 and p.asset_contract = $2 and p.next_attempt_at <= $3
           and (p.account_id is null or ($4 and p.deployment_address is not null and p.admission_completed_at is null))
           and (exists (select 1 from identity.passkeys k
                  join identity.devices d on d.public_key = k.device_public_key and d.uid = k.uid and d.status = 'active'
                  where k.uid = p.owner_uid and k.status = 'active'
                  and (p.passkey_id is null or k.id = p.passkey_id))
                or (p.account_id is null and exists (select 1 from starknet.accounts a where a.owner_uid = p.owner_uid
                  and a.account_class = 'PERSONAL' and a.asset_contract = p.asset_contract)))
         order by p.next_attempt_at, p.owner_uid limit 5`,
        [this.chainId, this.asset, this.now(), Boolean(this.admission)],
      );
      let linked = 0;
      let failed = 0;
      for (const job of jobs.rows) {
        try {
          if (await this.process(db, job)) linked += 1;
        } catch {
          await this.delay(db, job, RPC_RETRY_MS);
          failed += 1;
        }
      }
      return { linked, failed };
    } finally {
      try {
        if (locked) await db.query('select pg_advisory_unlock(hashtextextended($1, 0))', [lock]);
      } catch {
        db.release(true);
        throw new Error('Starknet provisioning lock release failed');
      }
      db.release();
    }
  }

  private async retireRemovedPasskeys(db: PoolClient) {
    await db.query(
      `update starknet.account_provisioning p
       set salt = gen_random_uuid(), passkey_id = null, deployment_address = null, deployment_tx_hash = null,
           deployment_retry_at = null, admission_tx_hash = null, admission_retry_at = null, next_attempt_at = $3
       from identity.passkeys k
       where k.id = p.passkey_id and k.status = 'revoked' and p.account_id is null
         and p.chain_id = $1 and p.asset_contract = $2`,
      [this.chainId, this.asset, this.now()],
    );
    const { rows } = await db.query<{ account_id: string; address: string; owner_uid: string; device: string }>(
      `select a.id as account_id, a.smart_account_address as address, a.owner_uid, k.device_public_key as device
       from starknet.account_provisioning p
       join starknet.accounts a on a.id = p.account_id and a.status = 'ACTIVE'
       join identity.passkeys k on k.id = p.passkey_id and k.status = 'revoked'
       where p.chain_id = $1 and p.asset_contract = $2
         and a.guardian_address is null
         and starknet.passkey_savings_state(p.owner_uid, k.device_public_key) = 'EMPTY'
       order by a.id limit 5`,
      [this.chainId, this.asset],
    );
    for (const row of rows) {
      const held = await this.chain.callContract(this.asset, 'balance_of', [row.address]).catch(() => null);
      if (held?.length !== 2 || unpackU256(held, 0) !== 0n) continue;
      await db.query(
        `with retired as (
           update starknet.accounts set status = 'ARCHIVED', updated_at = now()
           where id = $1 and status = 'ACTIVE' and starknet.passkey_savings_state($2, $3) = 'EMPTY' returning id)
         insert into audit.log(actor, action, target, outcome, details)
         select 'worker', 'savings.account.retired', id::text, 'ALLOWED', '{"reason":"passkey_removed"}'::jsonb from retired`,
        [row.account_id, row.owner_uid, row.device],
      );
    }
  }

  private async process(db: PoolClient, job: Job): Promise<boolean> {
    const args = [job.owner_uid, this.chainId, this.asset];
    const existing = await this.store.listAccountsByOwner(job.owner_uid, 'PERSONAL', db);
    let account = existing.find((record) => hexEquals(record.assetContract, this.asset) &&
      (!job.account_id || job.account_id === record.id));
    let provisionedAddress = job.deployment_address;
    if (job.account_id && !account) throw new Error('Starknet provisioned account missing');
    if (!account) {
      const credentials = await db.query<Credential>(
        `select k.id, k.public_key from identity.passkeys k
         join identity.devices d on d.public_key = k.device_public_key and d.uid = k.uid and d.status = 'active'
         where k.uid = $1 and k.status = 'active'
           and ($2::uuid is null or k.id = $2)
         order by k.created_at, k.id`,
        [job.owner_uid, job.passkey_id],
      );
      const passkey = credentials.rows.map((row) => readPasskey(row, this.rpIdHash)).find((key) => key !== null);
      if (!passkey) {
        await this.delay(db, job, WAITING_FOR_PASSKEY_MS);
        return false;
      }
      const { x, y, rpIdHash } = passkey;
      const calldata = [
        '0x0', ...(this.council ? [normalizeHex(this.council), '0x' + COUNCIL_DELAY_SECONDS.toString(16)] : ['0x0', '0x0']), this.config.gatewayAddress, this.config.ledgerAddress, '0x0',
        ...[x, y, rpIdHash].flatMap((value) => splitU256(BigInt(value))),
      ];
      const salt = '0x' + job.salt.replaceAll('-', '');
      const address = normalizeHex(hash.calculateContractAddressFromHash(salt, this.classHash, calldata, '0x0'));
      if (job.deployment_address && !hexEquals(job.deployment_address, address)) {
        throw new Error('Starknet provisioning plan changed');
      }
      if (!job.deployment_address) {
        await db.query(
          `update starknet.account_provisioning set passkey_id = $4, deployment_address = $5
           where owner_uid = $1 and chain_id = $2 and asset_contract = $3`,
          [...args, passkey.id, address],
        );
      }
      provisionedAddress = address;
      const deployedClass = await this.chain.getClassHashAt(address);
      if (!deployedClass) {
        if (job.deployment_tx_hash) {
          const receipt = await this.chain.getTransactionReceipt(job.deployment_tx_hash);
          if (receipt && receipt.executionStatus !== 'REVERTED' && receipt.finalityStatus !== 'REJECTED') {
            await this.delay(db, job, RPC_RETRY_MS);
            return false;
          }
        }
        if (job.deployment_retry_at && job.deployment_retry_at > this.now()) {
          await this.delay(db, job, RPC_RETRY_MS);
          return false;
        }
        const calls: StarknetCallPayload[] = [{
          contractAddress: constants.UDC.ADDRESS,
          entrypoint: constants.UDC.ENTRYPOINT,
          calldata: [this.classHash, salt, '0x0', '0x' + calldata.length.toString(16), ...calldata],
        }];
        if (this.admission) calls.push(await this.admissionCall(this.admission, address));
        await db.query(
          `update starknet.account_provisioning set deployment_retry_at = $4, next_attempt_at = $5
           where owner_uid = $1 and chain_id = $2 and asset_contract = $3`,
          [...args, new Date(this.now().getTime() + DEPLOYMENT_RETRY_MS), new Date(this.now().getTime() + RPC_RETRY_MS)],
        );
        const { txHash } = await this.chain.submitRelayedCalls({
          actorAddress: address,
          calls,
          opId: salt,
          outsideNonce: null,
        });
        await db.query(
          `update starknet.account_provisioning set deployment_tx_hash = $4, next_attempt_at = $5
           where owner_uid = $1 and chain_id = $2 and asset_contract = $3`,
          [...args, normalizeHex(txHash), new Date(this.now().getTime() + CONFIRMATION_POLL_MS)],
        );
        return false;
      }
      if (!hexEquals(deployedClass, this.classHash)) throw new Error('Starknet account class mismatch');
      account = await this.accounts.registerAccount({
        ownerUid: job.owner_uid,
        accountClass: 'PERSONAL',
        smartAccountAddress: address,
        starkPublicKey: '0x0',
        passkey: { x, y, rpIdHash },
        ...(this.council ? { guardianAddress: this.council, recoveryDelaySec: COUNCIL_DELAY_SECONDS } : {}),
      }, true);
    }
    if (!job.account_id) {
      await db.query(
        `update starknet.account_provisioning set account_id = $4
         where owner_uid = $1 and chain_id = $2 and asset_contract = $3`,
        [...args, account.id],
      );
    }
    if (this.admission && provisionedAddress && hexEquals(provisionedAddress, account.smartAccountAddress)) {
      await this.admit(db, job, account, this.admission);
    }
    return !job.account_id;
  }

  private async admit(db: PoolClient, job: Job, account: StarknetAccountRecord, admission: Admission) {
    const args = [job.owner_uid, this.chainId, this.asset];
    const address = account.smartAccountAddress;
    const [accountClass, , canReceive, blocked] = await this.chain.callContract(this.config.gatewayAddress, 'get_account_status', [address]);
    if (hexEquals(accountClass ?? '0x0', '0x1') && hexEquals(canReceive ?? '0x0', '0x1') && hexEquals(blocked ?? '0x1', '0x0')) {
      if (!account.gatewayAdmitted || !account.canReceive || account.frozen) await this.accounts.syncAccountFromChain(account.id);
      await db.query(
        `update starknet.account_provisioning set admission_completed_at = $4
         where owner_uid = $1 and chain_id = $2 and asset_contract = $3`,
        [...args, this.now()],
      );
      return;
    }
    if (!accountClass || !blocked || !hexEquals(accountClass, '0x0') || !hexEquals(blocked, '0x0') ||
        account.frozen || account.status === 'ARCHIVED' || account.status === 'RECOVERY_PENDING') {
      await this.delay(db, job, WAITING_FOR_PASSKEY_MS);
      return;
    }
    if (job.admission_tx_hash) {
      const receipt = await this.chain.getTransactionReceipt(job.admission_tx_hash);
      if (receipt && receipt.executionStatus !== 'REVERTED' && receipt.finalityStatus !== 'REJECTED') {
        await this.delay(db, job, CONFIRMATION_POLL_MS);
        return;
      }
    }
    if (job.admission_retry_at && job.admission_retry_at > this.now()) {
      await this.delay(db, job, CONFIRMATION_POLL_MS);
      return;
    }
    const call = await this.admissionCall(admission, address);
    const now = this.now().getTime();
    await db.query(
      `update starknet.account_provisioning set admission_retry_at = $4, next_attempt_at = $5
       where owner_uid = $1 and chain_id = $2 and asset_contract = $3`,
      [...args, new Date(now + DEPLOYMENT_RETRY_MS), new Date(now + CONFIRMATION_POLL_MS)],
    );
    const { txHash } = await this.chain.submitRelayedCalls({
      actorAddress: address,
      calls: [call],
      opId: '0x' + job.salt.replaceAll('-', ''),
      outsideNonce: null,
    });
    await db.query(
      `update starknet.account_provisioning set admission_tx_hash = $4
       where owner_uid = $1 and chain_id = $2 and asset_contract = $3`,
      [...args, normalizeHex(txHash)],
    );
  }

  private async admissionCall(admission: Admission, address: string) {
    const [gateway, sponsor, classHash, council] = await this.chain.callContract(admission.address, 'get_admission_config', []);
    if (!gateway || !sponsor || !classHash || !hexEquals(gateway, this.config.gatewayAddress) ||
        !hexEquals(sponsor, admission.sponsor) || !hexEquals(classHash, this.classHash) || !hexEquals(council ?? '0x0', this.council ?? '0x0')) {
      throw new Error('Starknet admission contract binding mismatch');
    }
    return { contractAddress: admission.address, entrypoint: 'admit_provisioned_account', calldata: [address] };
  }

  private async delay(db: PoolClient, job: Job, ms: number) {
    await db.query(
      `update starknet.account_provisioning set next_attempt_at = greatest(next_attempt_at, $4)
       where owner_uid = $1 and chain_id = $2 and asset_contract = $3`,
      [job.owner_uid, this.chainId, this.asset, new Date(this.now().getTime() + ms)],
    );
  }
}
