import { hash } from 'starknet';
import { STARKNET_SEPOLIA_CHAIN_ID } from './assets';
import { strk20Felt } from './strk20-invoke';
import type { Strk20ProofBlock } from './strk20-prover';
import type { RpcStarknetClient } from './rpc';
import { STRK20_SEPOLIA, type Strk20Pool } from './strk20-pool';

export type Strk20ReplacementQuery = {
  transactionHash: string;
  account: string;
  nonce: string;
  proofBlock: Strk20ProofBlock;
  reservedNullifiers: string[];
};

type RecoveryRpc = Pick<RpcStarknetClient, 'getChainId' | 'getL1AcceptedBlock' | 'getBlockHashAt' | 'getNonceAt' |
  'getL1InvokesAtNonce' | 'getTransactionReceipt' | 'callContractAt' | 'getClassHashAt'>;
const nullifierExists = hash.getSelectorFromName('nullifier_exists');

export class Strk20SubmissionRecovery {
  constructor(private readonly first: RecoveryRpc, private readonly second: RecoveryRpc, private readonly pool: Strk20Pool = STRK20_SEPOLIA) {
    if (first === second) throw new Error('STRK20 requires independent RPC providers');
  }

  private async dual<T>(read: (rpc: RecoveryRpc) => Promise<T>): Promise<[T, T]> {
    return Promise.all([read(this.first), read(this.second)]);
  }

  private async canonicalBlock(number: number): Promise<Strk20ProofBlock> {
    const [left, right] = await this.dual((rpc) => rpc.getBlockHashAt(number));
    if (!left || !right || strk20Felt(left) === '0x0' || strk20Felt(left) !== strk20Felt(right)) {
      throw new Error('STRK20 recovery block unavailable');
    }
    return { number, hash: strk20Felt(left) };
  }

  private async nonceAt(account: string, block: Strk20ProofBlock): Promise<bigint> {
    const [left, right] = await this.dual((rpc) => rpc.getNonceAt(account, { block_hash: block.hash }));
    if (strk20Felt(left) !== strk20Felt(right)) throw new Error('STRK20 recovery nonce unavailable');
    return BigInt(left);
  }

  async replacement(input: Strk20ReplacementQuery): Promise<{ transactionHash: string; block: Strk20ProofBlock } | null> {
    const tx = strk20Felt(input.transactionHash);
    const account = strk20Felt(input.account, (1n << 251n) - 256n);
    const nonce = strk20Felt(input.nonce);
    if (tx === '0x0' || account === '0x0' || !Number.isSafeInteger(input.proofBlock.number) || input.proofBlock.number < 0 ||
        input.reservedNullifiers.length > 64 || !input.reservedNullifiers.every((value) => strk20Felt(value) !== '0x0')) return null;
    const chainIds = await this.dual((rpc) => rpc.getChainId());
    if (!chainIds.every((value) => strk20Felt(value) === STARKNET_SEPOLIA_CHAIN_ID)) return null;
    const heads = await this.dual((rpc) => rpc.getL1AcceptedBlock());
    const end = await this.canonicalBlock(Math.min(...heads.map(({ number }) => number)));
    if (heads.some((head) => head.number === end.number && strk20Felt(head.hash) !== end.hash)) return null;
    const target = BigInt(nonce);
    if (end.number <= input.proofBlock.number || await this.nonceAt(account, end) <= target) return null;
    const start = await this.canonicalBlock(input.proofBlock.number);
    if (start.hash !== strk20Felt(input.proofBlock.hash) || await this.nonceAt(account, start) > target) return null;

    let low = start.number;
    let high = end.number;
    while (high - low > 1) {
      const mid = await this.canonicalBlock(low + Math.floor((high - low) / 2));
      if (await this.nonceAt(account, mid) > target) high = mid.number;
      else low = mid.number;
    }
    const block = await this.canonicalBlock(high);
    const candidates = await this.dual((rpc) => rpc.getL1InvokesAtNonce(block, account, nonce));
    if (candidates.some((found) => found.length !== 1)) return null;
    const replacementHash = strk20Felt(candidates[0][0]!);
    if (replacementHash === tx || replacementHash === '0x0' || strk20Felt(candidates[1][0]!) !== replacementHash) return null;
    const receipts = await this.dual((rpc) => rpc.getTransactionReceipt(replacementHash));
    if (!receipts.every((receipt) => receipt && receipt.finalityStatus === 'ACCEPTED_ON_L1' && receipt.blockNumber === block.number &&
        receipt.blockHash && strk20Felt(receipt.blockHash) === block.hash && strk20Felt(receipt.transactionHash) === replacementHash)) return null;
    if (input.reservedNullifiers.length) {
      const at = { block_hash: end.hash };
      const classes = await this.dual((rpc) => rpc.getClassHashAt(this.pool.address, at));
      if (!classes.every((value) => value && strk20Felt(value) === this.pool.classHash)) return null;
      for (const nullifier of input.reservedNullifiers) {
        const statuses = await this.dual((rpc) => rpc.callContractAt(this.pool.address, nullifierExists, [strk20Felt(nullifier)], at));
        if (!statuses.every((result) => result.length === 1 && strk20Felt(result[0]!) === '0x0')) return null;
      }
    }
    if ((await this.canonicalBlock(end.number)).hash !== end.hash) return null;
    return { transactionHash: replacementHash, block };
  }
}
