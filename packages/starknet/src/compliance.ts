import { randomUUID } from 'node:crypto';
import { hexEquals, normalizeHex } from './assets';
import { verifyReceiptConfirmed } from './rpc';
import { EVENT_KEYS } from './selectors';
import type { StarknetStore } from './store';
import type {
  DisclosureAccessLogRecord,
  DisclosurePurpose,
  DisclosureRecord,
  StarknetChainClient,
  StarknetDeploymentConfig,
} from './types';

const MAX_SUPPORT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_GENERAL_TTL_MS = 90 * 24 * 60 * 60 * 1000;

export class StarknetComplianceService {
  constructor(
    private readonly store: StarknetStore,
    private readonly chain: StarknetChainClient,
    private readonly config: StarknetDeploymentConfig,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async confirmDisclosureGrant(input: {
    accountId: string;
    grantId: string;
    reviewerAddress: string;
    purposeTag: DisclosurePurpose;
    scopeHash: string;
    incomingOnly: boolean;
    expiresAt: Date;
    txHash: string;
  }): Promise<DisclosureRecord> {
    const account = await this.store.getAccountById(input.accountId);
    if (!account) throw new Error('Account not found');
    const ts = this.now();
    const ttlMs = input.expiresAt.getTime() - ts.getTime();
    const maxTtl = input.purposeTag === 'SUPPORT' ? MAX_SUPPORT_TTL_MS : MAX_GENERAL_TTL_MS;
    if (ttlMs <= 0 || ttlMs > maxTtl) {
      throw new Error('Disclosure TTL outside allowed limit');
    }
    if (hexEquals(input.reviewerAddress, account.smartAccountAddress)) {
      throw new Error('Reviewer cannot equal owner');
    }

    const receipt = await this.chain.getTransactionReceipt(input.txHash);
    if (!receipt) throw new Error('Disclosure transaction not confirmed');
    const verdict = verifyReceiptConfirmed(receipt, {
      contractAddress: this.config.complianceRegistryAddress,
      eventKey: EVENT_KEYS.DisclosureGranted,
    });
    if (!verdict.confirmed) {
      throw new Error('Disclosure grant not verified on-chain');
    }

    const validOnChain = await this.isDisclosureValidOnChain({
      ownerAddress: account.smartAccountAddress,
      grantId: input.grantId,
      reviewerAddress: input.reviewerAddress,
      scopeHash: input.scopeHash,
    });
    if (!validOnChain) {
      throw new Error('Disclosure grant inactive on-chain');
    }

    return this.store.upsertDisclosure({
      id: randomUUID(),
      accountId: account.id,
      ownerAddress: account.smartAccountAddress,
      grantId: normalizeHex(input.grantId),
      reviewerAddress: normalizeHex(input.reviewerAddress),
      purposeTag: input.purposeTag,
      scopeHash: normalizeHex(input.scopeHash),
      incomingOnly: input.incomingOnly,
      expiresAt: input.expiresAt,
      revokedAt: null,
      grantTxHash: normalizeHex(input.txHash),
      revokeTxHash: null,
      onchainConfirmed: true,
      createdAt: ts,
    });
  }

  async confirmDisclosureRevocation(input: {
    ownerAddress: string;
    grantId: string;
    txHash: string;
  }): Promise<DisclosureRecord> {
    const existing = await this.store.getDisclosure(input.ownerAddress, input.grantId);
    if (!existing) throw new Error('Disclosure grant not found');
    const receipt = await this.chain.getTransactionReceipt(input.txHash);
    if (!receipt) throw new Error('Revocation transaction not confirmed');
    const verdict = verifyReceiptConfirmed(receipt, {
      contractAddress: this.config.complianceRegistryAddress,
      eventKey: EVENT_KEYS.DisclosureRevoked,
    });
    if (!verdict.confirmed) {
      throw new Error('Disclosure revocation not verified on-chain');
    }
    return this.store.upsertDisclosure({
      ...existing,
      revokedAt: this.now(),
      revokeTxHash: normalizeHex(input.txHash),
      onchainConfirmed: true,
    });
  }

  async isDisclosureValidOnChain(input: {
    ownerAddress: string;
    grantId: string;
    reviewerAddress: string;
    scopeHash: string;
  }): Promise<boolean> {
    const res = await this.chain.callContract(
      this.config.complianceRegistryAddress,
      'is_disclosure_valid',
      [
        normalizeHex(input.grantId),
        normalizeHex(input.ownerAddress),
        normalizeHex(input.reviewerAddress),
        normalizeHex(input.scopeHash),
      ],
    );
    return BigInt(res[0] ?? '0') === 1n;
  }

  async authorizeAndLogScopedAccess(input: {
    ownerAddress: string;
    grantId: string;
    operatorAddress: string;
    operatorRole: 'SUPPORT' | 'COMPLIANCE';
    scopeHash: string;
    caseIdHash: string;
    onchainEntryId: number | null;
    txHash: string | null;
  }): Promise<DisclosureAccessLogRecord> {
    const record = await this.store.getDisclosure(input.ownerAddress, input.grantId);
    if (!record || !record.onchainConfirmed) {
      throw new Error('Disclosure grant missing');
    }
    const ts = this.now();
    if (record.revokedAt !== null || ts.getTime() > record.expiresAt.getTime()) {
      throw new Error('Disclosure grant revoked or expired');
    }
    if (
      !hexEquals(record.reviewerAddress, input.operatorAddress) ||
      !hexEquals(record.scopeHash, input.scopeHash)
    ) {
      throw new Error('Disclosure scope mismatch');
    }
    if (input.operatorRole === 'SUPPORT' && record.purposeTag !== 'SUPPORT') {
      throw new Error('Support role restricted to support grants');
    }

    const validOnChain = await this.isDisclosureValidOnChain({
      ownerAddress: record.ownerAddress,
      grantId: record.grantId,
      reviewerAddress: input.operatorAddress,
      scopeHash: input.scopeHash,
    });
    if (!validOnChain) {
      throw new Error('Disclosure grant rejected on-chain');
    }

    if (input.txHash) {
      const receipt = await this.chain.getTransactionReceipt(input.txHash);
      if (!receipt) throw new Error('Access log transaction not confirmed');
      const verdict = verifyReceiptConfirmed(receipt, {
        contractAddress: this.config.complianceRegistryAddress,
        eventKey: EVENT_KEYS.ScopedAccessRecorded,
      });
      if (!verdict.confirmed) {
        throw new Error('Scoped access not confirmed on-chain');
      }
    }

    const entry: DisclosureAccessLogRecord = {
      id: randomUUID(),
      disclosureId: record.id,
      operatorAddress: normalizeHex(input.operatorAddress),
      operatorRole: input.operatorRole,
      caseIdHash: normalizeHex(input.caseIdHash),
      scopeHash: normalizeHex(input.scopeHash),
      onchainEntryId: input.onchainEntryId,
      txHash: input.txHash ? normalizeHex(input.txHash) : null,
      createdAt: ts,
    };
    await this.store.recordDisclosureAccess(entry);
    return entry;
  }
}
