import { RelayerOutOfGas } from '../src/signer';
import {
  CIRCLE_SEPOLIA_USDC,
  EVENT_KEYS,
  MemoryStarknetStore,
  STARKNET_SEPOLIA_CHAIN_ID,
  StarknetAccountService,
  StarknetComplianceService,
  StarknetPaymentOrchestrator,
  StarknetReconciler,
  StarknetRelayerService,
  hexEquals,
  normalizeHex,
  splitU256,
  verifyOnChainAssetAndLedger,
  type StarknetCallPayload,
  type StarknetChainClient,
  type StarknetDeploymentConfig,
  type StarknetEmittedEvent,
  type StarknetTxReceipt,
} from '../src';

class MockStarknetChain implements StarknetChainClient {
  chainId = STARKNET_SEPOLIA_CHAIN_ID;
  blockNumber = 19820000;
  decimals = 6;
  pauseMask = 0;
  ledgerLocked = true;
  ledgerOwner: string;
  gatewayBalance = 0n;
  gatewayAllowance = 0n;
  vaultBalance = 0n;
  ledgerBacking = 0n;
  poolBalance = 0n;
  poolPending = 0n;
  balances = new Map<string, bigint>();
  accountClasses = new Map<string, number>();
  gatewayStatus = new Map<
    string,
    { cls: number; canFund: boolean; canRec: boolean; frozen: boolean; reg: boolean; nonce: number }
  >();
  accountKeys = new Map<string, { x: string; y: string }>();
  tongoNonces = new Map<string, number>();
  personalState = new Map<
    string,
    {
      pk: string;
      passEnabled: boolean;
      passX: bigint;
      passY: bigint;
      guardian: string;
      delay: number;
      pendingPk: string;
      eta: number;
      exp: number;
      gw: string;
      ledger: string;
    }
  >();
  settledOps = new Set<string>();
  usedOutsideNonces = new Set<string>();
  validDisclosures = new Set<string>();
  receipts = new Map<string, StarknetTxReceipt>();
  emittedEvents: StarknetEmittedEvent[] = [];
  submitFailureRemaining = 0;
  outOfGas = false;
  submittedCount = 0;

  constructor(private readonly cfg: StarknetDeploymentConfig) {
    this.ledgerOwner = normalizeHex(cfg.gatewayAddress);
  }

  async getChainId(): Promise<string> {
    return this.chainId;
  }

  async getBlockNumber(): Promise<number> {
    return this.blockNumber;
  }

  async callContract(contractAddress: string, entrypoint: string, calldata: string[]): Promise<string[]> {
    const addr = normalizeHex(contractAddress);
    if (entrypoint === 'decimals') return ['0x' + this.decimals.toString(16)];
    if (entrypoint === 'balance_of') {
      const target = normalizeHex(calldata[0]!);
      let v = this.balances.get(target) ?? 0n;
      if (hexEquals(target, this.cfg.gatewayAddress)) v = this.gatewayBalance;
      if (hexEquals(target, this.cfg.vaultAddress)) v = this.vaultBalance;
      if (this.cfg.shieldedPoolAddress && hexEquals(target, this.cfg.shieldedPoolAddress)) v = this.poolBalance;
      return splitU256(v);
    }
    if (entrypoint === 'allowance') {
      return splitU256(this.gatewayAllowance);
    }
    if (entrypoint === 'config') {
      return [
        normalizeHex(this.cfg.asset.address),
        normalizeHex(this.cfg.ledgerAddress),
        normalizeHex(this.cfg.vaultAddress),
        ...splitU256(this.cfg.asset.tongoRate),
      ];
    }
    if (entrypoint === 'get_owner') return [this.ledgerOwner];
    if (entrypoint === 'ERC20') return [normalizeHex(this.cfg.asset.address)];
    if (entrypoint === 'get_vault') return [normalizeHex(this.cfg.vaultAddress)];
    if (entrypoint === 'get_rate') return splitU256(this.cfg.asset.tongoRate);
    if (entrypoint === 'is_gateway_locked') return [this.ledgerLocked ? '0x1' : '0x0'];
    if (entrypoint === 'get_ledger_backing') return splitU256(this.ledgerBacking);
    if (entrypoint === 'details') return ['0x0', '0x0', '0x0', '0x0', '0x0', '0x0', ...splitU256(this.poolPending)];
    if (entrypoint === 'get_pause_mask') return ['0x' + this.pauseMask.toString(16)];
    if (entrypoint === 'account_class') return ['0x' + (this.accountClasses.get(addr) ?? 0).toString(16)];
    if (entrypoint === 'get_account_status') {
      const st = this.gatewayStatus.get(normalizeHex(calldata[0]!)) ?? {
        cls: 0,
        canFund: false,
        canRec: false,
        frozen: false,
        reg: false,
        nonce: 0,
      };
      return [
        '0x' + st.cls.toString(16),
        st.canFund ? '0x1' : '0x0',
        st.canRec ? '0x1' : '0x0',
        st.frozen ? '0x1' : '0x0',
        st.reg ? '0x1' : '0x0',
        '0x' + st.nonce.toString(16),
      ];
    }
    if (entrypoint === 'get_account_key') {
      const k = this.accountKeys.get(normalizeHex(calldata[0]!)) ?? { x: '0x0', y: '0x0' };
      return [k.x, k.y];
    }
    if (entrypoint === 'get_nonce') {
      const key = `${normalizeHex(calldata[0]!)}:${normalizeHex(calldata[1]!)}`;
      return ['0x' + (this.tongoNonces.get(key) ?? 0).toString(16)];
    }
    if (entrypoint === 'is_op_settled') {
      const key = `${normalizeHex(calldata[0]!)}:${normalizeHex(calldata[1]!)}`;
      return [this.settledOps.has(key) ? '0x1' : '0x0'];
    }
    if (entrypoint === 'is_outside_nonce_used') {
      return [this.usedOutsideNonces.has(`${addr}:${normalizeHex(calldata[0]!)}`) ? '0x1' : '0x0'];
    }
    if (entrypoint === 'get_public_key') return [this.personalState.get(addr)?.pk ?? '0x0'];
    if (entrypoint === 'get_passkey') {
      const p = this.personalState.get(addr);
      if (!p) return ['0x0', '0x0', '0x0', '0x0', '0x0'];
      return [p.passEnabled ? '0x1' : '0x0', ...splitU256(p.passX), ...splitU256(p.passY)];
    }
    if (entrypoint === 'get_recovery_state') {
      const p = this.personalState.get(addr);
      if (!p) return ['0x0', '0x0', '0x0', '0x0', '0x0'];
      return [
        p.guardian,
        '0x' + p.delay.toString(16),
        p.pendingPk,
        '0x' + p.eta.toString(16),
        '0x' + p.exp.toString(16),
      ];
    }
    if (entrypoint === 'get_policy') {
      const p = this.personalState.get(addr);
      return [p?.gw ?? '0x0', p?.ledger ?? '0x0'];
    }
    if (entrypoint === 'is_disclosure_valid') {
      const key = calldata.map(normalizeHex).join(':');
      return [this.validDisclosures.has(key) ? '0x1' : '0x0'];
    }
    throw new Error(`Unhandled mock entrypoint ${entrypoint}`);
  }

  async getTransactionReceipt(txHash: string): Promise<StarknetTxReceipt | null> {
    return this.receipts.get(normalizeHex(txHash)) ?? null;
  }

  async getEvents(filter: {
    address: string;
    fromBlock: number;
    toBlock: number | 'latest';
  }): Promise<StarknetEmittedEvent[]> {
    const hi = filter.toBlock === 'latest' ? this.blockNumber : filter.toBlock;
    return this.emittedEvents.filter(
      (e) =>
        hexEquals(e.fromAddress, filter.address) &&
        e.blockNumber >= filter.fromBlock &&
        e.blockNumber <= hi,
    );
  }

  async submitRelayedCalls(input: {
    actorAddress: string;
    calls: StarknetCallPayload[];
    opId: string;
    outsideNonce: string | null;
  }): Promise<{ txHash: string }> {
    if (this.submitFailureRemaining > 0) {
      this.submitFailureRemaining -= 1;
      if (this.outOfGas) throw new RelayerOutOfGas();
      throw new Error('transient rpc error');
    }
    this.submittedCount += 1;
    const txHash = '0x' + (0xabc000 + this.submittedCount).toString(16);
    const _ = input;
    return { txHash };
  }
}

function makeConfig(): StarknetDeploymentConfig {
  return {
    chainId: STARKNET_SEPOLIA_CHAIN_ID,
    rpcUrl: 'https://starknet-sepolia-rpc.publicnode.com',
    asset: CIRCLE_SEPOLIA_USDC,
    gatewayAddress: '0x1111',
    ledgerAddress: '0x2222',
    vaultAddress: '0x3333',
    shieldedPoolAddress: '0x4444',
    complianceRegistryAddress: '0x5555',
    personalAccountClassHash: '0x6666',
    businessAccountClassHash: '0x7777',
    requireLockedLedger: true,
  };
}

function seedPersonal(chain: MockStarknetChain, cfg: StarknetDeploymentConfig, addr: string) {
  const norm = normalizeHex(addr);
  chain.accountClasses.set(norm, 1);
  chain.gatewayStatus.set(norm, {
    cls: 1,
    canFund: true,
    canRec: true,
    frozen: false,
    reg: true,
    nonce: 1,
  });
  chain.accountKeys.set(norm, { x: '0x1234', y: '0x5678' });
  chain.balances.set(norm, 50_000_000n);
  chain.personalState.set(norm, {
    pk: '0xaaa1',
    passEnabled: true,
    passX: 111n,
    passY: 222n,
    guardian: '0x9999',
    delay: 300,
    pendingPk: '0x0',
    eta: 0,
    exp: 0,
    gw: normalizeHex(cfg.gatewayAddress),
    ledger: normalizeHex(cfg.ledgerAddress),
  });
}

function seedBusiness(chain: MockStarknetChain, addr: string) {
  const norm = normalizeHex(addr);
  chain.accountClasses.set(norm, 2);
  chain.gatewayStatus.set(norm, {
    cls: 2,
    canFund: true,
    canRec: true,
    frozen: false,
    reg: true,
    nonce: 1,
  });
  chain.accountKeys.set(norm, { x: '0x9988', y: '0x7766' });
  chain.balances.set(norm, 200_000_000n);
}

describe('Starknet backend integration', () => {
  test('verifies Circle Native USDC asset, decimals, rate, and locked ledger config', async () => {
    const cfg = makeConfig();
    const chain = new MockStarknetChain(cfg);
    const okRes = await verifyOnChainAssetAndLedger(chain, cfg);
    expect(okRes.ok).toBe(true);
    expect(okRes.decimals).toBe(6);
    expect(okRes.rate).toBe(1000n);
    expect(okRes.ledgerLocked).toBe(true);

    chain.ledgerLocked = false;
    const unlockedRes = await verifyOnChainAssetAndLedger(chain, cfg);
    expect(unlockedRes.ok).toBe(false);
    expect(unlockedRes.errors).toContain('Ledger gateway lock not active');

    chain.ledgerLocked = true;
    chain.decimals = 18;
    const badDec = await verifyOnChainAssetAndLedger(chain, cfg);
    expect(badDec.ok).toBe(false);
    expect(badDec.errors).toContain('Token decimals mismatch');
  });

  test('enforces Personal vs Business account isolation and key recovery without duplicating accounts', async () => {
    const cfg = makeConfig();
    const chain = new MockStarknetChain(cfg);
    const store = new MemoryStarknetStore();
    let clock = new Date('2026-12-18T10:00:00Z');
    const accounts = new StarknetAccountService(store, chain, cfg, () => clock);

    seedPersonal(chain, cfg, '0xa001');
    seedBusiness(chain, '0xb001');

    await expect(
      accounts.registerAccount({
        ownerUid: 'user-1',
        accountClass: 'PERSONAL',
        businessId: 'biz-uuid-1',
        smartAccountAddress: '0xa001',
        starkPublicKey: '0xaaa1',
      }),
    ).rejects.toThrow('Personal account cannot link business');

    await expect(
      accounts.registerAccount({
        ownerUid: 'user-1',
        accountClass: 'BUSINESS',
        businessId: 'biz-uuid-1',
        smartAccountAddress: '0xa001',
        starkPublicKey: '0xaaa1',
      }),
    ).rejects.toThrow('Account class mismatch');

    const personal = await accounts.registerAccount({
      ownerUid: 'user-1',
      accountClass: 'PERSONAL',
      smartAccountAddress: '0xa001',
      starkPublicKey: '0xaaa1',
      passkey: { x: '0x6f', y: '0xde', rpIdHash: '0x4996' },
      guardianAddress: '0x9999',
      recoveryDelaySec: 300,
    });
    const business = await accounts.registerAccount({
      ownerUid: 'user-1',
      accountClass: 'BUSINESS',
      businessId: 'biz-uuid-1',
      smartAccountAddress: '0xb001',
      starkPublicKey: '0xbbb1',
    });
    expect(personal.accountClass).toBe('PERSONAL');
    expect(business.accountClass).toBe('BUSINESS');

    const ps = chain.personalState.get('0xa001')!;
    ps.pendingPk = '0xaaa2';
    ps.eta = Math.floor(clock.getTime() / 1000) + 300;
    ps.exp = ps.eta + 604800;
    const pendingSync = await accounts.syncAccountFromChain(personal.id, '0xfeed1');
    expect(pendingSync.status).toBe('RECOVERY_PENDING');

    ps.pk = '0xaaa2';
    ps.pendingPk = '0x0';
    ps.eta = 0;
    ps.exp = 0;
    ps.passEnabled = false;
    ps.passX = 0n;
    ps.passY = 0n;
    clock = new Date('2026-12-18T10:10:00Z');
    const recovered = await accounts.syncAccountFromChain(personal.id, '0xfeed2');
    expect(recovered.id).toBe(personal.id);
    expect(recovered.smartAccountAddress).toBe(personal.smartAccountAddress);
    expect(recovered.starkPublicKey).toBe('0xaaa2');
    expect(recovered.tongoPubX).toBe('0x1234');
    expect(recovered.passkeyEnabled).toBe(false);

    const history = await store.listKeyLifecycle(personal.id);
    expect(history.map((h) => h.action)).toContain('RECOVERY_INITIATED');
    expect(history.map((h) => h.action)).toContain('RECOVERY_FINALIZED');
    expect(history.map((h) => h.action)).toContain('PASSKEY_REVOKED');
    expect((await store.listAccountsByOwner('user-1', 'PERSONAL')).length).toBe(1);
  });

  test('rejects malicious tokens, deduplicates deposits, and never confirms before on-chain receipt + event', async () => {
    const cfg = makeConfig();
    const chain = new MockStarknetChain(cfg);
    const store = new MemoryStarknetStore();
    let clock = new Date('2026-12-18T11:00:00Z');
    const accounts = new StarknetAccountService(store, chain, cfg, () => clock);
    const orchestrator = new StarknetPaymentOrchestrator(store, cfg, () => clock);
    const relayer = new StarknetRelayerService(store, chain, cfg, 'worker-1', () => clock);
    const reconciler = new StarknetReconciler(store, chain, accounts, cfg, () => clock);

    seedPersonal(chain, cfg, '0xa001');
    const personal = await accounts.registerAccount({
      ownerUid: 'user-1',
      accountClass: 'PERSONAL',
      smartAccountAddress: '0xa001',
      starkPublicKey: '0xaaa1',
    });

    const badTokenDep = await orchestrator.ingestDepositEvent({
      assetContract: '0xdeadbeef',
      recipientAccountAddress: '0xa001',
      senderAddress: '0xf1',
      amountUnits: 5_000_000n,
      sourceTxHash: '0x1001',
      sourceEventIndex: 0,
      sourceBlockNumber: 19820001,
      shieldingMode: 'DIRECT_GATEWAY',
    });
    expect(badTokenDep.deposit.status).toBe('REJECTED_ASSET');
    await expect(
      orchestrator.queueDirectShielding({ depositId: badTokenDep.deposit.id, idempotencyKey: 'shield-bad' }),
    ).rejects.toThrow('Deposit rejected');

    const goodDep = await orchestrator.ingestDepositEvent({
      assetContract: CIRCLE_SEPOLIA_USDC.address,
      recipientAccountAddress: '0xa001',
      senderAddress: '0xf2',
      amountUnits: 10_000_000n,
      sourceTxHash: '0x1002',
      sourceEventIndex: 0,
      sourceBlockNumber: 19820002,
      shieldingMode: 'DIRECT_GATEWAY',
    });
    expect(goodDep.duplicate).toBe(false);
    expect(goodDep.deposit.tongoUnits).toBe(10_000n);

    const dupDep = await orchestrator.ingestDepositEvent({
      assetContract: CIRCLE_SEPOLIA_USDC.address,
      recipientAccountAddress: '0xa001',
      senderAddress: '0xf2',
      amountUnits: 10_000_000n,
      sourceTxHash: '0x1002',
      sourceEventIndex: 0,
      sourceBlockNumber: 19820002,
      shieldingMode: 'DIRECT_GATEWAY',
    });
    expect(dupDep.duplicate).toBe(true);
    expect(dupDep.deposit.id).toBe(goodDep.deposit.id);

    const [q1, q2] = await Promise.all([
      orchestrator.queueDirectShielding({ depositId: goodDep.deposit.id, idempotencyKey: 'shield-1002' }),
      orchestrator.queueDirectShielding({ depositId: goodDep.deposit.id, idempotencyKey: 'shield-1002' }),
    ]);
    expect(q1.operation.id).toBe(q2.operation.id);

    const batch = await relayer.processBatch(10);
    expect(batch.submitted).toBe(1);
    const submittedOp = (await store.getOperationById(q1.operation.id))!;
    expect(submittedOp.status).toBe('SUBMITTED');
    expect(submittedOp.txHash).toBeTruthy();

    chain.receipts.set(submittedOp.txHash!, {
      transactionHash: submittedOp.txHash!,
      blockNumber: null,
      finalityStatus: 'RECEIVED',
      executionStatus: 'SUCCEEDED',
      events: [],
    });
    const rPending = await reconciler.reconcileSubmittedOperations();
    expect(rPending.pending).toBe(1);
    expect((await store.getOperationById(q1.operation.id))!.status).toBe('SUBMITTED');
    expect((await store.getDepositById(goodDep.deposit.id))!.status).toBe('SHIELDING_QUEUED');

    chain.receipts.set(submittedOp.txHash!, {
      transactionHash: submittedOp.txHash!,
      blockNumber: 19820005,
      finalityStatus: 'ACCEPTED_ON_L2',
      executionStatus: 'SUCCEEDED',
      events: [{ fromAddress: cfg.gatewayAddress, keys: [EVENT_KEYS.PublicToConfidential], data: [] }],
    });
    chain.settledOps.add(`${personal.smartAccountAddress}:${submittedOp.onchainOpId}`);
    chain.balances.set('0xa001', 40_000_000n);
    chain.vaultBalance = 10_000_000n;
    chain.ledgerBacking = 10_000_000n;

    const rConfirmed = await reconciler.reconcileSubmittedOperations();
    expect(rConfirmed.confirmed).toBe(1);
    expect((await store.getOperationById(q1.operation.id))!.status).toBe('CONFIRMED');
    expect((await store.getOperationById(q1.operation.id))!.onchainOpSettled).toBe(true);
    expect((await store.getDepositById(goodDep.deposit.id))!.status).toBe('SHIELDED');
    expect((await store.getAccountById(personal.id))!.publicBalanceUnits).toBe(40_000_000n);
  });

  test('handles concurrent workers, transient failures, pause deferral, direct-ledger blocking, and bypass alerts', async () => {
    const cfg = makeConfig();
    const chain = new MockStarknetChain(cfg);
    const store = new MemoryStarknetStore();
    let clock = new Date('2026-12-18T12:00:00Z');
    const accounts = new StarknetAccountService(store, chain, cfg, () => clock);
    const orchestrator = new StarknetPaymentOrchestrator(store, cfg, () => clock);
    const relayerA = new StarknetRelayerService(store, chain, cfg, 'worker-A', () => clock);
    const relayerB = new StarknetRelayerService(store, chain, cfg, 'worker-B', () => clock);
    const reconciler = new StarknetReconciler(store, chain, accounts, cfg, () => clock);

    seedPersonal(chain, cfg, '0xa001');
    const personal = await accounts.registerAccount({
      ownerUid: 'user-1',
      accountClass: 'PERSONAL',
      smartAccountAddress: '0xa001',
      starkPublicKey: '0xaaa1',
    });

    await expect(
      orchestrator.enqueueOperation({
        accountId: personal.id,
        idempotencyKey: 'direct-bypass-attempt',
        operationType: 'CONFIDENTIAL_TRANSFER',
        publicAmountUnits: null,
        destinationAddress: null,
        callPayload: [{ contractAddress: cfg.ledgerAddress, entrypoint: 'transfer', calldata: ['0x1'] }],
        outsideNonce: null,
      }),
    ).rejects.toThrow('Direct ledger call blocked');

    const { operation: op1 } = await orchestrator.enqueueConfidentialTransfer({
      accountId: personal.id,
      idempotencyKey: 'tx-conf-1',
      gatewayPayload: ['0x1234', '0x5678', '0x9988', '0x7766'],
    });
    const { operation: op2 } = await orchestrator.enqueueConfidentialWithdrawal({
      accountId: personal.id,
      idempotencyKey: 'tx-wd-1',
      destinationAddress: '0xc009',
      amountUnits: 2_000_000n,
      fullExit: false,
      gatewayPayload: ['0x1234', '0x5678', '0xc009', '0x7d0'],
    });

    chain.pauseMask = 4;
    const [bA, bB] = await Promise.all([relayerA.processBatch(1), relayerB.processBatch(1)]);
    expect(bA.claimed + bB.claimed).toBe(2);
    expect((await store.getOperationById(op1.id))!.status).toBe('SUBMITTED');
    expect((await store.getOperationById(op2.id))!.status).toBe('FAILED_RETRYABLE');
    expect((await store.getOperationById(op2.id))!.errorCode).toBe('GATEWAY_PAUSED');

    chain.pauseMask = 0;
    chain.outOfGas = true;
    chain.submitFailureRemaining = 8;
    for (let i = 0; i < 8; i++) {
      clock = new Date(clock.getTime() + 35_000);
      expect((await relayerA.processBatch(10)).deferred).toBe(1);
    }
    expect(await store.getOperationById(op2.id)).toMatchObject({ status: 'FAILED_RETRYABLE', errorCode: 'RELAYER_OUT_OF_GAS', attemptCount: 0 });
    chain.outOfGas = false;
    chain.submitFailureRemaining = 1;
    clock = new Date(clock.getTime() + 35_000);
    const retry1 = await relayerA.processBatch(10);
    expect(retry1.deferred).toBe(1);
    expect((await store.getOperationById(op2.id))!.errorCode).toBe('SUBMIT_TRANSIENT');

    clock = new Date(clock.getTime() + 10_000);
    const retry2 = await relayerA.processBatch(10);
    expect(retry2.submitted).toBe(1);

    const healthy = await reconciler.reconcileTreasuryAndBypass();
    expect(healthy.healthy).toBe(true);
    expect(healthy.directBypassEventsFound).toBe(0);

    chain.blockNumber += 2;
    chain.emittedEvents.push({
      transactionHash: '0xbad999',
      blockNumber: chain.blockNumber,
      fromAddress: cfg.ledgerAddress,
      keys: [EVENT_KEYS.OutsideFundEvent],
      data: [],
      eventIndex: 0,
    });
    chain.receipts.set('0xbad999', {
      transactionHash: '0xbad999',
      blockNumber: chain.blockNumber,
      finalityStatus: 'ACCEPTED_ON_L2',
      executionStatus: 'SUCCEEDED',
      events: [{ fromAddress: cfg.ledgerAddress, keys: [EVENT_KEYS.OutsideFundEvent], data: [] }],
    });
    const bypassAlert = await reconciler.reconcileTreasuryAndBypass();
    expect(bypassAlert.healthy).toBe(false);
    expect(bypassAlert.directBypassEventsFound).toBe(1);
    expect(bypassAlert.anomalies).toContain('DIRECT_LEDGER_BYPASS_DETECTED');
  });

  test('enforces Support 7-day TTL, purpose isolation, and blocks access after revocation or expiry', async () => {
    const cfg = makeConfig();
    const chain = new MockStarknetChain(cfg);
    const store = new MemoryStarknetStore();
    let clock = new Date('2026-12-18T13:00:00Z');
    const accounts = new StarknetAccountService(store, chain, cfg, () => clock);
    const compliance = new StarknetComplianceService(store, chain, cfg, () => clock);

    seedPersonal(chain, cfg, '0xa001');
    const personal = await accounts.registerAccount({
      ownerUid: 'user-1',
      accountClass: 'PERSONAL',
      smartAccountAddress: '0xa001',
      starkPublicKey: '0xaaa1',
    });

    await expect(
      compliance.confirmDisclosureGrant({
        accountId: personal.id,
        grantId: '0x10',
        reviewerAddress: '0x501',
        purposeTag: 'SUPPORT',
        scopeHash: '0xabc',
        incomingOnly: false,
        expiresAt: new Date(clock.getTime() + 10 * 86400 * 1000),
        txHash: '0x7001',
      }),
    ).rejects.toThrow('Disclosure TTL outside allowed limit');

    chain.receipts.set('0x7002', {
      transactionHash: '0x7002',
      blockNumber: 19820010,
      finalityStatus: 'ACCEPTED_ON_L2',
      executionStatus: 'SUCCEEDED',
      events: [{ fromAddress: cfg.complianceRegistryAddress, keys: [EVENT_KEYS.DisclosureGranted], data: [] }],
    });
    const grantKey = ['0x11', '0xa001', '0x501', '0xabc'].map(normalizeHex).join(':');
    chain.validDisclosures.add(grantKey);

    const grant = await compliance.confirmDisclosureGrant({
      accountId: personal.id,
      grantId: '0x11',
      reviewerAddress: '0x501',
      purposeTag: 'SUPPORT',
      scopeHash: '0xabc',
      incomingOnly: true,
      expiresAt: new Date(clock.getTime() + 3 * 86400 * 1000),
      txHash: '0x7002',
    });

    chain.receipts.set('0x7003', {
      transactionHash: '0x7003',
      blockNumber: 19820011,
      finalityStatus: 'ACCEPTED_ON_L2',
      executionStatus: 'SUCCEEDED',
      events: [{ fromAddress: cfg.complianceRegistryAddress, keys: [EVENT_KEYS.ScopedAccessRecorded], data: [] }],
    });
    const access = await compliance.authorizeAndLogScopedAccess({
      ownerAddress: personal.smartAccountAddress,
      grantId: grant.grantId,
      operatorAddress: '0x501',
      operatorRole: 'SUPPORT',
      scopeHash: '0xabc',
      caseIdHash: '0xca5e1',
      onchainEntryId: 1,
      txHash: '0x7003',
    });
    expect(access.onchainEntryId).toBe(1);

    chain.receipts.set('0x7004', {
      transactionHash: '0x7004',
      blockNumber: 19820012,
      finalityStatus: 'ACCEPTED_ON_L2',
      executionStatus: 'SUCCEEDED',
      events: [{ fromAddress: cfg.complianceRegistryAddress, keys: [EVENT_KEYS.DisclosureRevoked], data: [] }],
    });
    chain.validDisclosures.delete(grantKey);
    await compliance.confirmDisclosureRevocation({
      ownerAddress: personal.smartAccountAddress,
      grantId: grant.grantId,
      txHash: '0x7004',
    });

    await expect(
      compliance.authorizeAndLogScopedAccess({
        ownerAddress: personal.smartAccountAddress,
        grantId: grant.grantId,
        operatorAddress: '0x501',
        operatorRole: 'SUPPORT',
        scopeHash: '0xabc',
        caseIdHash: '0xca5e2',
        onchainEntryId: 2,
        txHash: null,
      }),
    ).rejects.toThrow('Disclosure grant revoked or expired');
  });
});
