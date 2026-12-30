import { realBusiness } from './business-fixture';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  CIRCLE_SEPOLIA_USDC,
  EVENT_KEYS,
  PgStarknetStore,
  STARKNET_SEPOLIA_CHAIN_ID,
  StarknetAccountService,
  StarknetComplianceService,
  StarknetPaymentOrchestrator,
  StarknetReconciler,
  StarknetRelayerService,
  hexEquals,
  normalizeHex,
  splitU256,
  type StarknetCallPayload,
  type StarknetChainClient,
  type StarknetDeploymentConfig,
  type StarknetEmittedEvent,
  type StarknetTxReceipt,
} from '../src';

const PG_URL = process.env.STARKNET_PG_TEST_URL;
const maybeDescribe = PG_URL ? describe : describe.skip;

const CONFIG: StarknetDeploymentConfig = {
  chainId: STARKNET_SEPOLIA_CHAIN_ID,
  rpcUrl: 'https://starknet-sepolia.invalid',
  asset: CIRCLE_SEPOLIA_USDC,
  gatewayAddress: '0x1001',
  ledgerAddress: '0x1002',
  vaultAddress: '0x1003',
  shieldedPoolAddress: '0x1004',
  complianceRegistryAddress: '0x1005',
  personalAccountClassHash: '0x2001',
  businessAccountClassHash: '0x2002',
  requireLockedLedger: true,
};

class SimulatedStarknetChain implements StarknetChainClient {
  blockNumber = 20_000_000;
  pauseMask = 0;
  gatewayBalance = 0n;
  gatewayAllowance = 0n;
  vaultBalance = 0n;
  ledgerBacking = 0n;
  poolBalance = 0n;
  poolPending = 0n;
  ledgerLocked = true;
  failNextSubmits = 0;
  submitCalls = 0;

  accountClasses = new Map<string, number>();
  starkKeys = new Map<string, string>();
  balances = new Map<string, bigint>();
  admitted = new Map<string, [boolean, boolean, boolean, boolean]>();
  tongoKeys = new Map<string, [string, string, number]>();
  settledOps = new Set<string>();
  usedOutsideNonces = new Set<string>();
  receipts = new Map<string, StarknetTxReceipt>();
  events: StarknetEmittedEvent[] = [];
  validDisclosures = new Set<string>();

  async getChainId(): Promise<string> {
    return CONFIG.chainId;
  }

  async getBlockNumber(): Promise<number> {
    return this.blockNumber;
  }

  async getClassHashAt(address: string): Promise<string> {
    const cls = this.accountClasses.get(normalizeHex(address));
    if (cls === 1) return CONFIG.personalAccountClassHash;
    if (cls === 2) return CONFIG.businessAccountClassHash;
    return '0x9999';
  }

  async callContract(
    contractAddress: string,
    entrypoint: string,
    calldata: string[],
  ): Promise<string[]> {
    const target = normalizeHex(contractAddress);
    if (hexEquals(target, CONFIG.asset.address)) {
      if (entrypoint === 'decimals') return ['0x6'];
      if (entrypoint === 'balance_of') {
        const who = normalizeHex(calldata[0]!);
        if (hexEquals(who, CONFIG.gatewayAddress)) return splitU256(this.gatewayBalance);
        if (hexEquals(who, CONFIG.vaultAddress)) return splitU256(this.vaultBalance);
        if (hexEquals(who, CONFIG.shieldedPoolAddress!)) return splitU256(this.poolBalance);
        return splitU256(this.balances.get(who) ?? 0n);
      }
      if (entrypoint === 'allowance') return splitU256(this.gatewayAllowance);
    }

    if (hexEquals(target, CONFIG.gatewayAddress)) {
      if (entrypoint === 'config') {
        return [
          CONFIG.asset.address,
          CONFIG.ledgerAddress,
          CONFIG.vaultAddress,
          ...splitU256(CONFIG.asset.tongoRate),
        ];
      }
      if (entrypoint === 'get_pause_mask') return ['0x' + this.pauseMask.toString(16)];
      if (entrypoint === 'is_op_settled') {
        const key = `${normalizeHex(calldata[0]!)}:${normalizeHex(calldata[1]!)}`;
        return [this.settledOps.has(key) ? '0x1' : '0x0'];
      }
      if (entrypoint === 'get_account_status') {
        const who = normalizeHex(calldata[0]!);
        const st = this.admitted.get(who);
        if (!st) return ['0x0', '0x0', '0x0', '0x0', '0x0', '0x0'];
        const cls = this.accountClasses.get(who) ?? 1;
        const k = this.tongoKeys.get(who);
        return [
          '0x' + cls.toString(16),
          st[1] ? '0x1' : '0x0',
          st[2] ? '0x1' : '0x0',
          st[3] ? '0x1' : '0x0',
          k ? '0x1' : '0x0',
          k ? '0x' + k[2].toString(16) : '0x0',
        ];
      }
      if (entrypoint === 'get_account_key') {
        const k = this.tongoKeys.get(normalizeHex(calldata[0]!));
        if (!k) return ['0x0', '0x0', '0x0'];
        return [k[0], k[1], '0x' + k[2].toString(16)];
      }
    }

    if (hexEquals(target, CONFIG.ledgerAddress)) {
      if (entrypoint === 'get_owner') return [CONFIG.gatewayAddress];
      if (entrypoint === 'ERC20') return [CONFIG.asset.address];
      if (entrypoint === 'get_vault') return [CONFIG.vaultAddress];
      if (entrypoint === 'get_rate') return splitU256(CONFIG.asset.tongoRate);
      if (entrypoint === 'is_gateway_locked') return [this.ledgerLocked ? '0x1' : '0x0'];
      if (entrypoint === 'get_nonce') return ['0x1'];
    }

    if (hexEquals(target, CONFIG.vaultAddress)) {
      if (entrypoint === 'get_ledger_backing') return splitU256(this.ledgerBacking);
    }

    if (hexEquals(target, CONFIG.shieldedPoolAddress!)) {
      if (entrypoint === 'details') {
        return ['0x0', '0x0', '0x0', '0x0', '0x0', '0x0', ...splitU256(this.poolPending)];
      }
    }

    if (hexEquals(target, CONFIG.complianceRegistryAddress)) {
      if (entrypoint === 'is_disclosure_valid') {
        const key = `${normalizeHex(calldata[0]!)}:${normalizeHex(calldata[1]!)}:${normalizeHex(calldata[2]!)}`;
        return [this.validDisclosures.has(key) ? '0x1' : '0x0'];
      }
    }

    if (entrypoint === 'account_class') {
      const cls = this.accountClasses.get(target);
      if (cls === undefined) throw new Error('Account missing');
      return ['0x' + cls.toString(16)];
    }
    if (entrypoint === 'get_public_key') return [this.starkKeys.get(target) ?? '0xabc'];
    if (entrypoint === 'get_passkey') return ['0x0', '0x0', '0x0', '0x0', '0x0'];
    if (entrypoint === 'get_passkey_rp_id_hash') return ['0x0'];
    if (entrypoint === 'get_recovery_state') return ['0x0', '0x3c', '0x0', '0x0', '0x0'];
    if (entrypoint === 'get_policy') return [CONFIG.gatewayAddress, CONFIG.ledgerAddress, '0x0', '0x0'];
    if (entrypoint === 'is_outside_nonce_used') {
      return [this.usedOutsideNonces.has(`${target}:${normalizeHex(calldata[0]!)}`) ? '0x1' : '0x0'];
    }

    throw new Error(`Unhandled mock call ${target}.${entrypoint}`);
  }

  async getTransactionReceipt(txHash: string): Promise<StarknetTxReceipt | null> {
    return this.receipts.get(normalizeHex(txHash)) ?? null;
  }

  async getEvents(filter: {
    address: string;
    fromBlock: number;
    toBlock: number;
  }): Promise<StarknetEmittedEvent[]> {
    return this.events.filter(
      (e) =>
        hexEquals(e.fromAddress, filter.address) &&
        e.blockNumber >= filter.fromBlock &&
        e.blockNumber <= filter.toBlock,
    );
  }

  async submitRelayedCalls(params: {
    actorAddress: string;
    calls: StarknetCallPayload[];
    opId: string;
    outsideNonce: string | null;
  }): Promise<{ txHash: string }> {
    this.submitCalls += 1;
    if (this.failNextSubmits > 0) {
      this.failNextSubmits -= 1;
      throw new Error('RPC_TIMEOUT');
    }
    const txHash = '0x' + (0xabc000 + this.submitCalls).toString(16);
    this.settledOps.add(`${normalizeHex(params.actorAddress)}:${normalizeHex(params.opId)}`);
    if (params.outsideNonce) {
      this.usedOutsideNonces.add(
        `${normalizeHex(params.actorAddress)}:${normalizeHex(params.outsideNonce)}`,
      );
    }
    return { txHash };
  }
}

maybeDescribe('Starknet PostgreSQL 16 runtime verification', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: PG_URL });
  });

  beforeEach(async () => {
    await pool.query(
      'truncate starknet.disclosure_access_logs, starknet.disclosures, starknet.operations, starknet.deposits, starknet.key_lifecycle, starknet.treasury_reconciliations, starknet.indexer_cursors, starknet.accounts cascade',
    );
  });

  afterAll(async () => {
    await pool.end();
  });

  test('enforces RLS, public privilege revocation, and DB-level Personal/Business isolation constraints', async () => {
    const rlsRes = await pool.query<{ tablename: string; rowsecurity: boolean }>(
      "select tablename, rowsecurity from pg_tables where schemaname = 'starknet' order by tablename",
    );
    expect(rlsRes.rows.map(({ tablename }) => tablename)).toEqual([
      'account_provisioning', 'accounts', 'deposit_recovery_cursors', 'deposit_tracking', 'deposits', 'disclosure_access_logs', 'disclosures',
      'indexer_cursors', 'key_lifecycle', 'operations', 'passkey_rotations', 'payroll_payer_status', 'payroll_payments', 'payroll_refills', 'receive_choices', 'recovery_moves', 'savings_add_intents', 'savings_key_backups', 'savings_returns', 'strk20_approvals', 'strk20_authorizations', 'strk20_autoshield_queue', 'strk20_background_sync',
      'strk20_fee_sponsorships', 'strk20_ledger_entries', 'strk20_note_reservations', 'strk20_note_snapshots', 'strk20_notes',
      'strk20_operations', 'strk20_registrations', 'strk20_savings_settings', 'strk20_scan_leases', 'strk20_viewing_keys', 'treasury_reconciliations',
    ]);
    expect(rlsRes.rows.every((r) => r.rowsecurity === true)).toBe(true);

    const privRes = await pool.query<{ has_select: boolean }>(
      `select has_table_privilege('public', 'starknet.accounts', 'SELECT')
       or has_table_privilege('public', 'starknet.deposit_tracking', 'SELECT')
       or has_table_privilege('public', 'starknet.deposit_recovery_cursors', 'SELECT')
       or has_table_privilege('obiba_app', 'starknet.strk20_registrations', 'SELECT') as has_select`,
    );
    expect(privRes.rows[0]!.has_select).toBe(false);

    await expect(
      pool.query(
        `insert into starknet.accounts (
          id, owner_uid, business_id, account_class, smart_account_address, stark_public_key,
          asset_contract, gateway_contract, ledger_contract
        ) values ($1, $2, $3, 'PERSONAL', '0xaa01', '0xbb01', $4, '0x1001', '0x1002')`,
        [randomUUID(), 'uid-bad-personal', randomUUID(), CIRCLE_SEPOLIA_USDC.address],
      ),
    ).rejects.toThrow(/starknet_account_isolation/);

    await expect(
      pool.query(
        `insert into starknet.accounts (
          id, owner_uid, business_id, account_class, smart_account_address, stark_public_key,
          asset_contract, gateway_contract, ledger_contract
        ) values ($1, $2, null, 'BUSINESS', '0xaa02', '0xbb02', $3, '0x1001', '0x1002')`,
        [randomUUID(), 'uid-bad-biz', CIRCLE_SEPOLIA_USDC.address],
      ),
    ).rejects.toThrow(/starknet_account_isolation/);
  });

  test('executes full Circle Native USDC deposit, shield, transfer, withdraw, refund/reclaim, and duplicate protection on Postgres 16', async () => {
    const chain = new SimulatedStarknetChain();
    const personalAddr = '0x000000000000000000000000000000000000000000000000000000000000Aa11';
    const businessAddr = '0x000000000000000000000000000000000000000000000000000000000000Bb22';
    const pNorm = normalizeHex(personalAddr);
    const bNorm = normalizeHex(businessAddr);

    chain.accountClasses.set(pNorm, 1);
    chain.accountClasses.set(bNorm, 2);
    chain.starkKeys.set(pNorm, '0x1111');
    chain.starkKeys.set(bNorm, '0x2222');
    chain.admitted.set(pNorm, [true, true, true, false]);
    chain.admitted.set(bNorm, [true, true, true, false]);
    chain.tongoKeys.set(pNorm, ['0x101', '0x102', 1]);
    chain.tongoKeys.set(bNorm, ['0x201', '0x202', 1]);
    chain.balances.set(pNorm, 5_000_000n);
    chain.balances.set(bNorm, 20_000_000n);

    let nowMs = 1_780_000_000_000;
    const clock = () => new Date(nowMs);
    const store = new PgStarknetStore(pool);
    const accounts = new StarknetAccountService(store, chain, CONFIG, clock);
    const orchestrator = new StarknetPaymentOrchestrator(store, CONFIG, clock);
    const relayer = new StarknetRelayerService(store, chain, CONFIG, 'worker-pg-1', clock);
    const reconciler = new StarknetReconciler(store, chain, accounts, CONFIG, clock);

    const personal = await accounts.registerAccount({
      ownerUid: 'user-p3-1',
      accountClass: 'PERSONAL',
      smartAccountAddress: personalAddr,
      starkPublicKey: '0x1111',
    });
    const business = await accounts.registerAccount({
      ownerUid: 'user-p3-1',
      businessId: await realBusiness(pool),
      accountClass: 'BUSINESS',
      smartAccountAddress: businessAddr,
      starkPublicKey: '0x2222',
    });
    expect(personal.accountClass).toBe('PERSONAL');
    expect(business.accountClass).toBe('BUSINESS');
    expect(personal.smartAccountAddress).toBe(pNorm);

    const fakeToken = await orchestrator.ingestDepositEvent({
      assetContract: '0xdeadbeef',
      recipientAccountAddress: personalAddr,
      senderAddress: '0x9999',
      amountUnits: 5_000_000n,
      sourceTxHash: '0xABCDEF01',
      sourceEventIndex: 0,
      sourceBlockNumber: 19_999_990,
      shieldingMode: 'DIRECT_GATEWAY',
    });
    expect(fakeToken.deposit.status).toBe('REJECTED_ASSET');

    const dep1 = await orchestrator.ingestDepositEvent({
      assetContract: '0x0512feAc6339Ff7889822cb5aA2a86C848e9D392bB0E3E237C008674feeD8343',
      recipientAccountAddress: personalAddr,
      senderAddress: '0x7777',
      amountUnits: 5_000_000n,
      sourceTxHash: '0xDEADBEEF11',
      sourceEventIndex: 3,
      sourceBlockNumber: 19_999_995,
      shieldingMode: 'DIRECT_GATEWAY',
    });
    expect(dep1.duplicate).toBe(false);
    expect(dep1.deposit.tongoUnits).toBe(5000n);

    const dep1Dup = await orchestrator.ingestDepositEvent({
      assetContract: CIRCLE_SEPOLIA_USDC.address,
      recipientAccountAddress: personalAddr,
      senderAddress: '0x7777',
      amountUnits: 5_000_000n,
      sourceTxHash: '0xdeadbeef11',
      sourceEventIndex: 3,
      sourceBlockNumber: 19_999_995,
      shieldingMode: 'DIRECT_GATEWAY',
    });
    expect(dep1Dup.duplicate).toBe(true);
    expect(dep1Dup.deposit.id).toBe(dep1.deposit.id);

    const shieldOp = await orchestrator.queueDirectShielding({
      depositId: dep1.deposit.id,
      idempotencyKey: 'shield-usdc-1',
    });
    const shieldOpDup = await orchestrator.queueDirectShielding({
      depositId: dep1.deposit.id,
      idempotencyKey: 'shield-usdc-1',
    });
    expect(shieldOp.created).toBe(true);
    expect(shieldOpDup.created).toBe(false);
    expect(shieldOpDup.operation.id).toBe(shieldOp.operation.id);

    const sub1 = await relayer.processBatch(10);
    expect(sub1.submitted).toBe(1);
    const opSubmitted = await store.getOperationById(shieldOp.operation.id);
    expect(opSubmitted?.status).toBe('SUBMITTED');

    const pendingRecon = await reconciler.reconcileSubmittedOperations(10);
    expect(pendingRecon.pending).toBe(1);
    expect(pendingRecon.confirmed).toBe(0);

    chain.vaultBalance = 5_000_000n;
    chain.ledgerBacking = 5_000_000n;
    chain.balances.set(pNorm, 0n);
    chain.receipts.set(opSubmitted!.txHash!, {
      transactionHash: opSubmitted!.txHash!,
      blockNumber: 20_000_001,
      finalityStatus: 'ACCEPTED_ON_L2',
      executionStatus: 'SUCCEEDED',
      events: [
        {
          fromAddress: CONFIG.gatewayAddress,
          keys: [EVENT_KEYS.PublicToConfidential],
          data: [pNorm],
        },
      ],
    });

    const conf1 = await reconciler.reconcileSubmittedOperations(10);
    expect(conf1.confirmed).toBe(1);
    expect((await store.getDepositById(dep1.deposit.id))?.status).toBe('SHIELDED');
    expect((await store.getAccountById(personal.id))?.publicBalanceUnits).toBe(0n);

    const xferOp = await orchestrator.enqueueConfidentialTransfer({
      accountId: personal.id,
      idempotencyKey: 'xfer-usdc-1',
      gatewayPayload: ['0x1', '0x2', '0x3', '0x4'],
    });
    const withdrawOp = await orchestrator.enqueueConfidentialWithdrawal({
      accountId: personal.id,
      idempotencyKey: 'withdraw-usdc-1',
      amountUnits: 2_000_000n,
      destinationAddress: pNorm,
      fullExit: false,
      gatewayPayload: ['0x1', '0x2', '0x3', '0x4'],
    });
    const refundOp = await orchestrator.enqueueOperation({
      accountId: personal.id,
      idempotencyKey: 'pool-refund-1',
      operationType: 'SHIELDED_POOL_REFUND',
      publicAmountUnits: 1_000_000n,
      destinationAddress: pNorm,
      outsideNonce: null,
      callPayload: [
        { contractAddress: CONFIG.shieldedPoolAddress!, entrypoint: 'refund', calldata: ['0x1', '0x2', '0x0'] },
      ],
    });
    const reclaimOp = await orchestrator.enqueueOperation({
      accountId: business.id,
      idempotencyKey: 'pool-reclaim-1',
      operationType: 'SHIELDED_POOL_RECLAIM',
      publicAmountUnits: 1_000_000n,
      destinationAddress: bNorm,
      outsideNonce: null,
      callPayload: [
        { contractAddress: CONFIG.shieldedPoolAddress!, entrypoint: 'reclaim', calldata: ['0x1', '0x3', '0x0'] },
      ],
    });

    const subBatch = await relayer.processBatch(10);
    expect(subBatch.submitted).toBe(4);

    const pairs: Array<[string, string, string]> = [
      [xferOp.operation.id, CONFIG.gatewayAddress, EVENT_KEYS.ConfidentialTransferRouted],
      [withdrawOp.operation.id, CONFIG.gatewayAddress, EVENT_KEYS.ConfidentialToPublic],
      [refundOp.operation.id, CONFIG.shieldedPoolAddress!, EVENT_KEYS.Refunded],
      [reclaimOp.operation.id, CONFIG.shieldedPoolAddress!, EVENT_KEYS.Reclaimed],
    ];
    for (const [id, emitter, key] of pairs) {
      const row = await store.getOperationById(id);
      chain.receipts.set(row!.txHash!, {
        transactionHash: row!.txHash!,
        blockNumber: 20_000_002,
        finalityStatus: 'ACCEPTED_ON_L2',
        executionStatus: 'SUCCEEDED',
        events: [
          {
            fromAddress: emitter,
            keys: [key],
            data: [],
          },
        ],
      });
    }

    const confBatch = await reconciler.reconcileSubmittedOperations(10);
    expect(confBatch.confirmed).toBe(4);

    const recon = await reconciler.reconcileTreasuryAndBypass();
    expect(recon.healthy).toBe(true);
    expect(recon.anomalies).toEqual([]);
    const latest = await store.getLatestTreasuryReconciliation();
    expect(latest?.id).toBe(recon.id);
    expect(latest?.ledgerGatewayLocked).toBe(true);
  });

  test('verifies concurrent SKIP LOCKED leasing, transient retries, crash recovery across process restart, and cursor monotonicity', async () => {
    const chain = new SimulatedStarknetChain();
    const acctAddr = '0xaa99';
    chain.accountClasses.set(acctAddr, 1);
    chain.starkKeys.set(acctAddr, '0x9991');
    chain.admitted.set(acctAddr, [true, true, true, false]);
    chain.tongoKeys.set(acctAddr, ['0x901', '0x902', 1]);

    let nowMs = 1_780_001_000_000;
    const clock = () => new Date(nowMs);
    const store1 = new PgStarknetStore(pool);
    const accounts1 = new StarknetAccountService(store1, chain, CONFIG, clock);
    const orchestrator1 = new StarknetPaymentOrchestrator(store1, CONFIG, clock);

    const acct = await accounts1.registerAccount({
      ownerUid: 'user-restart-1',
      accountClass: 'PERSONAL',
      smartAccountAddress: acctAddr,
      starkPublicKey: '0x9991',
    });

    for (let i = 0; i < 4; i += 1) {
      await orchestrator1.enqueueConfidentialTransfer({
        accountId: acct.id,
        idempotencyKey: `concurrent-${i}`,
        gatewayPayload: ['0x1', '0x2', '0x3', '0x' + (i + 1).toString(16)],
      });
    }

    const poolA = new Pool({ connectionString: PG_URL });
    const poolB = new Pool({ connectionString: PG_URL });
    try {
      const wA = new StarknetRelayerService(new PgStarknetStore(poolA), chain, CONFIG, 'worker-A', clock);
      const wB = new StarknetRelayerService(new PgStarknetStore(poolB), chain, CONFIG, 'worker-B', clock);
      const [resA, resB] = await Promise.all([wA.processBatch(2), wB.processBatch(2)]);
      expect(resA.claimed + resB.claimed).toBe(4);
      expect(resA.submitted + resB.submitted).toBe(4);
      expect(chain.submitCalls).toBe(4);
    } finally {
      await poolA.end();
      await poolB.end();
    }

    const depCrash = await orchestrator1.ingestDepositEvent({
      assetContract: CIRCLE_SEPOLIA_USDC.address,
      recipientAccountAddress: acctAddr,
      senderAddress: '0x7777',
      amountUnits: 3_000_000n,
      sourceTxHash: '0xfeedface01',
      sourceEventIndex: 0,
      sourceBlockNumber: 20_000_005,
      shieldingMode: 'DIRECT_GATEWAY',
    });
    const opCrash = await orchestrator1.queueDirectShielding({
      depositId: depCrash.deposit.id,
      idempotencyKey: 'crash-mid-submit',
    });

    const leased = await store1.claimDueOperations('worker-crashed', clock(), 10, 60_000);
    expect(leased.map((o) => o.id)).toContain(opCrash.operation.id);
    chain.settledOps.add(`${acctAddr}:${opCrash.operation.onchainOpId}`);

    const submitsBeforeRestart = chain.submitCalls;
    nowMs += 65_000;

    const restartPool = new Pool({ connectionString: PG_URL });
    try {
      const restartStore = new PgStarknetStore(restartPool);
      const restartRelayer = new StarknetRelayerService(restartStore, chain, CONFIG, 'worker-restarted', clock);
      const recovered = await restartRelayer.processBatch(10, 60_000);
      expect(recovered.alreadySettled).toBe(1);
      expect(recovered.submitted).toBe(0);
      expect(chain.submitCalls).toBe(submitsBeforeRestart);

      const opAfter = await restartStore.getOperationById(opCrash.operation.id);
      const depAfter = await restartStore.getDepositById(depCrash.deposit.id);
      expect(opAfter?.status).toBe('CONFIRMED');
      expect(opAfter?.onchainOpSettled).toBe(true);
      expect(depAfter?.status).toBe('SHIELDED');

      const retryOp = await new StarknetPaymentOrchestrator(restartStore, CONFIG, clock).enqueueConfidentialRollover({
        accountId: acct.id,
        idempotencyKey: 'retry-then-succeed',
        gatewayPayload: ['0x1', '0x2', '0x3', '0x4'],
      });
      chain.failNextSubmits = 1;
      const attempt1 = await restartRelayer.processBatch(10);
      expect(attempt1.deferred).toBe(1);
      const failedRow = await restartStore.getOperationById(retryOp.operation.id);
      expect(failedRow?.status).toBe('FAILED_RETRYABLE');
      expect(failedRow?.attemptCount).toBe(1);

      nowMs += 10_000;
      const attempt2 = await restartRelayer.processBatch(10);
      expect(attempt2.submitted).toBe(1);
      expect((await restartStore.getOperationById(retryOp.operation.id))?.attemptCount).toBe(2);

      await restartStore.setCursor(CONFIG.ledgerAddress, 20_000_050, clock());
      await restartStore.setCursor(CONFIG.ledgerAddress, 20_000_010, clock());
      expect(await restartStore.getCursor(CONFIG.ledgerAddress)).toBe(20_000_050);

      const compliance = new StarknetComplianceService(restartStore, chain, CONFIG, clock);
      chain.receipts.set('0x777701', {
        transactionHash: '0x777701',
        blockNumber: 20_000_060,
        finalityStatus: 'ACCEPTED_ON_L2',
        executionStatus: 'SUCCEEDED',
        events: [
          {
            fromAddress: CONFIG.complianceRegistryAddress,
            keys: [EVENT_KEYS.DisclosureGranted],
            data: [],
          },
        ],
      });
      chain.validDisclosures.add(`0x1:${acctAddr}:0x5555`);
      const grant = await compliance.confirmDisclosureGrant({
        accountId: acct.id,
        grantId: '0x1',
        reviewerAddress: '0x5555',
        purposeTag: 'SUPPORT',
        scopeHash: '0x4444',
        incomingOnly: true,
        expiresAt: new Date(nowMs + 3 * 86_400 * 1000),
        txHash: '0x777701',
      });
      expect(grant.onchainConfirmed).toBe(true);
    } finally {
      await restartPool.end();
    }
  });
});
