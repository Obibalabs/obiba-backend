import { randomUUID } from 'node:crypto';
import { hexEquals, normalizeHex, unpackU256 } from './assets';
import type { StarknetAccountService } from './accounts';
import { expectedEventForOperation, verifyReceiptConfirmed } from './rpc';
import { EVENT_KEYS } from './selectors';
import type { StarknetStore } from './store';
import type {
  StarknetChainClient,
  StarknetDeploymentConfig,
  TreasuryReconciliationRecord,
} from './types';

const SENSITIVE_LEDGER_EVENT_KEYS = new Set<string>([
  EVENT_KEYS.FundEvent,
  EVENT_KEYS.OutsideFundEvent,
  EVENT_KEYS.TransferEvent,
  EVENT_KEYS.WithdrawEvent,
  EVENT_KEYS.RagequitEvent,
  EVENT_KEYS.RolloverEvent,
]);

export class StarknetReconciler {
  constructor(
    private readonly store: StarknetStore,
    private readonly chain: StarknetChainClient,
    private readonly accounts: StarknetAccountService,
    private readonly config: StarknetDeploymentConfig,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async reconcileSubmittedOperations(limit = 25): Promise<{
    checked: number;
    confirmed: number;
    reverted: number;
    pending: number;
    anomalies: number;
  }> {
    const submitted = await this.store.listSubmittedOperations(limit);
    let confirmed = 0;
    let reverted = 0;
    let pending = 0;
    let anomalies = 0;
    const ts = this.now();

    for (const op of submitted) {
      if (!op.txHash) {
        await this.store.updateOperation({
          ...op,
          status: 'RECOVERY_REQUIRED',
          errorCode: 'MISSING_TX_HASH',
          updatedAt: ts,
        });
        anomalies += 1;
        continue;
      }

      const receipt = await this.chain.getTransactionReceipt(op.txHash);
      if (!receipt) {
        pending += 1;
        continue;
      }
      if (!hexEquals(receipt.transactionHash, op.txHash)) {
        anomalies += 1;
        pending += 1;
        continue;
      }

      const account = await this.store.getAccountById(op.accountId);
      const expected = expectedEventForOperation(op.operationType, {
        gatewayAddress: this.config.gatewayAddress,
        shieldedPoolAddress: this.config.shieldedPoolAddress,
        businessAccountAddress:
          account?.accountClass === 'BUSINESS' ? account.smartAccountAddress : undefined,
      });

      const verdict = verifyReceiptConfirmed(receipt, expected);
      if (verdict.reverted) {
        await this.store.updateOperation({
          ...op,
          status: 'REVERTED',
          blockNumber: receipt.blockNumber,
          finalityStatus: receipt.finalityStatus,
          executionStatus: receipt.executionStatus,
          errorCode: verdict.reason ?? 'REVERTED',
          updatedAt: ts,
        });
        await this.markLinkedDepositsFailed(op.accountId, op.id, 'SHIELD_REVERTED', ts);
        reverted += 1;
        continue;
      }

      if (!verdict.confirmed) {
        if (verdict.reason === 'EXPECTED_EVENT_MISSING') {
          await this.store.updateOperation({
            ...op,
            status: 'RECOVERY_REQUIRED',
            blockNumber: receipt.blockNumber,
            finalityStatus: receipt.finalityStatus,
            executionStatus: receipt.executionStatus,
            errorCode: 'EXPECTED_EVENT_MISSING',
            updatedAt: ts,
          });
          anomalies += 1;
        } else {
          pending += 1;
        }
        continue;
      }

      let settledOnChain = false;
      if (account) {
        try {
          const settledRes = await this.chain.callContract(
            this.config.gatewayAddress,
            'is_op_settled',
            [account.smartAccountAddress, op.onchainOpId],
          );
          settledOnChain = BigInt(settledRes[0] ?? '0') === 1n;
        } catch {
          settledOnChain = false;
        }
      }

      await this.store.updateOperation({
        ...op,
        status: 'CONFIRMED',
        blockNumber: receipt.blockNumber,
        finalityStatus: receipt.finalityStatus,
        executionStatus: receipt.executionStatus,
        onchainOpSettled: settledOnChain,
        errorCode: null,
        confirmedAt: ts,
        updatedAt: ts,
      });

      await this.markLinkedDepositsShielded(op.accountId, op.id, op.txHash, ts);
      if (account) {
        await this.accounts.syncAccountFromChain(account.id, op.txHash);
      }
      confirmed += 1;
    }

    return { checked: submitted.length, confirmed, reverted, pending, anomalies };
  }

  private async markLinkedDepositsShielded(
    accountId: string,
    opId: string,
    txHash: string,
    ts: Date,
  ): Promise<void> {
    const deps = await this.store.listDepositsByAccount(accountId);
    for (const d of deps) {
      if (d.shieldingOpId === opId && d.status !== 'SHIELDED') {
        await this.store.updateDeposit({
          ...d,
          status: 'SHIELDED',
          shieldingTxHash: txHash,
          errorCode: null,
          confirmedAt: ts,
          updatedAt: ts,
        });
      }
    }
  }

  private async markLinkedDepositsFailed(
    accountId: string,
    opId: string,
    code: string,
    ts: Date,
  ): Promise<void> {
    const deps = await this.store.listDepositsByAccount(accountId);
    for (const d of deps) {
      if (d.shieldingOpId === opId && d.status !== 'SHIELDED') {
        await this.store.updateDeposit({
          ...d,
          status: 'RECOVERY_REQUIRED',
          errorCode: code,
          updatedAt: ts,
        });
      }
    }
  }

  async syncAllActiveBalances(): Promise<{ synced: number }> {
    const active = await this.store.listActiveAccounts();
    for (const a of active) {
      await this.accounts.syncAccountFromChain(a.id);
    }
    return { synced: active.length };
  }

  async reconcileTreasuryAndBypass(): Promise<TreasuryReconciliationRecord> {
    const ts = this.now();
    const [chainId, blockNumber, gwBalRes, gwAllowRes, vaultBalRes, ledgerOwnerRes] =
      await Promise.all([
        this.chain.getChainId(),
        this.chain.getBlockNumber(),
        this.chain.callContract(this.config.asset.address, 'balance_of', [
          this.config.gatewayAddress,
        ]),
        this.chain.callContract(this.config.asset.address, 'allowance', [
          this.config.gatewayAddress,
          this.config.ledgerAddress,
        ]),
        this.chain.callContract(this.config.asset.address, 'balance_of', [
          this.config.vaultAddress,
        ]),
        this.chain.callContract(this.config.ledgerAddress, 'get_owner', []),
      ]);

    const gatewayBalanceUnits = unpackU256(gwBalRes, 0);
    const gatewayAllowanceUnits = unpackU256(gwAllowRes, 0);
    const vaultBalanceUnits = unpackU256(vaultBalRes, 0);
    const ledgerOwner = normalizeHex(ledgerOwnerRes[0] ?? '0x0');

    let ledgerBackingUnits = vaultBalanceUnits;
    try {
      const backingRes = await this.chain.callContract(
        this.config.vaultAddress,
        'get_ledger_backing',
        [this.config.ledgerAddress],
      );
      ledgerBackingUnits = unpackU256(backingRes, 0);
    } catch {
      ledgerBackingUnits = vaultBalanceUnits;
    }

    let ledgerGatewayLocked = false;
    try {
      const lockRes = await this.chain.callContract(
        this.config.ledgerAddress,
        'is_gateway_locked',
        [],
      );
      ledgerGatewayLocked = BigInt(lockRes[0] ?? '0') === 1n;
    } catch {
      ledgerGatewayLocked = false;
    }

    let poolBalanceUnits = 0n;
    let poolPendingUnits = 0n;
    if (this.config.shieldedPoolAddress) {
      const [pBalRes, pDetRes] = await Promise.all([
        this.chain.callContract(this.config.asset.address, 'balance_of', [
          this.config.shieldedPoolAddress,
        ]),
        this.chain.callContract(this.config.shieldedPoolAddress, 'details', ['0x1']),
      ]);
      poolBalanceUnits = unpackU256(pBalRes, 0);
      poolPendingUnits = unpackU256(pDetRes, 6);
    }

    const lastCursor = await this.store.getCursor(this.config.ledgerAddress);
    const fromBlock = lastCursor > 0 ? lastCursor + 1 : Math.max(0, blockNumber - 50);
    let directBypassEventsFound = 0;

    if (fromBlock <= blockNumber) {
      const ledgerEvents = await this.chain.getEvents({
        address: this.config.ledgerAddress,
        fromBlock,
        toBlock: blockNumber,
      });
      const sensitiveTxs = new Set<string>();
      for (const ev of ledgerEvents) {
        if (ev.keys.length > 0 && SENSITIVE_LEDGER_EVENT_KEYS.has(normalizeHex(ev.keys[0]!))) {
          sensitiveTxs.add(normalizeHex(ev.transactionHash));
        }
      }
      for (const txHash of sensitiveTxs) {
        const rcpt = await this.chain.getTransactionReceipt(txHash);
        if (!rcpt) continue;
        const hasAuthorizedEvent = rcpt.events.some(
          (e) =>
            hexEquals(e.fromAddress, this.config.gatewayAddress) ||
            (this.config.shieldedPoolAddress !== undefined &&
              hexEquals(e.fromAddress, this.config.shieldedPoolAddress)),
        );
        if (!hasAuthorizedEvent) {
          directBypassEventsFound += 1;
        }
      }
      await this.store.setCursor(this.config.ledgerAddress, blockNumber, ts);
    }

    const anomalies: string[] = [];
    if (gatewayBalanceUnits !== 0n) anomalies.push('GATEWAY_RESIDUAL_BALANCE');
    if (gatewayAllowanceUnits !== 0n) anomalies.push('GATEWAY_RESIDUAL_ALLOWANCE');
    if (vaultBalanceUnits < ledgerBackingUnits) anomalies.push('VAULT_UNDERCOLLATERALIZED');
    if (poolBalanceUnits < poolPendingUnits) anomalies.push('POOL_RESERVE_SHORTFALL');
    if (!hexEquals(ledgerOwner, this.config.gatewayAddress)) anomalies.push('LEDGER_OWNER_MISMATCH');
    if (this.config.requireLockedLedger && !ledgerGatewayLocked) {
      anomalies.push('LEDGER_NOT_GATEWAY_LOCKED');
    }
    if (directBypassEventsFound > 0) anomalies.push('DIRECT_LEDGER_BYPASS_DETECTED');

    const record: TreasuryReconciliationRecord = {
      id: randomUUID(),
      chainId: normalizeHex(chainId),
      blockNumber,
      assetContract: normalizeHex(this.config.asset.address),
      gatewayBalanceUnits,
      gatewayAllowanceUnits,
      vaultBalanceUnits,
      ledgerBackingUnits,
      poolBalanceUnits,
      poolPendingUnits,
      ledgerGatewayLocked,
      directBypassEventsFound,
      healthy: anomalies.length === 0,
      anomalies,
      createdAt: ts,
    };
    await this.store.recordTreasuryReconciliation(record);
    return record;
  }
}
