import { createHash, randomUUID } from 'node:crypto';
import { hexEquals, normalizeHex, unpackU256 } from './assets';
import type { StarknetStore } from './store';
import type {
  KeyLifecycleAction,
  OnChainGatewayStatus,
  OnChainPersonalState,
  StarknetAccountClass,
  StarknetAccountRecord,
  StarknetChainClient,
  StarknetDeploymentConfig,
} from './types';

function fingerprintKey(parts: string[]): string {
  return '0x' + createHash('sha256').update(parts.join(':')).digest('hex').slice(0, 62);
}

export class StarknetAccountService {
  constructor(
    private readonly store: StarknetStore,
    private readonly chain: StarknetChainClient,
    private readonly config: StarknetDeploymentConfig,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async readGatewayStatus(smartAccountAddress: string): Promise<OnChainGatewayStatus> {
    const res = await this.chain.callContract(this.config.gatewayAddress, 'get_account_status', [
      normalizeHex(smartAccountAddress),
    ]);
    return {
      accountClass: Number(BigInt(res[0] ?? '0')),
      canShieldedFund: BigInt(res[1] ?? '0') === 1n,
      canReceive: BigInt(res[2] ?? '0') === 1n,
      frozen: BigInt(res[3] ?? '0') === 1n,
      registered: BigInt(res[4] ?? '0') === 1n,
      keyNonce: Number(BigInt(res[5] ?? '0')),
    };
  }

  async readPersonalState(smartAccountAddress: string): Promise<OnChainPersonalState> {
    const addr = normalizeHex(smartAccountAddress);
    const [pkRes, passRes, recRes, polRes] = await Promise.all([
      this.chain.callContract(addr, 'get_public_key', []),
      this.chain.callContract(addr, 'get_passkey', []),
      this.chain.callContract(addr, 'get_recovery_state', []),
      this.chain.callContract(addr, 'get_policy', []),
    ]);
    return {
      publicKey: normalizeHex(pkRes[0] ?? '0x0'),
      passkeyEnabled: BigInt(passRes[0] ?? '0') === 1n,
      passkeyX: '0x' + unpackU256(passRes, 1).toString(16),
      passkeyY: '0x' + unpackU256(passRes, 3).toString(16),
      guardian: normalizeHex(recRes[0] ?? '0x0'),
      recoveryDelay: Number(BigInt(recRes[1] ?? '0')),
      pendingPublicKey: normalizeHex(recRes[2] ?? '0x0'),
      recoveryEta: Number(BigInt(recRes[3] ?? '0')),
      recoveryExpiresAt: Number(BigInt(recRes[4] ?? '0')),
      boundGateway: normalizeHex(polRes[0] ?? '0x0'),
      boundLedger: normalizeHex(polRes[1] ?? '0x0'),
    };
  }

  async registerAccount(input: {
    ownerUid: string;
    accountClass: StarknetAccountClass;
    businessId?: string | null;
    smartAccountAddress: string;
    starkPublicKey: string;
    passkey?: { x: string; y: string; rpIdHash?: string | null };
    guardianAddress?: string | null;
    recoveryDelaySec?: number;
  }, sponsoredPasskey = false): Promise<StarknetAccountRecord> {
    if (!input.ownerUid || input.ownerUid.trim().length < 2) {
      throw new Error('Invalid owner');
    }
    if (input.accountClass === 'PERSONAL' && input.businessId) {
      throw new Error('Personal account cannot link business');
    }
    if (input.accountClass === 'BUSINESS' && !input.businessId) {
      throw new Error('Business account requires business ID');
    }

    const addr = normalizeHex(input.smartAccountAddress);
    const classRes = await this.chain.callContract(addr, 'account_class', []);
    const onchainClass = Number(BigInt(classRes[0] ?? '0'));
    const expectedClassNum = input.accountClass === 'PERSONAL' ? 1 : 2;
    if (onchainClass !== expectedClassNum) {
      throw new Error('Account class mismatch');
    }

    if (input.accountClass === 'PERSONAL') {
      const personal = await this.readPersonalState(addr);
      if (!hexEquals(personal.publicKey, input.starkPublicKey)) {
        throw new Error('Public key mismatch');
      }
      if (hexEquals(personal.publicKey, '0x0') !== sponsoredPasskey) {
        throw new Error('Account registration mode mismatch');
      }
      if (sponsoredPasskey) {
        const rp = await this.chain.callContract(addr, 'get_passkey_rp_id_hash', []);
        if (!input.passkey?.rpIdHash || !personal.passkeyEnabled ||
            !hexEquals(personal.passkeyX, input.passkey.x) || !hexEquals(personal.passkeyY, input.passkey.y) ||
            unpackU256(rp, 0) !== BigInt(input.passkey.rpIdHash) ||
            !hexEquals(personal.guardian, input.guardianAddress ?? '0x0') || personal.recoveryDelay !== (input.recoveryDelaySec ?? 0)) {
          throw new Error('Account signer mismatch');
        }
      }
      if (
        !hexEquals(personal.boundGateway, this.config.gatewayAddress) ||
        !hexEquals(personal.boundLedger, this.config.ledgerAddress)
      ) {
        throw new Error('Personal account policy not bound');
      }
    }

    const [gwStatus, publicBalance] = await Promise.all([
      this.readGatewayStatus(addr),
      this.readPublicSnapshot(this.config.asset.address, addr),
    ]);
    const { units, blockNumber } = publicBalance;
    if (gwStatus.accountClass !== 0 && gwStatus.accountClass !== expectedClassNum) {
      throw new Error('Gateway class mismatch');
    }

    let tongoPubX: string | null = null;
    let tongoPubY: string | null = null;
    let tongoNonce = 0;
    if (gwStatus.registered) {
      const keyRes = await this.chain.callContract(this.config.gatewayAddress, 'get_account_key', [addr]);
      const x = normalizeHex(keyRes[0] ?? '0x0');
      const y = normalizeHex(keyRes[1] ?? '0x0');
      if (x !== '0x0' && y !== '0x0') {
        tongoPubX = x;
        tongoPubY = y;
        const nonceRes = await this.chain.callContract(this.config.ledgerAddress, 'get_nonce', [x, y]);
        tongoNonce = Number(BigInt(nonceRes[0] ?? '0'));
      }
    }

    const ts = this.now();
    const record: StarknetAccountRecord = {
      id: randomUUID(),
      ownerUid: input.ownerUid,
      businessId: input.accountClass === 'BUSINESS' ? input.businessId! : null,
      accountClass: input.accountClass,
      smartAccountAddress: addr,
      starkPublicKey: normalizeHex(input.starkPublicKey),
      passkeyX: input.passkey ? normalizeHex(input.passkey.x) : null,
      passkeyY: input.passkey ? normalizeHex(input.passkey.y) : null,
      passkeyRpIdHash: input.passkey?.rpIdHash ? normalizeHex(input.passkey.rpIdHash) : null,
      passkeyEnabled: Boolean(input.passkey),
      guardianAddress: input.guardianAddress ? normalizeHex(input.guardianAddress) : null,
      recoveryDelaySec: input.recoveryDelaySec ?? 0,
      pendingRecoveryKey: null,
      recoveryEta: null,
      recoveryExpiresAt: null,
      tongoPubX,
      tongoPubY,
      tongoKeyNonce: gwStatus.keyNonce,
      retiredTongoKeys: [],
      gatewayAdmitted: gwStatus.accountClass === expectedClassNum,
      canShieldedFund: gwStatus.canShieldedFund,
      canReceive: gwStatus.canReceive,
      frozen: gwStatus.frozen,
      assetContract: normalizeHex(this.config.asset.address),
      gatewayContract: normalizeHex(this.config.gatewayAddress),
      ledgerContract: normalizeHex(this.config.ledgerAddress),
      publicBalanceUnits: units,
      tongoNonce,
      lastSyncedBlock: blockNumber,
      status: gwStatus.frozen ? 'FROZEN' : gwStatus.accountClass === expectedClassNum ? 'ACTIVE' : 'PROVISIONING',
      createdAt: ts,
      updatedAt: ts,
    };

    const created = await this.store.createAccount(record);
    if (created.passkeyEnabled && created.passkeyX && created.passkeyY) {
      await this.store.recordKeyLifecycle({
        id: randomUUID(),
        accountId: created.id,
        action: 'PASSKEY_REGISTERED',
        keyFingerprint: fingerprintKey([created.passkeyX, created.passkeyY]),
        txHash: null,
        blockNumber,
        confirmed: true,
        createdAt: ts,
      });
    }
    if (tongoPubX && tongoPubY) {
      await this.store.recordKeyLifecycle({
        id: randomUUID(),
        accountId: created.id,
        action: 'TONGO_KEY_REGISTERED',
        keyFingerprint: fingerprintKey([tongoPubX, tongoPubY]),
        txHash: null,
        blockNumber,
        confirmed: true,
        createdAt: ts,
      });
    }
    return created;
  }

  private async readPublicSnapshot(asset: string, address: string) {
    const blockNumber = await this.chain.getBlockNumber();
    const balance = this.chain.callContractAt
      ? await this.chain.callContractAt(asset, 'balance_of', [address], blockNumber)
      : await this.chain.callContract(asset, 'balance_of', [address]);
    return { units: unpackU256(balance, 0), blockNumber };
  }

  async syncAccountFromChain(accountId: string, txHash?: string): Promise<StarknetAccountRecord> {
    const existing = await this.store.getAccountById(accountId);
    if (!existing) throw new Error('Account not found');

    const [gwStatus, publicBalance] = await Promise.all([
      this.readGatewayStatus(existing.smartAccountAddress),
      this.readPublicSnapshot(existing.assetContract, existing.smartAccountAddress),
    ]);
    const { units, blockNumber } = publicBalance;

    const ts = this.now();
    const updated: StarknetAccountRecord = {
      ...existing,
      gatewayAdmitted:
        gwStatus.accountClass === (existing.accountClass === 'PERSONAL' ? 1 : 2),
      canShieldedFund: gwStatus.canShieldedFund,
      canReceive: gwStatus.canReceive,
      frozen: gwStatus.frozen,
      tongoKeyNonce: gwStatus.keyNonce,
      publicBalanceUnits: existing.lastSyncedBlock > blockNumber ? existing.publicBalanceUnits : units,
      lastSyncedBlock: Math.max(existing.lastSyncedBlock, blockNumber),
      updatedAt: ts,
    };

    const eventsToLog: Array<{ action: KeyLifecycleAction; fp: string }> = [];

    if (gwStatus.registered) {
      const keyRes = await this.chain.callContract(this.config.gatewayAddress, 'get_account_key', [
        existing.smartAccountAddress,
      ]);
      const x = normalizeHex(keyRes[0] ?? '0x0');
      const y = normalizeHex(keyRes[1] ?? '0x0');
      if (x !== '0x0' && y !== '0x0') {
        if (!existing.tongoPubX || !existing.tongoPubY) {
          eventsToLog.push({ action: 'TONGO_KEY_REGISTERED', fp: fingerprintKey([x, y]) });
        } else if (!hexEquals(existing.tongoPubX, x) || !hexEquals(existing.tongoPubY, y)) {
          updated.retiredTongoKeys = [
            ...existing.retiredTongoKeys,
            { x: existing.tongoPubX, y: existing.tongoPubY, retiredAt: ts.toISOString() },
          ];
          eventsToLog.push({ action: 'TONGO_KEY_ROTATED', fp: fingerprintKey([x, y]) });
        }
        updated.tongoPubX = x;
        updated.tongoPubY = y;
        const nonceRes = await this.chain.callContract(this.config.ledgerAddress, 'get_nonce', [x, y]);
        updated.tongoNonce = Number(BigInt(nonceRes[0] ?? '0'));
      }
    }

    if (existing.accountClass === 'PERSONAL') {
      const personal = await this.readPersonalState(existing.smartAccountAddress);
      if (!hexEquals(personal.publicKey, existing.starkPublicKey)) {
        const wasRecovery =
          existing.pendingRecoveryKey !== null &&
          hexEquals(personal.publicKey, existing.pendingRecoveryKey) &&
          personal.recoveryEta === 0;
        eventsToLog.push({
          action: wasRecovery ? 'RECOVERY_FINALIZED' : 'STARK_KEY_ROTATED',
          fp: fingerprintKey([personal.publicKey]),
        });
        updated.starkPublicKey = personal.publicKey;
      }

      const passkeyChanged =
        personal.passkeyEnabled !== existing.passkeyEnabled ||
        (personal.passkeyEnabled &&
          (!existing.passkeyX ||
            !existing.passkeyY ||
            !hexEquals(personal.passkeyX, existing.passkeyX) ||
            !hexEquals(personal.passkeyY, existing.passkeyY)));
      if (passkeyChanged) {
        const action: KeyLifecycleAction = !personal.passkeyEnabled
          ? 'PASSKEY_REVOKED'
          : existing.passkeyEnabled
            ? 'PASSKEY_ROTATED'
            : 'PASSKEY_REGISTERED';
        eventsToLog.push({
          action,
          fp: fingerprintKey([personal.passkeyX, personal.passkeyY]),
        });
      }
      updated.passkeyEnabled = personal.passkeyEnabled;
      updated.passkeyX = personal.passkeyEnabled ? personal.passkeyX : null;
      updated.passkeyY = personal.passkeyEnabled ? personal.passkeyY : null;

      const prevGuardian = existing.guardianAddress ?? '0x0';
      if (!hexEquals(personal.guardian, prevGuardian)) {
        eventsToLog.push({
          action: personal.guardian === '0x0' ? 'GUARDIAN_REVOKED' : 'GUARDIAN_SET',
          fp: fingerprintKey([personal.guardian]),
        });
      }
      updated.guardianAddress = personal.guardian === '0x0' ? null : personal.guardian;
      updated.recoveryDelaySec = personal.recoveryDelay;

      if (personal.recoveryEta > 0) {
        const etaDate = new Date(personal.recoveryEta * 1000);
        const expDate = new Date(personal.recoveryExpiresAt * 1000);
        if (!existing.recoveryEta) {
          eventsToLog.push({
            action: 'RECOVERY_INITIATED',
            fp: fingerprintKey([personal.pendingPublicKey]),
          });
        }
        updated.pendingRecoveryKey = personal.pendingPublicKey;
        updated.recoveryEta = etaDate;
        updated.recoveryExpiresAt = expDate;
      } else {
        if (
          existing.recoveryEta &&
          !eventsToLog.some((e) => e.action === 'RECOVERY_FINALIZED')
        ) {
          const expired =
            existing.recoveryExpiresAt !== null && ts.getTime() > existing.recoveryExpiresAt.getTime();
          eventsToLog.push({
            action: expired ? 'RECOVERY_EXPIRED' : 'RECOVERY_CANCELLED',
            fp: fingerprintKey([existing.pendingRecoveryKey ?? '0x0']),
          });
        }
        updated.pendingRecoveryKey = null;
        updated.recoveryEta = null;
        updated.recoveryExpiresAt = null;
      }
    }

    updated.status = updated.frozen
      ? 'FROZEN'
      : updated.recoveryEta
        ? 'RECOVERY_PENDING'
        : updated.gatewayAdmitted
          ? 'ACTIVE'
          : 'PROVISIONING';

    const saved = await this.store.updateAccount(updated);
    for (const ev of eventsToLog) {
      await this.store.recordKeyLifecycle({
        id: randomUUID(),
        accountId: saved.id,
        action: ev.action,
        keyFingerprint: ev.fp,
        txHash: txHash ? normalizeHex(txHash) : null,
        blockNumber,
        confirmed: true,
        createdAt: ts,
      });
    }
    return saved;
  }
}
