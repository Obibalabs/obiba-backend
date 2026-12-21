import service from '../dist/index.js';

const { STRK20_SEPOLIA, STARKNET_SEPOLIA_CHAIN_ID, STRK20_COMPILE_SELECTOR, strk20Felt } = service;

const loopbackHosts = new Set(['127.0.0.1', '[::1]', 'localhost']);

export function makeStrk20PrivateCompiler(rpcUrl, authorize, fetcher = fetch, poolConfig = STRK20_SEPOLIA, trustedHosts = []) {
  const endpoint = new URL(rpcUrl);
  const pool = strk20Felt(poolConfig.address);
  const poolClass = strk20Felt(poolConfig.classHash);
  const selector = strk20Felt(STRK20_COMPILE_SELECTOR);
  const onLoopback = loopbackHosts.has(endpoint.hostname);
  if ((endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && onLoopback)) ||
      endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('Invalid STRK20 compilation endpoint');
  }
  if (!onLoopback && !(Array.isArray(trustedHosts) &&
      trustedHosts.some((host) => typeof host === 'string' && host.toLowerCase() === endpoint.hostname))) {
    throw new Error('STRK20 compilation endpoint is not Obiba operated');
  }
  async function request(method, params) {
    const headers = new Headers(await authorize());
    if (!headers.has('authorization') && !headers.has('x-api-key')) throw new Error('STRK20 compiler access unavailable');
    headers.set('content-type', 'application/json');
    const id = crypto.randomUUID();
    const response = await fetcher(endpoint, { method: 'POST', headers, cache: 'no-store', redirect: 'error',
      signal: AbortSignal.timeout(15_000), body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
    if (!response.ok) throw new Error('STRK20 compiler unavailable');
    const result = await response.json();
    if (result.jsonrpc !== '2.0' || result.id !== id || 'error' in result || !('result' in result)) throw new Error('Invalid STRK20 compiler response');
    return result.result;
  }
  return {
    async compile(calldata, block) {
      try {
        const at = { block_hash: strk20Felt(block.hash) };
        const [chain, classHash] = await Promise.all([
          request('starknet_chainId', []), request('starknet_getClassHashAt', [at, pool]),
        ]);
        if (strk20Felt(chain) !== STARKNET_SEPOLIA_CHAIN_ID || strk20Felt(classHash) !== poolClass ||
            calldata.length < 4 || calldata.length > 32_768) throw new Error('Unexpected STRK20 compilation target');
        const result = await request('starknet_call', [{ contract_address: pool, entry_point_selector: selector,
          calldata: calldata.map((word) => strk20Felt(word)) }, at]);
        if (!Array.isArray(result) || result.length < 2 || result.length >= 64_000) throw new Error('Invalid STRK20 compiler response');
        return result.map((word) => strk20Felt(word));
      } catch {
        throw new Error('STRK20 action verification unavailable');
      }
    },
  };
}
