import pg from 'pg';
import service from '../dist/index.js';
import { startStrk20Agent } from './agent.mjs';
import { loadPayrollPayer } from './payroll.mjs';

const { createStrk20ScreeningBackend, readStrk20AgentConfig, strk20AgentPinMismatches, RpcStarknetClient,
  Strk20CompatibilityMonitor, Strk20Screener, strk20LocalScreeningSigner, strk20Pool,
  AccountRelayerSubmitter, loadStarknetRelayerKey, SEPOLIA_STRK, Strk20GasFunder,
  STARKNET_SEPOLIA_CHAIN_ID } = service;

const logger = {
  info(detail, message) {
    process.stdout.write(JSON.stringify({ level: 'info', at: new Date().toISOString(), message, ...detail }) + '\n');
  },
  error(detail, message) {
    process.stderr.write(JSON.stringify({ level: 'error', at: new Date().toISOString(), message, ...detail }) + '\n');
  },
};

function hex(value) {
  return '0x' + value.toString(16);
}

function makeGasBounds(config) {
  const floor = {
    l1_gas: BigInt(config.bounds.l1_gas.max_price_per_unit),
    l1_data_gas: BigInt(config.bounds.l1_data_gas.max_price_per_unit),
    l2_gas: BigInt(config.bounds.l2_gas.max_price_per_unit),
  };
  const factor = BigInt(config.gasPriceFactor);
  let current = structuredClone(config.bounds);
  let refreshedAt = 0;
  const read = async () => {
    const response = await fetch(config.rpcUrls[0], {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'starknet_getBlockWithTxHashes', params: ['latest'] }),
    });
    if (!response.ok) throw new Error('block unavailable');
    const { result } = await response.json();
    const price = (name) => {
      const quoted = result?.[name]?.price_in_fri;
      if (typeof quoted !== 'string' || !/^0x[0-9a-f]{1,32}$/i.test(quoted) || BigInt(quoted) <= 0n) throw new Error('price unavailable');
      return BigInt(quoted);
    };
    return { l1_gas: price('l1_gas_price'), l1_data_gas: price('l1_data_gas_price'), l2_gas: price('l2_gas_price') };
  };
  return async () => {
    if (Date.now() - refreshedAt < config.gasPriceRefreshMs) return current;
    try {
      const quoted = await read();
      const next = structuredClone(config.bounds);
      for (const name of ['l1_gas', 'l1_data_gas', 'l2_gas']) {
        const bound = quoted[name] * factor;
        next[name].max_price_per_unit = hex(bound > floor[name] ? bound : floor[name]);
      }
      current = next;
      refreshedAt = Date.now();
      logger.info({ event: 'gas.refreshed' }, 'strk20-agent');
    } catch {
      refreshedAt = Date.now();
      logger.error({ event: 'gas.unavailable' }, 'strk20-agent');
    }
    return current;
  };
}

function makeGasFunder(config, db) {
  if (config.gasSponsor === null || config.role !== 'full') return {};
  const { address, keyFile, limits } = config.gasSponsor;
  const { privateKey } = loadStarknetRelayerKey({ keyFile });
  const submitter = new AccountRelayerSubmitter({ rpcUrl: config.rpcUrls[0], chainId: STARKNET_SEPOLIA_CHAIN_ID,
    relayerAddress: address, privateKey });
  const funder = new Strk20GasFunder(db, new RpcStarknetClient(config.rpcUrls[0]), submitter, address, SEPOLIA_STRK.address, limits);
  return { canFundGas: (accountId, address, required) => funder.canFund(accountId, address, required), fundGas: async (request) => {
    const block = await funder.ensure(request);
    if (block !== null) logger.info({ event: 'gas.funded', operationId: request.operationId }, 'strk20-agent');
    return block;
  } };
}

async function main() {
  const config = readStrk20AgentConfig(process.env);
  const mismatches = strk20AgentPinMismatches(config);
  if (mismatches.length > 0) logger.error({ event: 'pins.mismatch', mismatches }, 'strk20-agent');
  const db = new pg.Pool({ connectionString: config.databaseUrl, max: 6, application_name: 'strk20-agent' });
  const keyStoreDb = config.keyStoreDatabaseUrl === null ? null
    : new pg.Pool({ connectionString: config.keyStoreDatabaseUrl, max: 2, application_name: 'strk20-agent-keys' });
  const pool = strk20Pool(config.pool.address, config.pool.classHash);
  const screener = new Strk20Screener(strk20LocalScreeningSigner(config.screeningKey), pool,
    STARKNET_SEPOLIA_CHAIN_ID, createStrk20ScreeningBackend(db), config.screeningMaxAgeSeconds);
  const compatibility = new Strk20CompatibilityMonitor(
    new RpcStarknetClient(config.rpcUrls[0]), new RpcStarknetClient(config.rpcUrls[1]),
    config.proverEndpoint, config.prover, pool);
  const authorize = (token) => async () => ({ authorization: `Bearer ${token}` });
  const noteIndex = {
    async find(eventId) {
      const { rows } = await db.query(
        `select block_number::text as block_number, block_hash, tx_hash, event_key, payload
         from indexing.events where provider_id = $1 and stream = $2 and event_id = $3`,
        ['starknet-strk20', 'strk20-notes', eventId],
      );
      const row = rows[0];
      if (!row) return null;
      return { blockNumber: Number(row.block_number), blockHash: row.block_hash, txHash: row.tx_hash,
        eventKey: row.event_key, payload: row.payload };
    },
  };
  const agent = await startStrk20Agent({
    host: config.host,
    port: config.port,
    token: config.token,
    keyTtlMs: config.keyTtlMs,
    viewingKeyStoreSecret: config.viewingKeyStoreSecret,
    viewingKeyKmsKey: config.viewingKeyKmsKey,
    viewingKeyKmsCredentials: config.viewingKeyKmsCredentials,
    keyStorePool: keyStoreDb,
    role: config.role,
    approvalTimeoutMs: config.approvalTimeoutMs,
    compatibility,
    logger,
    network: config.network,
    rpcUrls: config.rpcUrls,
    workerPool: db,
    noteIndex,
    sdkDirectory: config.sdkDirectory,
    accountClassHash: config.accountClassHash,
    sessionClassHash: config.sessionClassHash,
    resourceBounds: makeGasBounds(config),
    proverEndpoint: config.proverEndpoint,
    proverAuthorize: authorize(config.proverToken),
    compilerEndpoint: config.compilerEndpoint,
    compilerAuthorize: authorize(config.compilerToken),
    compilerTrustedHosts: config.compilerTrustedHosts,
    pool: { address: pool.address, classHash: pool.classHash },
    poolStartBlock: config.poolStartBlock,
    proofBlockWaitMs: config.proofBlockWaitMs,
    proofBlockPollMs: config.proofBlockPollMs,
    screener,
    payroll: config.payroll === null ? null : await loadPayrollPayer(config.payroll),
    ...makeGasFunder(config, db),
  });
  logger.info({ event: 'started', port: agent.port, pool: pool.address, poolStartBlock: config.poolStartBlock }, 'strk20-agent');
  let closing = false;
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    logger.info({ event: 'stopping', signal }, 'strk20-agent');
    try {
      await agent.close();
    } finally {
      await db.end().catch(() => {});
      process.exit(0);
    }
  };
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => void shutdown(signal));
  process.on('unhandledRejection', () => logger.error({ event: 'unhandled' }, 'strk20-agent'));
}

main().catch((error) => {
  logger.error({ event: 'start.failed', reason: error instanceof Error ? error.message : 'failed' }, 'strk20-agent');
  process.exit(1);
});
