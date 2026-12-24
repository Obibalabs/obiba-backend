import { hexEquals, normalizeHex } from './assets';
import { RelayerOutOfGas } from './signer';
import type { StarknetStore } from './store';
import type {
  OperationRecord,
  StarknetChainClient,
  StarknetDeploymentConfig,
  StarknetOperationType,
} from './types';

const PAUSE_DEPOSITS = 1;
const PAUSE_TRANSFERS = 2;
const PAUSE_WITHDRAWALS = 4;
const PAUSE_PUBLIC_TRANSFERS = 8;
const PAUSE_KEY_OPS = 16;
const PAUSE_SHIELDED = 32;

function pauseBitForOperation(opType: StarknetOperationType): number {
  switch (opType) {
    case 'DEPOSIT_SHIELD':
      return PAUSE_DEPOSITS;
    case 'CONFIDENTIAL_TRANSFER':
    case 'CONFIDENTIAL_ROLLOVER':
      return PAUSE_TRANSFERS;
    case 'CONFIDENTIAL_WITHDRAW':
    case 'CONFIDENTIAL_RAGEQUIT':
      return PAUSE_WITHDRAWALS;
    case 'PUBLIC_TRANSFER':
      return PAUSE_PUBLIC_TRANSFERS;
    case 'KEY_REGISTER':
    case 'KEY_ROTATE':
      return PAUSE_KEY_OPS;
    case 'SHIELDED_POOL_FUND':
      return PAUSE_DEPOSITS | PAUSE_SHIELDED;
    case 'SHIELDED_POOL_CLAIM':
      return PAUSE_SHIELDED;
    case 'SHIELDED_POOL_REFUND':
    case 'SHIELDED_POOL_RECLAIM':
    case 'BUSINESS_PROPOSAL_EXECUTE':
      return 0;
  }
}

export class StarknetRelayerService {
  constructor(
    private readonly store: StarknetStore,
    private readonly chain: StarknetChainClient,
    private readonly config: StarknetDeploymentConfig,
    private readonly workerId: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async processBatch(limit = 10, leaseMs = 60_000): Promise<{
    claimed: number;
    submitted: number;
    alreadySettled: number;
    deferred: number;
    recoveryRequired: number;
  }> {
    const ts = this.now();
    const due = await this.store.claimDueOperations(this.workerId, ts, limit, leaseMs);
    let submitted = 0;
    let alreadySettled = 0;
    let deferred = 0;
    let recoveryRequired = 0;

    for (const op of due) {
      const outcome = await this.processOne(op);
      if (outcome === 'SUBMITTED') submitted += 1;
      else if (outcome === 'ALREADY_SETTLED') alreadySettled += 1;
      else if (outcome === 'DEFERRED') deferred += 1;
      else recoveryRequired += 1;
    }

    return {
      claimed: due.length,
      submitted,
      alreadySettled,
      deferred,
      recoveryRequired,
    };
  }

  private async processOne(
    op: OperationRecord,
  ): Promise<'SUBMITTED' | 'ALREADY_SETTLED' | 'DEFERRED' | 'RECOVERY_REQUIRED'> {
    const ts = this.now();
    const account = await this.store.getAccountById(op.accountId);
    if (!account) {
      await this.store.updateOperation({
        ...op,
        status: 'RECOVERY_REQUIRED',
        errorCode: 'ACCOUNT_MISSING',
        claimedBy: null,
        claimedAt: null,
        updatedAt: ts,
      });
      return 'RECOVERY_REQUIRED';
    }

    for (const c of op.callPayload) {
      if (hexEquals(c.contractAddress, this.config.ledgerAddress)) {
        await this.store.updateOperation({
          ...op,
          status: 'RECOVERY_REQUIRED',
          errorCode: 'DIRECT_LEDGER_BLOCKED',
          claimedBy: null,
          claimedAt: null,
          updatedAt: ts,
        });
        return 'RECOVERY_REQUIRED';
      }
    }

    const settledRes = await this.chain.callContract(this.config.gatewayAddress, 'is_op_settled', [
      account.smartAccountAddress,
      op.onchainOpId,
    ]);
    if (BigInt(settledRes[0] ?? '0') === 1n) {
      await this.store.updateOperation({
        ...op,
        status: 'CONFIRMED',
        onchainOpSettled: true,
        executionStatus: 'SUCCEEDED',
        finalityStatus: 'ACCEPTED_ON_L2',
        claimedBy: null,
        claimedAt: null,
        confirmedAt: ts,
        updatedAt: ts,
      });
      const deps = await this.store.listDepositsByAccount(op.accountId);
      for (const d of deps) {
        if (d.shieldingOpId === op.id && d.status !== 'SHIELDED') {
          await this.store.updateDeposit({
            ...d,
            status: 'SHIELDED',
            shieldingTxHash: op.txHash,
            errorCode: null,
            confirmedAt: ts,
            updatedAt: ts,
          });
        }
      }
      return 'ALREADY_SETTLED';
    }

    if (op.outsideNonce && account.accountClass === 'PERSONAL') {
      const nonceRes = await this.chain.callContract(
        account.smartAccountAddress,
        'is_outside_nonce_used',
        [op.outsideNonce],
      );
      if (BigInt(nonceRes[0] ?? '0') === 1n) {
        await this.store.updateOperation({
          ...op,
          status: 'RECOVERY_REQUIRED',
          errorCode: 'OUTSIDE_NONCE_CONSUMED',
          claimedBy: null,
          claimedAt: null,
          updatedAt: ts,
        });
        return 'RECOVERY_REQUIRED';
      }
    }

    const pauseFlag = pauseBitForOperation(op.operationType);
    if (pauseFlag !== 0) {
      const pauseRes = await this.chain.callContract(
        this.config.gatewayAddress,
        'get_pause_mask',
        [],
      );
      const mask = Number(BigInt(pauseRes[0] ?? '0'));
      if ((mask & pauseFlag) !== 0) {
        await this.store.updateOperation({
          ...op,
          status: 'FAILED_RETRYABLE',
          errorCode: 'GATEWAY_PAUSED',
          nextRetryAt: new Date(ts.getTime() + 30_000),
          claimedBy: null,
          claimedAt: null,
          updatedAt: ts,
        });
        return 'DEFERRED';
      }
    }

    const statusRes = await this.chain.callContract(
      this.config.gatewayAddress,
      'get_account_status',
      [account.smartAccountAddress],
    );
    const frozen = BigInt(statusRes[3] ?? '0') === 1n;
    if (frozen && op.operationType !== 'SHIELDED_POOL_REFUND' && op.operationType !== 'SHIELDED_POOL_RECLAIM') {
      await this.store.updateOperation({
        ...op,
        status: 'RECOVERY_REQUIRED',
        errorCode: 'ACCOUNT_FROZEN',
        claimedBy: null,
        claimedAt: null,
        updatedAt: ts,
      });
      return 'RECOVERY_REQUIRED';
    }

    try {
      const submitted = await this.chain.submitRelayedCalls({
        actorAddress: account.smartAccountAddress,
        calls: op.callPayload,
        opId: op.onchainOpId,
        outsideNonce: op.outsideNonce,
      });
      await this.store.updateOperation({
        ...op,
        status: 'SUBMITTED',
        txHash: normalizeHex(submitted.txHash),
        attemptCount: op.attemptCount + 1,
        claimedBy: null,
        claimedAt: null,
        nextRetryAt: null,
        errorCode: null,
        updatedAt: ts,
      });
      return 'SUBMITTED';
    } catch (error) {
      if (error instanceof RelayerOutOfGas) {
        await this.store.updateOperation({
          ...op,
          status: 'FAILED_RETRYABLE',
          errorCode: 'RELAYER_OUT_OF_GAS',
          nextRetryAt: new Date(ts.getTime() + 30_000),
          claimedBy: null,
          claimedAt: null,
          updatedAt: ts,
        });
        return 'DEFERRED';
      }
      const attempts = op.attemptCount + 1;
      const exhausted = attempts >= op.maxAttempts;
      const backoffMs = Math.min(300_000, 5_000 * 2 ** (attempts - 1));
      await this.store.updateOperation({
        ...op,
        status: exhausted ? 'RECOVERY_REQUIRED' : 'FAILED_RETRYABLE',
        attemptCount: attempts,
        errorCode: exhausted ? 'SUBMIT_EXHAUSTED' : 'SUBMIT_TRANSIENT',
        nextRetryAt: exhausted ? null : new Date(ts.getTime() + backoffMs),
        claimedBy: null,
        claimedAt: null,
        updatedAt: ts,
      });
      return exhausted ? 'RECOVERY_REQUIRED' : 'DEFERRED';
    }
  }
}
