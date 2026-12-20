import { hash } from 'starknet';
import { RpcStarknetClient } from '../src/rpc';

describe('Savings signature verification', () => {
  it('calls the account signature verifier through the RPC selector allowlist', async () => {
    const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ result: ['0x0'] })));
    try {
      const rpc = new RpcStarknetClient('http://127.0.0.1:1234');
      await expect(rpc.callContract('0x123', 'is_valid_signature', ['0x1', '0x0'])).resolves.toEqual(['0x0']);
      const body = JSON.parse(fetch.mock.calls[0]?.[1]?.body as string);
      expect(body).toMatchObject({
        method: 'starknet_call',
        params: [{
          contract_address: '0x123',
          entry_point_selector: hash.getSelectorFromName('is_valid_signature'),
          calldata: ['0x1', '0x0'],
        }, 'latest'],
      });
    } finally {
      fetch.mockRestore();
    }
  });
});
