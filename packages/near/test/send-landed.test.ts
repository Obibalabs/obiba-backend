import { createServer, type Server } from 'node:http';
import { actions, buildSignedTx, LocalSigner, MemoryNonceSource, NearRpc } from '../src';

type Call = { method: string; params: Record<string, unknown> };
let server: Server;
let url: string;
let calls: Call[];
let onSend: () => unknown;
let onStatus: (n: number) => unknown;

const BLOCK = '11111111111111111111111111111111';
const settled = { result: { status: { SuccessValue: 'MA==' } } };
const unnamed = { error: { code: -32000, message: 'Server error' } };
const missing = { error: { name: 'HANDLER_ERROR', cause: { name: 'UNKNOWN_TRANSACTION' } } };
const count = (method: string) => calls.filter((c) => c.method === method).length;

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const call = JSON.parse(raw) as Call;
      calls.push(call);
      const body =
        call.method === 'block'
          ? { result: { header: { height: 1, hash: BLOCK, timestamp_nanosec: '1' } } }
          : call.method === 'query'
            ? { result: { nonce: 1, permission: 'FullAccess' } }
            : call.method === 'send_tx'
              ? onSend()
              : onStatus(count('EXPERIMENTAL_tx_status'));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, ...(body as object) }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

beforeEach(() => {
  calls = [];
});

afterAll(() => server.close());

async function send() {
  const rpc = new NearRpc([url], 2_000, 0, 5);
  const tx = await buildSignedTx(rpc, new LocalSigner('11'.repeat(32)), new MemoryNonceSource(), 'operator.obibajk.near', 'pay.obibajk.near', [actions.functionCall('prune', { max: 100 }, 1n, 0n)]);
  return { tx, result: rpc.sendTx(tx.signedBase64, 'FINAL') };
}

it('finds a transaction that landed although the reply was an unnamed error', async () => {
  onSend = () => unnamed;
  onStatus = (n) => (n < 2 ? missing : settled);
  const { tx, result } = await send();
  await expect(result).resolves.toEqual(settled.result);
  expect(count('send_tx')).toBe(1);
  expect(calls.at(-1)!.params).toMatchObject({ tx_hash: tx.hash, sender_account_id: 'operator.obibajk.near' });
});

it('hands back an on-chain failure as a failure', async () => {
  const failed = { result: { status: { Failure: { ActionError: {} } } } };
  onSend = () => unnamed;
  onStatus = () => failed;
  await expect((await send()).result).resolves.toEqual(failed.result);
});

it('still reports the error, with its code, when the transaction never landed', async () => {
  onSend = () => unnamed;
  onStatus = () => missing;
  await expect((await send()).result).rejects.toThrow('UNKNOWN: code -32000');
  expect(count('send_tx')).toBe(1);
  expect(count('EXPERIMENTAL_tx_status')).toBe(4);
});

it('does not look up a transaction the network clearly refused', async () => {
  onSend = () => ({ error: { name: 'HANDLER_ERROR', cause: { name: 'INVALID_TRANSACTION' }, data: { TxExecutionError: { InvalidTxError: 'Expired' } } } });
  await expect((await send()).result).rejects.toThrow('INVALID_TRANSACTION: Expired');
  expect(count('EXPERIMENTAL_tx_status')).toBe(0);
});
