import { startStrk20Agent, strk20AgentToken } from '../../strk20-runtime/agent.mjs';

const [role, scope, kmsKey, localSecret, host, rawToken, keyStore] = process.argv.slice(2);
const calls = [];
const refuse = (name) => async () => {
  calls.push(name);
  throw new Error('STRK20 agent role unavailable');
};

try {
  const agent = await startStrk20Agent({
    host: host || '127.0.0.1',
    port: 0,
    token: rawToken || strk20AgentToken('a'.repeat(48), scope),
    role,
    workerPool: null,
    ...(kmsKey ? { viewingKeyKmsKey: kmsKey } : {}),
    ...(localSecret ? { viewingKeyStoreSecret: localSecret } : {}),
    ...(keyStore ? { keyStorePool: { query: async () => ({ rows: [], rowCount: 0 }) } } : {}),
    createRuntime: async (config) => ({
      role: config.role,
      refresh: async () => { calls.push('refresh'); },
      prepare: refuse('prepare'),
      approveAllowance: refuse('approveAllowance'),
      execute: refuse('execute'),
      reconcile: refuse('reconcile'),
    }),
  });
  process.stdout.write(JSON.stringify({ ready: true, port: agent.port, role: agent.role }) + '\n');
  process.on('message', (message) => {
    if (message === 'calls') process.send({ calls });
  });
  process.on('SIGTERM', async () => {
    await agent.close();
    process.exit(0);
  });
} catch (error) {
  process.stdout.write(JSON.stringify({ ready: false, error: error.message }) + '\n');
  process.exit(1);
}
