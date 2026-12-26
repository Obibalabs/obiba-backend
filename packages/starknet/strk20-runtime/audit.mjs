import { readFile } from 'node:fs/promises';
import { ec } from 'starknet';
import service from '../dist/index.js';
import { loadStrk20Discovery } from './discovery.mjs';
import { makeStrk20DiscoveryRpc } from './rpc.mjs';

const { auditStrk20ViewingKey, RpcStarknetClient, strk20AuditorPublicKey, strk20Felt, strk20Pool } = service;
const required = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
};
const usdc = (units) => `${units / 1_000_000n}.${(units % 1_000_000n).toString().padStart(6, '0')} USDC`;

const accounts = process.argv.slice(2);
if (accounts.length === 0) throw new Error('Pass one or more account addresses');
const pool = strk20Pool(required('STRK20_POOL_CONTRACT'), required('STRK20_POOL_CLASS_HASH'));
const rpcUrls = required('STARKNET_RPC_URLS').split(',').map((url) => url.trim());
const auditorKey = (await readFile(required('STRK20_AUDITOR_KEY_FILE'), 'utf8')).trim();
const chain = new RpcStarknetClient(rpcUrls[0]);
const discovery = await loadStrk20Discovery(required('STRK20_SDK_DIRECTORY'), ...rpcUrls.slice(0, 2).map((url) => makeStrk20DiscoveryRpc(url, pool)), pool);
const [poolAuditor] = await chain.callContract(pool.address, 'get_auditor_public_key', []);
console.log(`Auditor key matches the pool: ${strk20Felt(poolAuditor) === strk20AuditorPublicKey(auditorKey)}`);

for (const input of accounts) {
  const account = strk20Felt(input);
  const viewingKey = await auditStrk20ViewingKey(chain, pool.address, account, auditorKey);
  const number = (await chain.getBlockNumber()) - Number(process.env.STRK20_AUDIT_DEPTH ?? 12);
  const block = { number, hash: await chain.getBlockHashAt(number) };
  const { notes } = await discovery({ accountAddress: account, viewingKeyBytes: Buffer.from(BigInt(viewingKey).toString(16).padStart(64, '0'), 'hex'),
    block, poolStartBlock: Number(process.env.STRK20_POOL_START_BLOCK ?? 0) });
  console.log(`\nAccount ${account}\n  Read: ${usdc(notes.reduce((sum, note) => sum + BigInt(note.amountUnits), 0n))} in ${notes.length} note(s) at block ${number}`);
  for (const note of notes) console.log(`    ${usdc(BigInt(note.amountUnits))} from ${note.transactionHash}`);
  const digest = strk20Felt('0x' + ec.starkCurve.poseidonHashMany([BigInt(account), BigInt(block.hash)]).toString(16));
  for (const [name, key] of [['viewing key', viewingKey], ['auditor key', auditorKey]]) {
    const { r, s } = ec.starkCurve.sign(digest, BigInt(key).toString(16).padStart(64, '0'));
    const words = [r, s].map((value) => '0x' + value.toString(16));
    const accepted = await chain.callContract(account, 'is_valid_signature', [digest, '0x2', ...words])
      .then(([answer]) => BigInt(answer) === BigInt('0x56414c4944')).catch((error) => {
        if (error?.code === 40) return false;
        throw error;
      });
    console.log(`  Spend approval signed with the ${name}: ${accepted ? 'ACCEPTED' : 'refused by the account'}`);
  }
}
