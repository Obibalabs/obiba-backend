import type { Pool, PoolClient } from 'pg';
import { hexEquals, normalizeHex } from './assets';
import type {
  DepositRecord,
  DisclosureAccessLogRecord,
  DisclosureRecord,
  KeyLifecycleRecord,
  OperationRecord,
  StarknetAccountClass,
  StarknetAccountRecord,
  TreasuryReconciliationRecord,
} from './types';

export interface StarknetStore {
  createAccount(account: StarknetAccountRecord): Promise<StarknetAccountRecord>;
  getAccountById(id: string, db?: PoolClient): Promise<StarknetAccountRecord | null>;
  getAccountByAddress(address: string): Promise<StarknetAccountRecord | null>;
  listAccountsByOwner(ownerUid: string, accountClass?: StarknetAccountClass): Promise<StarknetAccountRecord[]>;
  listActiveAccounts(): Promise<StarknetAccountRecord[]>;
  updateAccount(account: StarknetAccountRecord): Promise<StarknetAccountRecord>;
  recordKeyLifecycle(entry: KeyLifecycleRecord): Promise<void>;
  listKeyLifecycle(accountId: string): Promise<KeyLifecycleRecord[]>;

  insertDepositIfNew(deposit: DepositRecord): Promise<{ record: DepositRecord; inserted: boolean }>;
  getDepositById(id: string): Promise<DepositRecord | null>;
  updateDeposit(deposit: DepositRecord): Promise<DepositRecord>;
  listDepositsByAccount(accountId: string): Promise<DepositRecord[]>;

  insertOperationIdempotent(op: OperationRecord, db?: PoolClient): Promise<{ record: OperationRecord; created: boolean }>;
  getOperationById(id: string): Promise<OperationRecord | null>;
  claimDueOperations(workerId: string, now: Date, limit: number, leaseMs: number): Promise<OperationRecord[]>;
  listSubmittedOperations(limit: number): Promise<OperationRecord[]>;
  updateOperation(op: OperationRecord): Promise<OperationRecord>;
  listOperationsByAccount(accountId: string): Promise<OperationRecord[]>;

  upsertDisclosure(record: DisclosureRecord): Promise<DisclosureRecord>;
  getDisclosure(ownerAddress: string, grantId: string): Promise<DisclosureRecord | null>;
  recordDisclosureAccess(entry: DisclosureAccessLogRecord): Promise<void>;
  listDisclosureAccessLogs(disclosureId: string): Promise<DisclosureAccessLogRecord[]>;

  recordTreasuryReconciliation(record: TreasuryReconciliationRecord): Promise<void>;
  getLatestTreasuryReconciliation(): Promise<TreasuryReconciliationRecord | null>;

  getCursor(contractAddress: string): Promise<number>;
  setCursor(contractAddress: string, blockNumber: number, now: Date): Promise<void>;
}

export class MemoryStarknetStore implements StarknetStore {
  private readonly accounts = new Map<string, StarknetAccountRecord>();
  private readonly keyEvents: KeyLifecycleRecord[] = [];
  private readonly deposits = new Map<string, DepositRecord>();
  private readonly depositKeys = new Map<string, string>();
  private readonly ops = new Map<string, OperationRecord>();
  private readonly opIdempKeys = new Map<string, string>();
  private readonly disclosures = new Map<string, DisclosureRecord>();
  private readonly disclosureLogs: DisclosureAccessLogRecord[] = [];
  private readonly reconciliations: TreasuryReconciliationRecord[] = [];
  private readonly cursors = new Map<string, number>();

  async createAccount(account: StarknetAccountRecord): Promise<StarknetAccountRecord> {
    if (account.accountClass === 'PERSONAL' && account.businessId !== null) {
      throw new Error('Personal account cannot bind business');
    }
    if (account.accountClass === 'BUSINESS' && !account.businessId) {
      throw new Error('Business account requires business ID');
    }
    const normAddr = normalizeHex(account.smartAccountAddress);
    for (const existing of this.accounts.values()) {
      if (hexEquals(existing.smartAccountAddress, normAddr)) {
        throw new Error('Smart account already registered');
      }
      if (
        existing.status !== 'ARCHIVED' &&
        existing.accountClass === 'PERSONAL' &&
        account.accountClass === 'PERSONAL' &&
        existing.ownerUid === account.ownerUid &&
        hexEquals(existing.assetContract, account.assetContract)
      ) {
        throw new Error('Duplicate personal account');
      }
      if (
        existing.status !== 'ARCHIVED' &&
        existing.accountClass === 'BUSINESS' &&
        account.accountClass === 'BUSINESS' &&
        existing.businessId === account.businessId &&
        hexEquals(existing.assetContract, account.assetContract)
      ) {
        throw new Error('Duplicate business account');
      }
    }
    const stored = { ...account, smartAccountAddress: normAddr };
    this.accounts.set(stored.id, stored);
    return { ...stored };
  }

  async getAccountById(id: string): Promise<StarknetAccountRecord | null> {
    const a = this.accounts.get(id);
    return a ? { ...a, retiredTongoKeys: [...a.retiredTongoKeys] } : null;
  }

  async getAccountByAddress(address: string): Promise<StarknetAccountRecord | null> {
    const norm = normalizeHex(address);
    for (const a of this.accounts.values()) {
      if (hexEquals(a.smartAccountAddress, norm)) {
        return { ...a, retiredTongoKeys: [...a.retiredTongoKeys] };
      }
    }
    return null;
  }

  async listAccountsByOwner(
    ownerUid: string,
    accountClass?: StarknetAccountClass,
  ): Promise<StarknetAccountRecord[]> {
    return [...this.accounts.values()]
      .filter((a) => a.ownerUid === ownerUid && a.status !== 'ARCHIVED' &&
        (!accountClass || a.accountClass === accountClass))
      .map((a) => ({ ...a, retiredTongoKeys: [...a.retiredTongoKeys] }));
  }

  async listActiveAccounts(): Promise<StarknetAccountRecord[]> {
    return [...this.accounts.values()]
      .filter((a) => a.status !== 'ARCHIVED')
      .map((a) => ({ ...a, retiredTongoKeys: [...a.retiredTongoKeys] }));
  }

  async updateAccount(account: StarknetAccountRecord): Promise<StarknetAccountRecord> {
    if (!this.accounts.has(account.id)) throw new Error('Account not found');
    const stored = { ...account, retiredTongoKeys: [...account.retiredTongoKeys] };
    this.accounts.set(account.id, stored);
    return { ...stored };
  }

  async recordKeyLifecycle(entry: KeyLifecycleRecord): Promise<void> {
    this.keyEvents.push({ ...entry });
  }

  async listKeyLifecycle(accountId: string): Promise<KeyLifecycleRecord[]> {
    return this.keyEvents.filter((e) => e.accountId === accountId).map((e) => ({ ...e }));
  }

  async insertDepositIfNew(
    deposit: DepositRecord,
  ): Promise<{ record: DepositRecord; inserted: boolean }> {
    const key = `${normalizeHex(deposit.sourceTxHash)}:${deposit.sourceEventIndex}`;
    const existingId = this.depositKeys.get(key);
    if (existingId) {
      return { record: { ...this.deposits.get(existingId)! }, inserted: false };
    }
    const stored = { ...deposit, sourceTxHash: normalizeHex(deposit.sourceTxHash) };
    this.deposits.set(stored.id, stored);
    this.depositKeys.set(key, stored.id);
    return { record: { ...stored }, inserted: true };
  }

  async getDepositById(id: string): Promise<DepositRecord | null> {
    const d = this.deposits.get(id);
    return d ? { ...d } : null;
  }

  async updateDeposit(deposit: DepositRecord): Promise<DepositRecord> {
    if (!this.deposits.has(deposit.id)) throw new Error('Deposit not found');
    const stored = { ...deposit };
    this.deposits.set(deposit.id, stored);
    return { ...stored };
  }

  async listDepositsByAccount(accountId: string): Promise<DepositRecord[]> {
    return [...this.deposits.values()].filter((d) => d.accountId === accountId).map((d) => ({ ...d }));
  }

  async insertOperationIdempotent(
    op: OperationRecord,
  ): Promise<{ record: OperationRecord; created: boolean }> {
    const key = `${op.accountId}:${op.idempotencyKey}`;
    const existingId = this.opIdempKeys.get(key);
    if (existingId) {
      return { record: { ...this.ops.get(existingId)! }, created: false };
    }
    const stored = { ...op, callPayload: op.callPayload.map((c) => ({ ...c, calldata: [...c.calldata] })) };
    this.ops.set(stored.id, stored);
    this.opIdempKeys.set(key, stored.id);
    return { record: { ...stored }, created: true };
  }

  async getOperationById(id: string): Promise<OperationRecord | null> {
    const op = this.ops.get(id);
    return op ? { ...op } : null;
  }

  async claimDueOperations(
    workerId: string,
    now: Date,
    limit: number,
    leaseMs: number,
  ): Promise<OperationRecord[]> {
    const claimed: OperationRecord[] = [];
    const staleBefore = now.getTime() - leaseMs;
    for (const op of this.ops.values()) {
      if (claimed.length >= limit) break;
      if (op.status !== 'QUEUED' && op.status !== 'FAILED_RETRYABLE') continue;
      if (op.nextRetryAt && op.nextRetryAt.getTime() > now.getTime()) continue;
      if (op.claimedAt && op.claimedAt.getTime() > staleBefore) continue;
      op.claimedBy = workerId;
      op.claimedAt = now;
      op.updatedAt = now;
      claimed.push({ ...op });
    }
    return claimed;
  }

  async listSubmittedOperations(limit: number): Promise<OperationRecord[]> {
    return [...this.ops.values()]
      .filter((o) => o.status === 'SUBMITTED')
      .slice(0, limit)
      .map((o) => ({ ...o }));
  }

  async updateOperation(op: OperationRecord): Promise<OperationRecord> {
    if (!this.ops.has(op.id)) throw new Error('Operation not found');
    const stored = { ...op };
    this.ops.set(op.id, stored);
    return { ...stored };
  }

  async listOperationsByAccount(accountId: string): Promise<OperationRecord[]> {
    return [...this.ops.values()].filter((o) => o.accountId === accountId).map((o) => ({ ...o }));
  }

  async upsertDisclosure(record: DisclosureRecord): Promise<DisclosureRecord> {
    const key = `${normalizeHex(record.ownerAddress)}:${normalizeHex(record.grantId)}`;
    const stored = {
      ...record,
      ownerAddress: normalizeHex(record.ownerAddress),
      grantId: normalizeHex(record.grantId),
      reviewerAddress: normalizeHex(record.reviewerAddress),
      scopeHash: normalizeHex(record.scopeHash),
    };
    this.disclosures.set(key, stored);
    return { ...stored };
  }

  async getDisclosure(ownerAddress: string, grantId: string): Promise<DisclosureRecord | null> {
    const key = `${normalizeHex(ownerAddress)}:${normalizeHex(grantId)}`;
    const d = this.disclosures.get(key);
    return d ? { ...d } : null;
  }

  async recordDisclosureAccess(entry: DisclosureAccessLogRecord): Promise<void> {
    this.disclosureLogs.push({ ...entry });
  }

  async listDisclosureAccessLogs(disclosureId: string): Promise<DisclosureAccessLogRecord[]> {
    return this.disclosureLogs.filter((l) => l.disclosureId === disclosureId).map((l) => ({ ...l }));
  }

  async recordTreasuryReconciliation(record: TreasuryReconciliationRecord): Promise<void> {
    this.reconciliations.push({ ...record, anomalies: [...record.anomalies] });
  }

  async getLatestTreasuryReconciliation(): Promise<TreasuryReconciliationRecord | null> {
    const last = this.reconciliations[this.reconciliations.length - 1];
    return last ? { ...last, anomalies: [...last.anomalies] } : null;
  }

  async getCursor(contractAddress: string): Promise<number> {
    return this.cursors.get(normalizeHex(contractAddress)) ?? 0;
  }

  async setCursor(contractAddress: string, blockNumber: number): Promise<void> {
    this.cursors.set(normalizeHex(contractAddress), blockNumber);
  }
}

export class PgStarknetStore implements StarknetStore {
  constructor(private readonly pool: Pool) {}

  private optHex(v: string | null): string | null {
    return v === null ? null : normalizeHex(v);
  }

  private mapAccount(r: Record<string, unknown>): StarknetAccountRecord {
    return {
      id: String(r.id),
      ownerUid: String(r.owner_uid),
      businessId: r.business_id ? String(r.business_id) : null,
      accountClass: r.account_class as StarknetAccountClass,
      smartAccountAddress: String(r.smart_account_address),
      starkPublicKey: String(r.stark_public_key),
      passkeyX: r.passkey_x ? String(r.passkey_x) : null,
      passkeyY: r.passkey_y ? String(r.passkey_y) : null,
      passkeyRpIdHash: r.passkey_rp_id_hash ? String(r.passkey_rp_id_hash) : null,
      passkeyEnabled: Boolean(r.passkey_enabled),
      guardianAddress: r.guardian_address ? String(r.guardian_address) : null,
      recoveryDelaySec: Number(r.recovery_delay_sec),
      pendingRecoveryKey: r.pending_recovery_key ? String(r.pending_recovery_key) : null,
      recoveryEta: r.recovery_eta ? new Date(String(r.recovery_eta)) : null,
      recoveryExpiresAt: r.recovery_expires_at ? new Date(String(r.recovery_expires_at)) : null,
      tongoPubX: r.tongo_pub_x ? String(r.tongo_pub_x) : null,
      tongoPubY: r.tongo_pub_y ? String(r.tongo_pub_y) : null,
      tongoKeyNonce: Number(r.tongo_key_nonce),
      retiredTongoKeys: Array.isArray(r.retired_tongo_keys)
        ? (r.retired_tongo_keys as Array<{ x: string; y: string; retiredAt: string }>)
        : [],
      gatewayAdmitted: Boolean(r.gateway_admitted),
      canShieldedFund: Boolean(r.can_shielded_fund),
      canReceive: Boolean(r.can_receive),
      frozen: Boolean(r.frozen),
      assetContract: String(r.asset_contract),
      gatewayContract: String(r.gateway_contract),
      ledgerContract: String(r.ledger_contract),
      publicBalanceUnits: BigInt(String(r.public_balance_units)),
      tongoNonce: Number(r.tongo_nonce),
      lastSyncedBlock: Number(r.last_synced_block),
      status: r.status as StarknetAccountRecord['status'],
      createdAt: new Date(String(r.created_at)),
      updatedAt: new Date(String(r.updated_at)),
    };
  }

  private mapDeposit(r: Record<string, unknown>): DepositRecord {
    return {
      id: String(r.id),
      accountId: String(r.account_id),
      ownerUid: String(r.owner_uid),
      accountClass: r.account_class as StarknetAccountClass,
      assetContract: String(r.asset_contract),
      assetSymbol: String(r.asset_symbol),
      assetDecimals: Number(r.asset_decimals),
      amountUnits: BigInt(String(r.amount_units)),
      tongoUnits: r.tongo_units !== null ? BigInt(String(r.tongo_units)) : null,
      sourceTxHash: String(r.source_tx_hash),
      sourceEventIndex: Number(r.source_event_index),
      sourceBlockNumber: Number(r.source_block_number),
      senderAddress: String(r.sender_address),
      shieldingMode: r.shielding_mode as DepositRecord['shieldingMode'],
      status: r.status as DepositRecord['status'],
      shieldingOpId: r.shielding_op_id ? String(r.shielding_op_id) : null,
      shieldingTxHash: r.shielding_tx_hash ? String(r.shielding_tx_hash) : null,
      errorCode: r.error_code ? String(r.error_code) : null,
      createdAt: new Date(String(r.created_at)),
      updatedAt: new Date(String(r.updated_at)),
      confirmedAt: r.confirmed_at ? new Date(String(r.confirmed_at)) : null,
    };
  }

  private mapOp(r: Record<string, unknown>): OperationRecord {
    return {
      id: String(r.id),
      accountId: String(r.account_id),
      ownerUid: String(r.owner_uid),
      accountClass: r.account_class as StarknetAccountClass,
      idempotencyKey: String(r.idempotency_key),
      onchainOpId: String(r.onchain_op_id),
      operationType: r.operation_type as OperationRecord['operationType'],
      assetContract: String(r.asset_contract),
      publicAmountUnits: r.public_amount_units !== null ? BigInt(String(r.public_amount_units)) : null,
      destinationAddress: r.destination_address ? String(r.destination_address) : null,
      callPayload: (r.call_payload as OperationRecord['callPayload']) ?? [],
      outsideNonce: r.outside_nonce ? String(r.outside_nonce) : null,
      status: r.status as OperationRecord['status'],
      txHash: r.tx_hash ? String(r.tx_hash) : null,
      blockNumber: r.block_number !== null ? Number(r.block_number) : null,
      finalityStatus: r.finality_status ? String(r.finality_status) : null,
      executionStatus: r.execution_status ? String(r.execution_status) : null,
      onchainOpSettled: Boolean(r.onchain_op_settled),
      attemptCount: Number(r.attempt_count),
      maxAttempts: Number(r.max_attempts),
      claimedBy: r.claimed_by ? String(r.claimed_by) : null,
      claimedAt: r.claimed_at ? new Date(String(r.claimed_at)) : null,
      nextRetryAt: r.next_retry_at ? new Date(String(r.next_retry_at)) : null,
      errorCode: r.error_code ? String(r.error_code) : null,
      createdAt: new Date(String(r.created_at)),
      updatedAt: new Date(String(r.updated_at)),
      confirmedAt: r.confirmed_at ? new Date(String(r.confirmed_at)) : null,
    };
  }

  async createAccount(a: StarknetAccountRecord): Promise<StarknetAccountRecord> {
    const res = await this.pool.query(
      `insert into starknet.accounts (
        id, owner_uid, business_id, account_class, smart_account_address, stark_public_key,
        passkey_x, passkey_y, passkey_rp_id_hash, passkey_enabled, guardian_address, recovery_delay_sec,
        pending_recovery_key, recovery_eta, recovery_expires_at, tongo_pub_x, tongo_pub_y, tongo_key_nonce,
        retired_tongo_keys, gateway_admitted, can_shielded_fund, can_receive, frozen,
        asset_contract, gateway_contract, ledger_contract, public_balance_units, tongo_nonce,
        last_synced_block, status, created_at, updated_at
      ) values (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb,$20,$21,$22,$23,
        $24,$25,$26,$27,$28,$29,$30,to_timestamp($31),to_timestamp($32)
      ) returning *`,
      [
        a.id, a.ownerUid, a.businessId, a.accountClass, normalizeHex(a.smartAccountAddress), normalizeHex(a.starkPublicKey),
        this.optHex(a.passkeyX), this.optHex(a.passkeyY), this.optHex(a.passkeyRpIdHash), a.passkeyEnabled,
        this.optHex(a.guardianAddress), a.recoveryDelaySec,
        this.optHex(a.pendingRecoveryKey), a.recoveryEta, a.recoveryExpiresAt,
        this.optHex(a.tongoPubX), this.optHex(a.tongoPubY), a.tongoKeyNonce,
        JSON.stringify(a.retiredTongoKeys), a.gatewayAdmitted, a.canShieldedFund, a.canReceive, a.frozen,
        normalizeHex(a.assetContract), normalizeHex(a.gatewayContract), normalizeHex(a.ledgerContract),
        a.publicBalanceUnits.toString(), a.tongoNonce, a.lastSyncedBlock, a.status,
        a.createdAt.getTime() / 1000, a.updatedAt.getTime() / 1000,
      ],
    );
    return this.mapAccount(res.rows[0]);
  }

  async getAccountById(id: string, db: Pool | PoolClient = this.pool): Promise<StarknetAccountRecord | null> {
    const res = await db.query('select * from starknet.accounts where id = $1', [id]);
    return res.rows[0] ? this.mapAccount(res.rows[0]) : null;
  }

  async getAccountByAddress(address: string): Promise<StarknetAccountRecord | null> {
    const res = await this.pool.query('select * from starknet.accounts where smart_account_address = $1', [
      normalizeHex(address),
    ]);
    return res.rows[0] ? this.mapAccount(res.rows[0]) : null;
  }

  async listAccountsByOwner(
    ownerUid: string,
    accountClass?: StarknetAccountClass,
    db: Pool | PoolClient = this.pool,
  ): Promise<StarknetAccountRecord[]> {
    const res = accountClass
      ? await db.query(
          `select * from starknet.accounts where owner_uid = $1 and account_class = $2
             and status <> 'ARCHIVED' order by created_at desc`,
          [ownerUid, accountClass],
        )
      : await db.query(
          "select * from starknet.accounts where owner_uid = $1 and status <> 'ARCHIVED' order by created_at desc",
          [ownerUid],
        );
    return res.rows.map((r) => this.mapAccount(r));
  }

  async listActiveAccounts(): Promise<StarknetAccountRecord[]> {
    const res = await this.pool.query("select * from starknet.accounts where status <> 'ARCHIVED' and account_class <> 'PAYROLL'");
    return res.rows.map((r) => this.mapAccount(r));
  }

  async updateAccount(a: StarknetAccountRecord): Promise<StarknetAccountRecord> {
    const res = await this.pool.query(
      `update starknet.accounts set
        stark_public_key = $2, passkey_x = $3, passkey_y = $4, passkey_rp_id_hash = $5, passkey_enabled = $6,
        guardian_address = $7, recovery_delay_sec = $8, pending_recovery_key = $9, recovery_eta = $10,
        recovery_expires_at = $11, tongo_pub_x = $12, tongo_pub_y = $13, tongo_key_nonce = $14,
        retired_tongo_keys = $15::jsonb, gateway_admitted = $16, can_shielded_fund = $17, can_receive = $18,
        frozen = $19, public_balance_units = case when last_synced_block <= $22 then $20 else public_balance_units end,
        tongo_nonce = $21, last_synced_block = greatest(last_synced_block, $22), status = $23,
        updated_at = to_timestamp($24)
      where id = $1 returning *`,
      [
        a.id, normalizeHex(a.starkPublicKey), this.optHex(a.passkeyX), this.optHex(a.passkeyY),
        this.optHex(a.passkeyRpIdHash), a.passkeyEnabled,
        this.optHex(a.guardianAddress), a.recoveryDelaySec, this.optHex(a.pendingRecoveryKey),
        a.recoveryEta, a.recoveryExpiresAt,
        this.optHex(a.tongoPubX), this.optHex(a.tongoPubY), a.tongoKeyNonce, JSON.stringify(a.retiredTongoKeys), a.gatewayAdmitted,
        a.canShieldedFund, a.canReceive, a.frozen, a.publicBalanceUnits.toString(), a.tongoNonce,
        a.lastSyncedBlock, a.status, a.updatedAt.getTime() / 1000,
      ],
    );
    return this.mapAccount(res.rows[0]);
  }

  async recordKeyLifecycle(e: KeyLifecycleRecord): Promise<void> {
    await this.pool.query(
      `insert into starknet.key_lifecycle (id, account_id, action, key_fingerprint, tx_hash, block_number, confirmed, created_at)
       values ($1,$2,$3,$4,$5,$6,$7,to_timestamp($8))`,
      [e.id, e.accountId, e.action, e.keyFingerprint, this.optHex(e.txHash), e.blockNumber, e.confirmed, e.createdAt.getTime() / 1000],
    );
  }

  async listKeyLifecycle(accountId: string): Promise<KeyLifecycleRecord[]> {
    const res = await this.pool.query(
      'select * from starknet.key_lifecycle where account_id = $1 order by created_at asc',
      [accountId],
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      accountId: String(r.account_id),
      action: r.action as KeyLifecycleRecord['action'],
      keyFingerprint: String(r.key_fingerprint),
      txHash: r.tx_hash ? String(r.tx_hash) : null,
      blockNumber: r.block_number !== null ? Number(r.block_number) : null,
      confirmed: Boolean(r.confirmed),
      createdAt: new Date(String(r.created_at)),
    }));
  }

  async insertDepositIfNew(d: DepositRecord): Promise<{ record: DepositRecord; inserted: boolean }> {
    const res = await this.pool.query(
      `insert into starknet.deposits (
        id, account_id, owner_uid, account_class, asset_contract, asset_symbol, asset_decimals,
        amount_units, tongo_units, source_tx_hash, source_event_index, source_block_number,
        sender_address, shielding_mode, status, shielding_op_id, shielding_tx_hash, error_code,
        created_at, updated_at, confirmed_at
      ) values (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,to_timestamp($19),to_timestamp($20),$21
      ) on conflict (source_tx_hash, source_event_index) do nothing returning *`,
      [
        d.id, d.accountId, d.ownerUid, d.accountClass, normalizeHex(d.assetContract), d.assetSymbol, d.assetDecimals,
        d.amountUnits.toString(), d.tongoUnits !== null ? d.tongoUnits.toString() : null,
        normalizeHex(d.sourceTxHash), d.sourceEventIndex, d.sourceBlockNumber, normalizeHex(d.senderAddress),
        d.shieldingMode, d.status, d.shieldingOpId, this.optHex(d.shieldingTxHash), d.errorCode,
        d.createdAt.getTime() / 1000, d.updatedAt.getTime() / 1000, d.confirmedAt,
      ],
    );
    if (res.rows[0]) return { record: this.mapDeposit(res.rows[0]), inserted: true };
    const existing = await this.pool.query(
      'select * from starknet.deposits where source_tx_hash = $1 and source_event_index = $2',
      [normalizeHex(d.sourceTxHash), d.sourceEventIndex],
    );
    return { record: this.mapDeposit(existing.rows[0]), inserted: false };
  }

  async getDepositById(id: string): Promise<DepositRecord | null> {
    const res = await this.pool.query('select * from starknet.deposits where id = $1', [id]);
    return res.rows[0] ? this.mapDeposit(res.rows[0]) : null;
  }

  async updateDeposit(d: DepositRecord): Promise<DepositRecord> {
    const res = await this.pool.query(
      `update starknet.deposits set
        status = $2, shielding_op_id = $3, shielding_tx_hash = $4, error_code = $5,
        updated_at = to_timestamp($6), confirmed_at = $7
      where id = $1 returning *`,
      [d.id, d.status, d.shieldingOpId, this.optHex(d.shieldingTxHash), d.errorCode, d.updatedAt.getTime() / 1000, d.confirmedAt],
    );
    return this.mapDeposit(res.rows[0]);
  }

  async listDepositsByAccount(accountId: string): Promise<DepositRecord[]> {
    const res = await this.pool.query(
      'select * from starknet.deposits where account_id = $1 order by created_at desc',
      [accountId],
    );
    return res.rows.map((r) => this.mapDeposit(r));
  }

  async insertOperationIdempotent(
    op: OperationRecord,
    db: Pool | PoolClient = this.pool,
  ): Promise<{ record: OperationRecord; created: boolean }> {
    const res = await db.query(
      `insert into starknet.operations (
        id, account_id, owner_uid, account_class, idempotency_key, onchain_op_id, operation_type,
        asset_contract, public_amount_units, destination_address, call_payload, outside_nonce,
        status, tx_hash, block_number, finality_status, execution_status, onchain_op_settled,
        attempt_count, max_attempts, claimed_by, claimed_at, next_retry_at, error_code,
        created_at, updated_at, confirmed_at
      ) values (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,
        to_timestamp($25),to_timestamp($26),$27
      ) on conflict (account_id, idempotency_key) do nothing returning *`,
      [
        op.id, op.accountId, op.ownerUid, op.accountClass, op.idempotencyKey, normalizeHex(op.onchainOpId),
        op.operationType, normalizeHex(op.assetContract),
        op.publicAmountUnits !== null ? op.publicAmountUnits.toString() : null,
        op.destinationAddress ? normalizeHex(op.destinationAddress) : null,
        JSON.stringify(op.callPayload), op.outsideNonce ? normalizeHex(op.outsideNonce) : null,
        op.status, this.optHex(op.txHash), op.blockNumber, op.finalityStatus, op.executionStatus, op.onchainOpSettled,
        op.attemptCount, op.maxAttempts, op.claimedBy, op.claimedAt, op.nextRetryAt, op.errorCode,
        op.createdAt.getTime() / 1000, op.updatedAt.getTime() / 1000, op.confirmedAt,
      ],
    );
    if (res.rows[0]) return { record: this.mapOp(res.rows[0]), created: true };
    const existing = await db.query(
      'select * from starknet.operations where account_id = $1 and idempotency_key = $2',
      [op.accountId, op.idempotencyKey],
    );
    return { record: this.mapOp(existing.rows[0]), created: false };
  }

  async getOperationById(id: string): Promise<OperationRecord | null> {
    const res = await this.pool.query('select * from starknet.operations where id = $1', [id]);
    return res.rows[0] ? this.mapOp(res.rows[0]) : null;
  }

  async claimDueOperations(
    workerId: string,
    now: Date,
    limit: number,
    leaseMs: number,
  ): Promise<OperationRecord[]> {
    const nowSec = now.getTime() / 1000;
    const staleSec = (now.getTime() - leaseMs) / 1000;
    const res = await this.pool.query(
      `with due as (
        select id from starknet.operations
        where status in ('QUEUED', 'FAILED_RETRYABLE')
          and (next_retry_at is null or next_retry_at <= to_timestamp($2))
          and (claimed_at is null or claimed_at <= to_timestamp($3))
        order by created_at asc
        limit $4
        for update skip locked
      )
      update starknet.operations o
         set claimed_by = $1, claimed_at = to_timestamp($2), updated_at = to_timestamp($2)
        from due
       where o.id = due.id
       returning o.*`,
      [workerId, nowSec, staleSec, limit],
    );
    return res.rows.map((r) => this.mapOp(r));
  }

  async listSubmittedOperations(limit: number): Promise<OperationRecord[]> {
    const res = await this.pool.query(
      "select * from starknet.operations where status = 'SUBMITTED' order by updated_at asc limit $1",
      [limit],
    );
    return res.rows.map((r) => this.mapOp(r));
  }

  async updateOperation(op: OperationRecord): Promise<OperationRecord> {
    const res = await this.pool.query(
      `update starknet.operations set
        status = $2, tx_hash = $3, block_number = $4, finality_status = $5, execution_status = $6,
        onchain_op_settled = $7, attempt_count = $8, claimed_by = $9, claimed_at = $10,
        next_retry_at = $11, error_code = $12, updated_at = to_timestamp($13), confirmed_at = $14
      where id = $1 returning *`,
      [
        op.id, op.status, this.optHex(op.txHash), op.blockNumber, op.finalityStatus, op.executionStatus,
        op.onchainOpSettled, op.attemptCount, op.claimedBy, op.claimedAt, op.nextRetryAt,
        op.errorCode, op.updatedAt.getTime() / 1000, op.confirmedAt,
      ],
    );
    return this.mapOp(res.rows[0]);
  }

  async listOperationsByAccount(accountId: string, db: Pool | PoolClient = this.pool): Promise<OperationRecord[]> {
    const res = await db.query(
      'select * from starknet.operations where account_id = $1 order by created_at desc',
      [accountId],
    );
    return res.rows.map((r) => this.mapOp(r));
  }

  async upsertDisclosure(r: DisclosureRecord): Promise<DisclosureRecord> {
    const res = await this.pool.query(
      `insert into starknet.disclosures (
        id, account_id, owner_address, grant_id, reviewer_address, purpose_tag, scope_hash,
        incoming_only, expires_at, revoked_at, grant_tx_hash, revoke_tx_hash, onchain_confirmed, created_at
      ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,to_timestamp($14))
      on conflict (owner_address, grant_id) do update set
        revoked_at = excluded.revoked_at,
        revoke_tx_hash = coalesce(excluded.revoke_tx_hash, starknet.disclosures.revoke_tx_hash),
        onchain_confirmed = excluded.onchain_confirmed
      returning *`,
      [
        r.id, r.accountId, normalizeHex(r.ownerAddress), normalizeHex(r.grantId),
        normalizeHex(r.reviewerAddress), r.purposeTag, normalizeHex(r.scopeHash),
        r.incomingOnly, r.expiresAt, r.revokedAt, this.optHex(r.grantTxHash), this.optHex(r.revokeTxHash),
        r.onchainConfirmed, r.createdAt.getTime() / 1000,
      ],
    );
    const row = res.rows[0];
    return {
      id: String(row.id),
      accountId: String(row.account_id),
      ownerAddress: String(row.owner_address),
      grantId: String(row.grant_id),
      reviewerAddress: String(row.reviewer_address),
      purposeTag: row.purpose_tag as DisclosureRecord['purposeTag'],
      scopeHash: String(row.scope_hash),
      incomingOnly: Boolean(row.incoming_only),
      expiresAt: new Date(String(row.expires_at)),
      revokedAt: row.revoked_at ? new Date(String(row.revoked_at)) : null,
      grantTxHash: row.grant_tx_hash ? String(row.grant_tx_hash) : null,
      revokeTxHash: row.revoke_tx_hash ? String(row.revoke_tx_hash) : null,
      onchainConfirmed: Boolean(row.onchain_confirmed),
      createdAt: new Date(String(row.created_at)),
    };
  }

  async getDisclosure(ownerAddress: string, grantId: string): Promise<DisclosureRecord | null> {
    const res = await this.pool.query(
      'select * from starknet.disclosures where owner_address = $1 and grant_id = $2',
      [normalizeHex(ownerAddress), normalizeHex(grantId)],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      id: String(row.id),
      accountId: String(row.account_id),
      ownerAddress: String(row.owner_address),
      grantId: String(row.grant_id),
      reviewerAddress: String(row.reviewer_address),
      purposeTag: row.purpose_tag as DisclosureRecord['purposeTag'],
      scopeHash: String(row.scope_hash),
      incomingOnly: Boolean(row.incoming_only),
      expiresAt: new Date(String(row.expires_at)),
      revokedAt: row.revoked_at ? new Date(String(row.revoked_at)) : null,
      grantTxHash: row.grant_tx_hash ? String(row.grant_tx_hash) : null,
      revokeTxHash: row.revoke_tx_hash ? String(row.revoke_tx_hash) : null,
      onchainConfirmed: Boolean(row.onchain_confirmed),
      createdAt: new Date(String(row.created_at)),
    };
  }

  async recordDisclosureAccess(e: DisclosureAccessLogRecord): Promise<void> {
    await this.pool.query(
      `insert into starknet.disclosure_access_logs (
        id, disclosure_id, operator_address, operator_role, case_id_hash, scope_hash, onchain_entry_id, tx_hash, created_at
      ) values ($1,$2,$3,$4,$5,$6,$7,$8,to_timestamp($9))`,
      [
        e.id, e.disclosureId, normalizeHex(e.operatorAddress), e.operatorRole,
        normalizeHex(e.caseIdHash), normalizeHex(e.scopeHash), e.onchainEntryId, this.optHex(e.txHash),
        e.createdAt.getTime() / 1000,
      ],
    );
  }

  async listDisclosureAccessLogs(disclosureId: string): Promise<DisclosureAccessLogRecord[]> {
    const res = await this.pool.query(
      'select * from starknet.disclosure_access_logs where disclosure_id = $1 order by created_at asc',
      [disclosureId],
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      disclosureId: r.disclosure_id ? String(r.disclosure_id) : null,
      operatorAddress: String(r.operator_address),
      operatorRole: r.operator_role as 'SUPPORT' | 'COMPLIANCE',
      caseIdHash: String(r.case_id_hash),
      scopeHash: String(r.scope_hash),
      onchainEntryId: r.onchain_entry_id !== null ? Number(r.onchain_entry_id) : null,
      txHash: r.tx_hash ? String(r.tx_hash) : null,
      createdAt: new Date(String(r.created_at)),
    }));
  }

  async recordTreasuryReconciliation(r: TreasuryReconciliationRecord): Promise<void> {
    await this.pool.query(
      `insert into starknet.treasury_reconciliations (
        id, chain_id, block_number, asset_contract, gateway_balance_units, gateway_allowance_units,
        vault_balance_units, ledger_backing_units, pool_balance_units, pool_pending_units,
        ledger_gateway_locked, direct_bypass_events_found, healthy, anomalies, created_at
      ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,to_timestamp($15))`,
      [
        r.id, r.chainId, r.blockNumber, normalizeHex(r.assetContract),
        r.gatewayBalanceUnits.toString(), r.gatewayAllowanceUnits.toString(),
        r.vaultBalanceUnits.toString(), r.ledgerBackingUnits.toString(),
        r.poolBalanceUnits.toString(), r.poolPendingUnits.toString(),
        r.ledgerGatewayLocked, r.directBypassEventsFound, r.healthy,
        JSON.stringify(r.anomalies), r.createdAt.getTime() / 1000,
      ],
    );
  }

  async getLatestTreasuryReconciliation(): Promise<TreasuryReconciliationRecord | null> {
    const res = await this.pool.query(
      'select * from starknet.treasury_reconciliations order by created_at desc limit 1',
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      id: String(r.id),
      chainId: String(r.chain_id),
      blockNumber: Number(r.block_number),
      assetContract: String(r.asset_contract),
      gatewayBalanceUnits: BigInt(String(r.gateway_balance_units)),
      gatewayAllowanceUnits: BigInt(String(r.gateway_allowance_units)),
      vaultBalanceUnits: BigInt(String(r.vault_balance_units)),
      ledgerBackingUnits: BigInt(String(r.ledger_backing_units)),
      poolBalanceUnits: BigInt(String(r.pool_balance_units)),
      poolPendingUnits: BigInt(String(r.pool_pending_units)),
      ledgerGatewayLocked: Boolean(r.ledger_gateway_locked),
      directBypassEventsFound: Number(r.direct_bypass_events_found),
      healthy: Boolean(r.healthy),
      anomalies: Array.isArray(r.anomalies) ? (r.anomalies as string[]) : [],
      createdAt: new Date(String(r.created_at)),
    };
  }

  async getCursor(contractAddress: string): Promise<number> {
    const res = await this.pool.query(
      'select last_block_number from starknet.indexer_cursors where contract_address = $1',
      [normalizeHex(contractAddress)],
    );
    return res.rows[0] ? Number(res.rows[0].last_block_number) : 0;
  }

  async setCursor(contractAddress: string, blockNumber: number, now: Date): Promise<void> {
    await this.pool.query(
      `insert into starknet.indexer_cursors (contract_address, last_block_number, updated_at)
       values ($1, $2, to_timestamp($3))
       on conflict (contract_address) do update set
         last_block_number = greatest(starknet.indexer_cursors.last_block_number, excluded.last_block_number),
         updated_at = excluded.updated_at`,
      [normalizeHex(contractAddress), blockNumber, now.getTime() / 1000],
    );
  }
}
