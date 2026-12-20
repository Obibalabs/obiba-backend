import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { hexEquals, normalizeHex, splitU256, validateAssetAmount } from './assets';
import type { StarknetStore } from './store';
import type {
  DepositRecord,
  OperationRecord,
  ShieldingMode,
  StarknetCallPayload,
  StarknetDeploymentConfig,
  StarknetOperationType,
} from './types';

const FELT_MASK = (1n << 250n) - 1n;

export function deriveOnchainOpId(accountAddress: string, idempotencyKey: string): string {
  const digest = createHash('sha256')
    .update(`${normalizeHex(accountAddress)}:${idempotencyKey}`)
    .digest('hex');
  const felt = BigInt('0x' + digest) & FELT_MASK;
  return '0x' + (felt === 0n ? 1n : felt).toString(16);
}

export class StarknetPaymentOrchestrator {
  constructor(
    private readonly store: StarknetStore,
    private readonly config: StarknetDeploymentConfig,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async ingestDepositEvent(input: {
    assetContract: string;
    recipientAccountAddress: string;
    senderAddress: string;
    amountUnits: bigint;
    sourceTxHash: string;
    sourceEventIndex: number;
    sourceBlockNumber: number;
    shieldingMode: ShieldingMode;
  }): Promise<{ deposit: DepositRecord; duplicate: boolean }> {
    const account = await this.store.getAccountByAddress(input.recipientAccountAddress);
    if (!account) {
      throw new Error('Unknown recipient account');
    }
    const ts = this.now();
    const assetMatch = hexEquals(input.assetContract, this.config.asset.address);
    if (!assetMatch) {
      const rejected: DepositRecord = {
        id: randomUUID(),
        accountId: account.id,
        ownerUid: account.ownerUid,
        accountClass: account.accountClass,
        assetContract: normalizeHex(input.assetContract),
        assetSymbol: 'UNKNOWN',
        assetDecimals: 6,
        amountUnits: input.amountUnits > 0n ? input.amountUnits : 1n,
        tongoUnits: null,
        sourceTxHash: normalizeHex(input.sourceTxHash),
        sourceEventIndex: input.sourceEventIndex,
        sourceBlockNumber: input.sourceBlockNumber,
        senderAddress: normalizeHex(input.senderAddress),
        shieldingMode: input.shieldingMode,
        status: 'REJECTED_ASSET',
        shieldingOpId: null,
        shieldingTxHash: null,
        errorCode: 'UNSUPPORTED_ASSET',
        createdAt: ts,
        updatedAt: ts,
        confirmedAt: null,
      };
      const res = await this.store.insertDepositIfNew(rejected);
      return { deposit: res.record, duplicate: !res.inserted };
    }

    const requireAligned = input.shieldingMode !== 'PUBLIC_ONLY';
    const { tongoUnits } = validateAssetAmount(this.config.asset, input.amountUnits, requireAligned);

    const record: DepositRecord = {
      id: randomUUID(),
      accountId: account.id,
      ownerUid: account.ownerUid,
      accountClass: account.accountClass,
      assetContract: normalizeHex(this.config.asset.address),
      assetSymbol: this.config.asset.symbol,
      assetDecimals: this.config.asset.decimals,
      amountUnits: input.amountUnits,
      tongoUnits,
      sourceTxHash: normalizeHex(input.sourceTxHash),
      sourceEventIndex: input.sourceEventIndex,
      sourceBlockNumber: input.sourceBlockNumber,
      senderAddress: normalizeHex(input.senderAddress),
      shieldingMode: input.shieldingMode,
      status: input.shieldingMode === 'PUBLIC_ONLY' ? 'PUBLIC_CREDITED' : 'VERIFIED',
      shieldingOpId: null,
      shieldingTxHash: null,
      errorCode: null,
      createdAt: ts,
      updatedAt: ts,
      confirmedAt: input.shieldingMode === 'PUBLIC_ONLY' ? ts : null,
    };
    const res = await this.store.insertDepositIfNew(record);
    return { deposit: res.record, duplicate: !res.inserted };
  }

  async queueDirectShielding(input: {
    depositId: string;
    idempotencyKey: string;
    outsideNonce?: string | null;
    signedOutsideCalls?: StarknetCallPayload[];
  }): Promise<{ operation: OperationRecord; created: boolean }> {
    const dep = await this.store.getDepositById(input.depositId);
    if (!dep) throw new Error('Deposit not found');
    if (dep.status === 'REJECTED_ASSET') throw new Error('Deposit rejected');
    if (dep.status === 'SHIELDED') throw new Error('Deposit already shielded');
    if (!dep.tongoUnits || dep.tongoUnits <= 0n) throw new Error('Unaligned shield amount');

    const account = await this.store.getAccountById(dep.accountId);
    if (!account) throw new Error('Account not found');
    if (account.frozen || !account.gatewayAdmitted || !account.canReceive) {
      throw new Error('Account cannot shield');
    }
    if (!account.tongoPubX || !account.tongoPubY) {
      throw new Error('Confidential key not registered');
    }

    const opId = deriveOnchainOpId(account.smartAccountAddress, input.idempotencyKey);
    const [amtLow, amtHigh] = splitU256(dep.amountUnits);
    const calls: StarknetCallPayload[] = input.signedOutsideCalls ?? [
      {
        contractAddress: normalizeHex(this.config.asset.address),
        entrypoint: 'approve',
        calldata: [normalizeHex(this.config.gatewayAddress), amtLow, amtHigh],
      },
      {
        contractAddress: normalizeHex(this.config.gatewayAddress),
        entrypoint: 'deposit_public_to_confidential_idempotent',
        calldata: [opId, account.tongoPubX, account.tongoPubY, '0x' + dep.tongoUnits.toString(16)],
      },
    ];

    const queued = await this.enqueueOperation({
      accountId: account.id,
      idempotencyKey: input.idempotencyKey,
      operationType: 'DEPOSIT_SHIELD',
      publicAmountUnits: dep.amountUnits,
      destinationAddress: account.smartAccountAddress,
      callPayload: calls,
      outsideNonce: input.outsideNonce ?? null,
    });

    if (dep.shieldingOpId !== queued.operation.id) {
      await this.store.updateDeposit({
        ...dep,
        status: 'SHIELDING_QUEUED',
        shieldingOpId: queued.operation.id,
        updatedAt: this.now(),
      });
    }
    return queued;
  }

  async enqueueConfidentialTransfer(input: {
    accountId: string;
    idempotencyKey: string;
    gatewayPayload: string[];
    outsideNonce?: string | null;
    signedOutsideCalls?: StarknetCallPayload[];
  }): Promise<{ operation: OperationRecord; created: boolean }> {
    const account = await this.store.getAccountById(input.accountId);
    if (!account) throw new Error('Account not found');
    if (account.frozen || !account.gatewayAdmitted) throw new Error('Account not active');
    if (input.gatewayPayload.length < 4) throw new Error('Invalid transfer payload');

    const opId = deriveOnchainOpId(account.smartAccountAddress, input.idempotencyKey);
    const calls: StarknetCallPayload[] = input.signedOutsideCalls ?? [
      {
        contractAddress: normalizeHex(this.config.gatewayAddress),
        entrypoint: 'execute_confidential_op_idempotent',
        calldata: [opId, '0x1', '0x' + input.gatewayPayload.length.toString(16), ...input.gatewayPayload],
      },
    ];
    return this.enqueueOperation({
      accountId: account.id,
      idempotencyKey: input.idempotencyKey,
      operationType: 'CONFIDENTIAL_TRANSFER',
      publicAmountUnits: null,
      destinationAddress: null,
      callPayload: calls,
      outsideNonce: input.outsideNonce ?? null,
    });
  }

  async enqueueConfidentialRollover(input: {
    accountId: string;
    idempotencyKey: string;
    gatewayPayload: string[];
    outsideNonce?: string | null;
    signedOutsideCalls?: StarknetCallPayload[];
  }): Promise<{ operation: OperationRecord; created: boolean }> {
    const account = await this.store.getAccountById(input.accountId);
    if (!account) throw new Error('Account not found');
    if (account.frozen || !account.gatewayAdmitted) throw new Error('Account not active');
    const opId = deriveOnchainOpId(account.smartAccountAddress, input.idempotencyKey);
    const calls: StarknetCallPayload[] = input.signedOutsideCalls ?? [
      {
        contractAddress: normalizeHex(this.config.gatewayAddress),
        entrypoint: 'execute_confidential_op_idempotent',
        calldata: [opId, '0x2', '0x' + input.gatewayPayload.length.toString(16), ...input.gatewayPayload],
      },
    ];
    return this.enqueueOperation({
      accountId: account.id,
      idempotencyKey: input.idempotencyKey,
      operationType: 'CONFIDENTIAL_ROLLOVER',
      publicAmountUnits: null,
      destinationAddress: null,
      callPayload: calls,
      outsideNonce: input.outsideNonce ?? null,
    });
  }

  async enqueueConfidentialWithdrawal(input: {
    accountId: string;
    idempotencyKey: string;
    destinationAddress: string;
    amountUnits: bigint;
    fullExit: boolean;
    gatewayPayload: string[];
    outsideNonce?: string | null;
    signedOutsideCalls?: StarknetCallPayload[];
  }): Promise<{ operation: OperationRecord; created: boolean }> {
    const account = await this.store.getAccountById(input.accountId);
    if (!account) throw new Error('Account not found');
    if (account.frozen || !account.gatewayAdmitted) throw new Error('Account not active');
    validateAssetAmount(this.config.asset, input.amountUnits, true);
    const dest = normalizeHex(input.destinationAddress);
    if (
      hexEquals(dest, this.config.asset.address) ||
      hexEquals(dest, this.config.gatewayAddress) ||
      hexEquals(dest, this.config.ledgerAddress) ||
      hexEquals(dest, this.config.vaultAddress)
    ) {
      throw new Error('Invalid withdrawal destination');
    }
    const opId = deriveOnchainOpId(account.smartAccountAddress, input.idempotencyKey);
    const opKind = input.fullExit ? '0x4' : '0x3';
    const calls: StarknetCallPayload[] = input.signedOutsideCalls ?? [
      {
        contractAddress: normalizeHex(this.config.gatewayAddress),
        entrypoint: 'execute_confidential_op_idempotent',
        calldata: [opId, opKind, '0x' + input.gatewayPayload.length.toString(16), ...input.gatewayPayload],
      },
    ];
    return this.enqueueOperation({
      accountId: account.id,
      idempotencyKey: input.idempotencyKey,
      operationType: input.fullExit ? 'CONFIDENTIAL_RAGEQUIT' : 'CONFIDENTIAL_WITHDRAW',
      publicAmountUnits: input.amountUnits,
      destinationAddress: dest,
      callPayload: calls,
      outsideNonce: input.outsideNonce ?? null,
    });
  }

  async enqueuePublicTransfer(input: {
    accountId: string;
    idempotencyKey: string;
    destinationAddress: string;
    amountUnits: bigint;
    outsideNonce?: string | null;
    signedOutsideCalls?: StarknetCallPayload[];
  }): Promise<{ operation: OperationRecord; created: boolean }> {
    const account = await this.store.getAccountById(input.accountId);
    if (!account) throw new Error('Account not found');
    if (account.frozen || !account.gatewayAdmitted) throw new Error('Account not active');
    validateAssetAmount(this.config.asset, input.amountUnits, false);
    const dest = normalizeHex(input.destinationAddress);
    if (hexEquals(dest, account.smartAccountAddress) || hexEquals(dest, this.config.asset.address)) {
      throw new Error('Invalid transfer destination');
    }
    const opId = deriveOnchainOpId(account.smartAccountAddress, input.idempotencyKey);
    const [amtLow, amtHigh] = splitU256(input.amountUnits);
    const calls: StarknetCallPayload[] = input.signedOutsideCalls ?? [
      {
        contractAddress: normalizeHex(this.config.asset.address),
        entrypoint: 'approve',
        calldata: [normalizeHex(this.config.gatewayAddress), amtLow, amtHigh],
      },
      {
        contractAddress: normalizeHex(this.config.gatewayAddress),
        entrypoint: 'public_transfer_external_idempotent',
        calldata: [opId, dest, amtLow, amtHigh],
      },
    ];
    return this.enqueueOperation({
      accountId: account.id,
      idempotencyKey: input.idempotencyKey,
      operationType: 'PUBLIC_TRANSFER',
      publicAmountUnits: input.amountUnits,
      destinationAddress: dest,
      callPayload: calls,
      outsideNonce: input.outsideNonce ?? null,
    });
  }

  async enqueueOperation(input: {
    accountId: string;
    idempotencyKey: string;
    operationType: StarknetOperationType;
    publicAmountUnits: bigint | null;
    destinationAddress: string | null;
    callPayload: StarknetCallPayload[];
    outsideNonce: string | null;
  }, db?: PoolClient): Promise<{ operation: OperationRecord; created: boolean }> {
    if (!input.idempotencyKey || input.idempotencyKey.trim().length < 4) {
      throw new Error('Invalid idempotency key');
    }
    if (input.callPayload.length === 0) {
      throw new Error('Empty call payload');
    }
    const account = await this.store.getAccountById(input.accountId, db);
    if (!account) throw new Error('Account not found');

    for (const c of input.callPayload) {
      if (hexEquals(c.contractAddress, this.config.ledgerAddress)) {
        throw new Error('Direct ledger call blocked');
      }
    }

    const ts = this.now();
    const op: OperationRecord = {
      id: randomUUID(),
      accountId: account.id,
      ownerUid: account.ownerUid,
      accountClass: account.accountClass,
      idempotencyKey: input.idempotencyKey.trim(),
      onchainOpId: deriveOnchainOpId(account.smartAccountAddress, input.idempotencyKey.trim()),
      operationType: input.operationType,
      assetContract: account.assetContract,
      publicAmountUnits: input.publicAmountUnits,
      destinationAddress: input.destinationAddress ? normalizeHex(input.destinationAddress) : null,
      callPayload: input.callPayload,
      outsideNonce: input.outsideNonce ? normalizeHex(input.outsideNonce) : null,
      status: 'QUEUED',
      txHash: null,
      blockNumber: null,
      finalityStatus: null,
      executionStatus: null,
      onchainOpSettled: false,
      attemptCount: 0,
      maxAttempts: 5,
      claimedBy: null,
      claimedAt: null,
      nextRetryAt: null,
      errorCode: null,
      createdAt: ts,
      updatedAt: ts,
      confirmedAt: null,
    };
    const res = await this.store.insertOperationIdempotent(op, db);
    return { operation: res.record, created: res.created };
  }
}
