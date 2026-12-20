import { createHash, createPublicKey } from 'node:crypto';
import { cose, decodeCredentialPublicKey } from '@simplewebauthn/server/helpers';
import type { Pool, PoolClient } from 'pg';
import { constants, hash } from 'starknet';
import type { StarknetAccountService } from './accounts';
import { hexEquals, normalizeHex, splitU256, STARKNET_SEPOLIA_CHAIN_ID } from './assets';
import type { RpcStarknetClient } from './rpc';
import type { PgStarknetStore } from './store';
import type { StarknetDeploymentConfig } from './types';

const WAITING_FOR_PASSKEY_MS = 15 * 60_000;
const DEPLOYMENT_RETRY_MS = 5 * 60_000;
const RPC_RETRY_MS = 60_000;

interface Job {
  owner_uid: string;
  salt: string;
  passkey_id: string | null;
  deployment_address: string | null;
  deployment_tx_hash: string | null;
  deployment_retry_at: Date | null;
}

interface Credential {
  id: string;
  public_key: string;
}

function readPasskey(credential: Credential, rpIdHash: string) {
  try {
    const key = decodeCredentialPublicKey(Buffer.from(credential.public_key, 'base64url'));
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
    return {
      id: credential.id,
      x: normalizeHex('0x' + xBytes.toString('hex')),
      y: normalizeHex('0x' + yBytes.toString('hex')),
      rpIdHash,
    };
  } catch {
    return null;
  }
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
  ) {
    if (!hexEquals(config.chainId, this.chainId)) throw new Error('Starknet provisioning requires Sepolia');
    this.classHash = normalizeHex(classHash);
    if (this.classHash === '0x0') throw new Error('Starknet provisioning requires an account class');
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

      await db.query(
        `insert into starknet.account_provisioning (owner_uid, chain_id, asset_contract, next_attempt_at)
         select u.uid, $1, $2, $3 from identity.users u where u.status = 'active'
           and not exists (select 1 from starknet.account_provisioning p
             where p.owner_uid = u.uid and p.chain_id = $1 and p.asset_contract = $2)
           and not exists (select 1 from starknet.accounts a
             where a.owner_uid = u.uid and a.account_class = 'PERSONAL' and a.asset_contract = $2)
         order by u.uid limit 100
         on conflict (owner_uid, chain_id, asset_contract) do nothing`,
        [this.chainId, this.asset, this.now()],
      );
      const jobs = await db.query<Job>(
        `select p.* from starknet.account_provisioning p
         join identity.users u on u.uid = p.owner_uid and u.status = 'active'
         where p.chain_id = $1 and p.asset_contract = $2 and p.account_id is null and p.next_attempt_at <= $3
           and (exists (select 1 from identity.passkeys k
                  join identity.devices d on d.public_key = k.device_public_key and d.uid = k.uid and d.status = 'active'
                  where k.uid = p.owner_uid and k.status = 'active'
                  and (k.usable_at is null or k.usable_at <= $3) and (p.passkey_id is null or k.id = p.passkey_id))
                or exists (select 1 from starknet.accounts a where a.owner_uid = p.owner_uid
                  and a.account_class = 'PERSONAL' and a.asset_contract = p.asset_contract))
         order by p.next_attempt_at, p.owner_uid limit 5`,
        [this.chainId, this.asset, this.now()],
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

  private async process(db: PoolClient, job: Job): Promise<boolean> {
    const args = [job.owner_uid, this.chainId, this.asset];
    const existing = await this.store.listAccountsByOwner(job.owner_uid, 'PERSONAL', db);
    let account = existing.find((record) => hexEquals(record.assetContract, this.asset));
    if (!account) {
      const credentials = await db.query<Credential>(
        `select k.id, k.public_key from identity.passkeys k
         join identity.devices d on d.public_key = k.device_public_key and d.uid = k.uid and d.status = 'active'
         where k.uid = $1 and k.status = 'active' and (k.usable_at is null or k.usable_at <= $2)
           and ($3::uuid is null or k.id = $3)
         order by k.created_at, k.id`,
        [job.owner_uid, this.now(), job.passkey_id],
      );
      const passkey = credentials.rows.map((row) => readPasskey(row, this.rpIdHash)).find((key) => key !== null);
      if (!passkey) {
        await this.delay(db, job, WAITING_FOR_PASSKEY_MS);
        return false;
      }
      const { x, y, rpIdHash } = passkey;
      const calldata = [
        '0x0', '0x0', '0x0', this.config.gatewayAddress, this.config.ledgerAddress, '0x0',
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
        await db.query(
          `update starknet.account_provisioning set deployment_retry_at = $4, next_attempt_at = $5
           where owner_uid = $1 and chain_id = $2 and asset_contract = $3`,
          [...args, new Date(this.now().getTime() + DEPLOYMENT_RETRY_MS), new Date(this.now().getTime() + RPC_RETRY_MS)],
        );
        const { txHash } = await this.chain.submitRelayedCalls({
          actorAddress: address,
          calls: [{
            contractAddress: constants.UDC.ADDRESS,
            entrypoint: constants.UDC.ENTRYPOINT,
            calldata: [this.classHash, salt, '0x0', '0x' + calldata.length.toString(16), ...calldata],
          }],
          opId: salt,
          outsideNonce: null,
        });
        await db.query(
          `update starknet.account_provisioning set deployment_tx_hash = $4, next_attempt_at = $5
           where owner_uid = $1 and chain_id = $2 and asset_contract = $3`,
          [...args, normalizeHex(txHash), new Date(this.now().getTime() + 8_000)],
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
      }, true);
    }
    await db.query(
      `update starknet.account_provisioning set account_id = $4
       where owner_uid = $1 and chain_id = $2 and asset_contract = $3`,
      [...args, account.id],
    );
    return true;
  }

  private async delay(db: PoolClient, job: Job, ms: number) {
    await db.query(
      `update starknet.account_provisioning set next_attempt_at = greatest(next_attempt_at, $4)
       where owner_uid = $1 and chain_id = $2 and asset_contract = $3`,
      [job.owner_uid, this.chainId, this.asset, new Date(this.now().getTime() + ms)],
    );
  }
}
