import { randomUUID } from 'node:crypto';
import { hash } from 'starknet';
import { normalizeHex } from './assets';
import { savingsWebAuthnSignature } from './savings-setup';
import { STRK20_COMPILE_SELECTOR, strk20Felt, strk20InvokeDigest, type Strk20Invoke } from './strk20-invoke';
import { STRK20_SEPOLIA, type Strk20Pool } from './strk20-pool';

const loopback = new Set(['127.0.0.1', '[::1]', 'localhost']);
const virtualProgram = '0x' + Buffer.from('VIRTUAL_SNOS').toString('hex');
const virtualOutput = '0x' + Buffer.from('VIRTUAL_SNOS0').toString('hex');
const maxResponseBytes = 32 * 1024 * 1024;

export type Strk20ProofBlock = { number: number; hash: string };
export type Strk20Proof = { proof: string; proofFacts: string[]; output: string[]; screening?: { issued_at: number; sig_r: string; sig_s: string } };

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid proof response');
  return value as Record<string, unknown>;
}

function felt(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Invalid proof response');
  return strk20Felt(value);
}

function felts(value: unknown, limit: number): string[] {
  if (!Array.isArray(value) || value.length > limit) throw new Error('Invalid proof response');
  return value.map(felt);
}

async function readProofResponse(response: Response): Promise<unknown> {
  const declared = response.headers.get('content-length');
  if ((declared && Number(declared) > maxResponseBytes) || !response.body) {
    await response.body?.cancel();
    throw new Error('Invalid proof response');
  }
  const chunks = [];
  const reader = response.body.getReader();
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxResponseBytes) throw new Error('Invalid proof response');
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  return JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as unknown;
}

export class Strk20SepoliaProver {
  private readonly endpoint: URL;

  constructor(
    endpoint: string,
    private readonly authorize: () => Promise<HeadersInit>,
    private readonly send: typeof fetch = fetch,
    private readonly pool: Strk20Pool = STRK20_SEPOLIA,
  ) {
    this.endpoint = new URL(endpoint);
    const tunnelled = this.endpoint.protocol === 'http:' && loopback.has(this.endpoint.hostname);
    if ((this.endpoint.protocol !== 'https:' && !tunnelled) || this.endpoint.username || this.endpoint.password ||
        this.endpoint.hash || this.endpoint.search) {
      throw new Error('Invalid STRK20 prover endpoint');
    }
  }

  async prove(
    invocation: Strk20Invoke,
    block: Strk20ProofBlock,
    requireScreening: boolean,
    locallyCompiledActions: readonly string[],
  ): Promise<Strk20Proof> {
    try {
      const tx = structuredClone(invocation);
      const expectedActions = felts(locallyCompiledActions, 63_999);
      if (expectedActions.length < 2) throw new Error('Missing STRK20 action verification');
      const baseHash = strk20Felt(block.hash);
      const baseNumber = block.number;
      const [count, target, selector, length, user, key] = tx.calldata.map((x) => strk20Felt(x));
      if (strk20Felt(tx.sender_address) !== this.pool.address || count !== '0x1' || target !== this.pool.address || selector !== STRK20_COMPILE_SELECTOR ||
          BigInt(length ?? 0) !== BigInt(tx.calldata.length - 4) || !user || user === '0x0' || !key || key === '0x0' ||
          tx.calldata.length < 8 || tx.calldata.length > 32_768 || tx.proof !== undefined || tx.proof_facts !== undefined ||
          !Number.isSafeInteger(baseNumber) || baseNumber < 0 || baseHash === '0x0' ||
          Object.values(tx.resource_bounds).some((bound) => BigInt(bound.max_price_per_unit) !== 0n)) {
        throw new Error('Invalid STRK20 proof request');
      }
      strk20InvokeDigest(tx);
      const id = randomUUID();
      const headers = new Headers(await this.authorize());
      if (!headers.has('authorization') && !headers.has('x-api-key') && !headers.has('x-starkscan-api-key')) {
        throw new Error('STRK20 prover access unavailable');
      }
      headers.set('content-type', 'application/json');
      const { sender_address, calldata, nonce, resource_bounds, tip, paymaster_data, account_deployment_data,
        nonce_data_availability_mode, fee_data_availability_mode, type, version } = tx;
      const transaction = { sender_address, calldata, nonce, resource_bounds, tip, paymaster_data,
        account_deployment_data, nonce_data_availability_mode, fee_data_availability_mode, type, version,
        signature: savingsWebAuthnSignature(tx.signature) };
      const response = await this.send(this.endpoint, {
        method: 'POST', headers, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(180_000),
        body: JSON.stringify({ jsonrpc: '2.0', id, method: 'starknet_proveTransaction',
          params: { block_id: { block_hash: baseHash }, transaction } }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error('STRK20 proof service rejected request');
      }
      const envelope = object(await readProofResponse(response));
      if (envelope.jsonrpc !== '2.0' || envelope.id !== id || 'error' in envelope) throw new Error('Invalid proof response');
      const result = object(envelope.result);
      const proof = result.proof;
      if (typeof proof !== 'string' || proof.length < 4 ||
          !/^[A-Za-z0-9+/]+={0,2}$/.test(proof) || Buffer.from(proof, 'base64').toString('base64') !== proof) {
        throw new Error('Invalid proof response');
      }
      const proofFacts = felts(result.proof_facts, 9);
      const messages = result.l2_to_l1_messages;
      if (!Array.isArray(messages) || messages.length !== 1) throw new Error('Invalid proof response');
      const message = object(messages[0]);
      const output = felts(message.payload, 64_000);
      if (felt(message.from_address) !== this.pool.address || felt(message.to_address) !== '0x0' ||
          output.length !== expectedActions.length + 1 || output[0] !== this.pool.classHash ||
          !expectedActions.every((value, i) => value === output[i + 1]) ||
          proofFacts.length !== 9 || proofFacts[1] !== virtualProgram || proofFacts[3] !== virtualOutput ||
          BigInt(proofFacts[4]!) !== BigInt(baseNumber) || proofFacts[5] !== baseHash || proofFacts[7] !== '0x1' ||
          proofFacts[8] !== strk20Felt(hash.computePoseidonHashOnElements([this.pool.address, '0x0', output.length, ...output]))) {
        throw new Error('Invalid proof response');
      }
      const attestation = result.additional_data === undefined ? undefined : object(result.additional_data).signature;
      if (requireScreening && attestation === undefined) throw new Error('Missing STRK20 screening');
      if (attestation === undefined) return { proof, proofFacts, output };
      const signature = object(attestation);
      const { issued_at } = signature;
      const sig_r = felt(signature.sig_r);
      const sig_s = felt(signature.sig_s);
      if (typeof issued_at !== 'number' || !Number.isSafeInteger(issued_at) || issued_at <= 0 || sig_r === '0x0' || sig_s === '0x0') {
        throw new Error('Invalid STRK20 screening');
      }
      return { proof, proofFacts, output, screening: { issued_at, sig_r, sig_s } };
    } catch {
      throw new Error('STRK20 proof unavailable');
    }
  }
}
