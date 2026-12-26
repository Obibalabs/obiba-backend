import service from '../dist/index.js';
import { loadStrk20Discovery } from './discovery.mjs';
import { loadStrk20Execution, submitStrk20Allowance } from './execution.mjs';
import { makeStrk20PrivateCompiler } from './compiler.mjs';
import { makeStrk20DiscoveryRpc, makeStrk20Submission } from './rpc.mjs';

const { RpcStarknetClient, Strk20Operations, Strk20Registrations, Strk20SepoliaPool, Strk20SepoliaProver, Strk20SubmissionRecovery,
  resolveStrk20Pool, strk20Felt, strk20GasRequirement, strk20Pool, STRK20_PAYROLL_UID } = service;
const officialPoolStartBlock = 8_271_125;

export async function createStrk20SavingsRuntime(config) {
  const { rpcUrls, workerPool, sdkDirectory, accountClassHash, sessionClassHash = null, resourceBounds, proverEndpoint, proverAuthorize,
    compilerEndpoint, compilerAuthorize, compilerTrustedHosts = [], viewingKey, passkeyApproval, screener = null, fundGas = null, canFundGas = null,
    role = 'full', payroll = null } = config;
  if (role !== 'full' && role !== 'discovery') throw new Error('STRK20 Sepolia access unavailable');
  const proofBlockWaitMs = config.proofBlockWaitMs ?? 180_000;
  const proofBlockPollMs = config.proofBlockPollMs ?? 15_000;
  const settleWaitMs = config.settleWaitMs ?? 120_000;
  const settlePollMs = config.settlePollMs ?? 1_000;
  const pool = config.pool ? strk20Pool(config.pool.address, config.pool.classHash) : resolveStrk20Pool();
  if (screener && strk20Felt(screener.poolAddress) !== pool.address) throw new Error('STRK20 screening unavailable');
  const poolStartBlock = config.poolStartBlock ?? officialPoolStartBlock;
  if (process.versions.node.split('.')[0] !== '24' || config.network !== 'starknet-sepolia' ||
      !Array.isArray(rpcUrls) || rpcUrls.length !== 2 || !workerPool || typeof viewingKey !== 'function' ||
      typeof passkeyApproval !== 'function' || typeof proverAuthorize !== 'function' || typeof compilerAuthorize !== 'function') {
    throw new Error('STRK20 Sepolia access unavailable');
  }
  const operations = new Strk20Operations(workerPool);
  const registrations = new Strk20Registrations(workerPool);
  const peers = rpcUrls.map((url) => new RpcStarknetClient(url));
  const chain = new Strk20SepoliaPool(...peers, pool, undefined, undefined, undefined, sessionClassHash);
  const recovery = new Strk20SubmissionRecovery(...peers, pool);
  const prover = new Strk20SepoliaProver(proverEndpoint, proverAuthorize, pool, fetch);
  const privateCompiler = makeStrk20PrivateCompiler(compilerEndpoint, compilerAuthorize, fetch, pool, compilerTrustedHosts);
  const submission = makeStrk20Submission(...rpcUrls, resourceBounds, pool);
  const noteIndex = config.noteIndex ?? null;
  const [discovery, execute] = await Promise.all([
    loadStrk20Discovery(sdkDirectory, ...rpcUrls.map((url) => makeStrk20DiscoveryRpc(url, pool, noteIndex)), pool),
    role === 'full' ? loadStrk20Execution(sdkDirectory) : null,
  ]);
  const writesRefused = () => { throw new Error('STRK20 runtime is read-only'); };
  async function withViewingKey(accountAddress, use) {
    const bytes = await (payroll && strk20Felt(accountAddress) === strk20Felt(payroll.address) ? payroll.viewingKey() : viewingKey(accountAddress));
    if (!(bytes instanceof Uint8Array) || bytes.length !== 32) throw new Error('STRK20 viewing key unavailable');
    try {
      return await use(bytes);
    } finally {
      bytes.fill(0);
    }
  }
  const discover = (accountAddress, block) => withViewingKey(accountAddress,
    (viewingKeyBytes) => discovery({ accountAddress, viewingKeyBytes, block, poolStartBlock }));
  async function proofBlock(accountId, maximumFee) {
    const floor = await operations.proofFloor(accountId);
    const deadline = Date.now() + proofBlockWaitMs;
    for (;;) {
      const current = await chain.inspectDeployment();
      const at = current.blockNumber - 10;
      if (at > floor) {
        const hash = await peers[0].getBlockHashAt(at);
        if (!hash) throw new Error('STRK20 proof block unavailable');
        return chain.verifyProofBlock(at, hash, maximumFee, current);
      }
      if (Date.now() >= deadline) throw new Error('STRK20 proof block unavailable');
      await new Promise((resolve) => setTimeout(resolve, proofBlockPollMs));
    }
  }
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  async function settleSubmission({ operationId, accountId, uid, maximumFee, transactionHash }) {
    const deadline = Date.now() + settleWaitMs;
    let includedAt = null;
    while (includedAt === null && Date.now() < deadline) {
      await wait(settlePollMs);
      const local = await peers[0].getTransactionReceipt(transactionHash).catch(() => null);
      if (!local || local.blockNumber === null || local.executionStatus !== 'SUCCEEDED') continue;
      await operations.reconcile(operationId, chain, discover).catch(() => undefined);
      const confirmed = await operations.l2ConfirmedAt(operationId).catch(() => null);
      if (confirmed !== null) includedAt = local.blockNumber;
    }
    if (includedAt === null) return false;
    while (Date.now() < deadline) {
      const block = await proofBlock(accountId, maximumFee).catch(() => null);
      if (block !== null && block.number >= includedAt + 10) {
        const refreshed = await operations.refreshNotes(accountId, uid, block, discover).then(() => true, () => false);
        if (refreshed) return true;
      }
      await wait(settlePollMs * 2);
    }
    return false;
  }

  if (role === 'discovery') {
    return {
      role,
      prepare: writesRefused,
      approveAllowance: writesRefused,
      execute: writesRefused,
      register: writesRefused,
      reconcile: writesRefused,
      async refresh(accountId, uid, maximumFee) {
        const block = await proofBlock(accountId, maximumFee);
        await operations.refreshNotes(accountId, uid, block, discover);
      },
    };
  }

  const executing = new Set();
  const payer = (userId) => {
    if (userId !== STRK20_PAYROLL_UID) return null;
    if (!payroll) throw new Error('STRK20 payroll payer unavailable');
    return payroll;
  };
  async function runOperation(operationId, userId) {
    const paying = payer(userId);
    const classHash = paying ? paying.classHash : accountClassHash;
    const { intent, account } = await operations.openExecution(operationId, userId, classHash);
    if (paying && strk20Felt(account.address) !== strk20Felt(paying.address)) throw new Error('STRK20 payroll payer unavailable');
    const block = await proofBlock(intent.accountId, intent.maxPoolFee);
    const result = await withViewingKey(account.address, (viewingKeyBytes) => execute({ operationId, userId, accountClassHash: classHash,
      viewingKeyBytes, proofBlock: block, discovery, poolStartBlock, chain, prover, operations, privateCompiler, submission, pool,
      screener, fundGas: paying ? null : fundGas, authorize: (challenge) => paying ? paying.sign(challenge) : passkeyApproval(userId, challenge),
    }));
    if (result?.transactionHash) {
      void settleSubmission({ operationId, accountId: intent.accountId, uid: intent.uid,
        maximumFee: intent.maxPoolFee, transactionHash: result.transactionHash }).catch(() => undefined);
    }
    return result;
  }

  return {
    role,
    async prepare(intent) {
      const block = await proofBlock(intent.accountId, intent.maxPoolFee);
      if (intent.direction !== 'SHIELD') await operations.refreshNotes(intent.accountId, intent.uid, block, discover);
      return operations.reserve(intent, block);
    },
    approveAllowance: (operationId, userId, asset) => submitStrk20Allowance({
      operationId, userId, accountClassHash, asset, operations, chain, submission, pool,
      authorize: (challenge) => passkeyApproval(userId, challenge),
    }),
    async addReady(accountId, address) {
      const settings = await chain.inspectDeployment();
      if (settings.paused || !settings.screeningKeyConfigured || !settings.auditorKeyConfigured) return false;
      const required = strk20GasRequirement((await submission.bounds(address)).bounds, 12n * 10n ** 18n) + BigInt(settings.poolFeeFri);
      return canFundGas ? canFundGas(accountId, address, required) : chain.holdsGas(address, required);
    },
    async execute(operationId, userId) {
      if (executing.has(operationId)) throw new Error('STRK20 operation already running');
      executing.add(operationId);
      try {
        return await runOperation(operationId, userId);
      } catch (error) {
        await operations.releaseUnsubmitted(operationId).catch(() => undefined);
        throw error;
      } finally {
        executing.delete(operationId);
      }
    },
    async register(accountId, userId, limits) {
      const { id, account } = await registrations.open(accountId, userId);
      try {
        const block = await proofBlock(accountId, limits.maxPoolFee);
        return await withViewingKey(account.address, (viewingKeyBytes) => execute.register({ registrationId: id, account, ...limits,
          accountClassHash, viewingKeyBytes, proofBlock: block, discovery, chain, prover, registrations, privateCompiler, submission, pool,
          fundGas, authorize: (challenge) => passkeyApproval(userId, challenge) }));
      } catch (error) {
        await registrations.release(id).catch(() => undefined);
        throw error;
      }
    },
    async refresh(accountId, uid, maximumFee) {
      const block = await proofBlock(accountId, maximumFee);
      await operations.refreshNotes(accountId, uid, block, discover);
    },
    reconcile: () => operations.runReconciliationBatch(chain, discover, recovery),
  };
}
