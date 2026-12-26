import { hash } from 'starknet';
import { CIRCLE_SEPOLIA_USDC, SEPOLIA_STRK, STARKNET_SEPOLIA_CHAIN_ID, hexEquals, normalizeHex, splitU256, unpackU256 } from './assets';
import type { RpcStarknetClient } from './rpc';
import type { Strk20Pool } from './strk20-pool';
import { EVENT_KEYS } from './selectors';
import type { StarknetReceiptEvent, StarknetTxReceipt } from './types';

export { STRK20_OFFICIAL_SEPOLIA_POOL, STRK20_SEPOLIA_POOL_CLASS } from './strk20-pool';

const USDC = CIRCLE_SEPOLIA_USDC.address;
const DEPOSIT = hash.getSelectorFromName('Deposit');
const WITHDRAWAL = hash.getSelectorFromName('Withdrawal');
export const STRK20_ENCRYPTED_NOTE_SELECTOR = hash.getSelectorFromName('EncNoteCreated');
const NOTE_USED = hash.getSelectorFromName('NoteUsed');
const FELT_LIMIT = (1n << 251n) + (17n << 192n) + 1n;
const ADDRESS_LIMIT = (1n << 251n) - 256n;
const FUNDING_ATTEMPTS = 6;
const FUNDING_RETRY_MS = 2_000;
const LAPSE_MARGIN_BLOCKS = 100;

type Strk20Chain = Pick<RpcStarknetClient, 'getChainId' | 'getBlockNumber' | 'getBlockHashAt' | 'getBlockTime' | 'getClassHashAt' | 'callContractAt' | 'getTransactionReceipt'>;

function validFelt(value: string, limit = FELT_LIMIT): boolean {
  return typeof value === 'string' && /^0x[0-9a-f]{1,64}$/i.test(value) && BigInt(value) < limit;
}

function matchesFelts(actual: string[], expected: string[]): boolean {
  return actual.length === expected.length && expected.every((felt, i) => hexEquals(actual[i]!, felt));
}

function accepted(receipt: StarknetTxReceipt | null, tx: string): receipt is StarknetTxReceipt & { blockHash: string; blockNumber: number } {
  return receipt !== null && receipt.executionStatus === 'SUCCEEDED' &&
    (receipt.finalityStatus === 'ACCEPTED_ON_L2' || receipt.finalityStatus === 'ACCEPTED_ON_L1') &&
    receipt.blockNumber !== null && Number.isSafeInteger(receipt.blockNumber) && receipt.blockNumber >= 0 &&
    !!receipt.blockHash && validFelt(receipt.blockHash) && BigInt(receipt.blockHash) !== 0n &&
    validFelt(receipt.transactionHash) && hexEquals(receipt.transactionHash, tx) &&
    receipt.events.every((event) => validFelt(event.fromAddress, ADDRESS_LIMIT) &&
      event.keys.every((felt) => validFelt(felt)) && event.data.every((felt) => validFelt(felt)));
}

export function strk20NoteReceiptAccepted(
  receipt: StarknetTxReceipt | null,
  candidate: { transactionHash: string; blockNumber: number },
): receipt is StarknetTxReceipt & { blockHash: string; blockNumber: number } {
  return receipt !== null && receipt.executionStatus === 'SUCCEEDED' &&
    (receipt.finalityStatus === 'ACCEPTED_ON_L2' || receipt.finalityStatus === 'ACCEPTED_ON_L1') &&
    !!receipt.blockHash && receipt.blockNumber === candidate.blockNumber &&
    receipt.transactionHash === candidate.transactionHash;
}

function sameEvents(left: StarknetReceiptEvent[], right: StarknetReceiptEvent[]): boolean {
  return left.length === right.length && left.every((event, i) => {
    const other = right[i]!;
    return hexEquals(event.fromAddress, other.fromAddress) && matchesFelts(event.keys, other.keys) && matchesFelts(event.data, other.data);
  });
}

export interface Strk20PoolSettings {
  version: string;
  auditorKeyConfigured: boolean;
  screeningKeyConfigured: boolean;
  proofValidityBlocks: string;
  upgradeDelay: string;
  poolFeeFri: string;
}

const SESSION_SECONDS = 115;
const SESSION_MARGIN_SECONDS = 15;

export class Strk20SepoliaPool {
  private settings: { readAt: number; values: Strk20PoolSettings } | null = null;

  constructor(
    private readonly chain: Strk20Chain,
    private readonly verifier: Strk20Chain,
    private readonly pool: Strk20Pool,
    private readonly wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    private readonly settingsTtlMs = 10_000,
    private readonly now: () => number = () => Date.now(),
    private readonly sessionClassHash: string | null = null,
  ) {
    if (chain === verifier) throw new Error('STRK20 requires independent RPC providers');
    if (!Number.isFinite(settingsTtlMs) || settingsTtlMs < 0 || settingsTtlMs > 60_000) {
      throw new Error('Invalid STRK20 pool cache');
    }
  }

  private async requireSepolia(): Promise<void> {
    const chainIds = await Promise.all([this.chain.getChainId(), this.verifier.getChainId()]);
    if (!chainIds.every((id) => hexEquals(id, STARKNET_SEPOLIA_CHAIN_ID))) throw new Error('STRK20 requires Starknet Sepolia');
  }

  private async readPaused(blockHash: string): Promise<boolean> {
    const paused = await this.readFelt('is_paused', [], blockHash);
    if (paused !== '0x0' && paused !== '0x1') throw new Error('STRK20 pool state unavailable');
    return paused === '0x1';
  }

  private async readSettings(blockHash: string): Promise<Strk20PoolSettings> {
    const cached = this.settings;
    if (cached !== null && this.now() - cached.readAt < this.settingsTtlMs) return cached.values;
    const [version, auditorKey, screenerKey, proofValidityBlocks, upgradeDelay, poolFee] = await Promise.all([
      this.readFelt('get_version', [], blockHash),
      this.readFelt('get_auditor_public_key', [], blockHash),
      this.readFelt('get_screener_public_key', [], blockHash),
      this.readFelt('get_proof_validity_blocks', [], blockHash),
      this.readFelt('get_upgrade_delay', [], blockHash),
      this.readFelt('get_fee_amount', [], blockHash),
    ]);
    const values: Strk20PoolSettings = {
      version,
      auditorKeyConfigured: auditorKey !== '0x0',
      screeningKeyConfigured: screenerKey !== '0x0',
      proofValidityBlocks: BigInt(proofValidityBlocks).toString(),
      upgradeDelay: BigInt(upgradeDelay).toString(),
      poolFeeFri: BigInt(poolFee).toString(),
    };
    this.settings = { readAt: this.now(), values };
    return values;
  }

  forgetPoolSettings(): void {
    this.settings = null;
  }

  private async sharedHead(): Promise<{ blockNumber: number; blockHash: string }> {
    const blockNumber = Math.min(...await Promise.all([this.chain.getBlockNumber(), this.verifier.getBlockNumber()]));
    const blockHash = await this.requireCanonicalBlock(blockNumber);
    return { blockNumber, blockHash };
  }

  private async readFelt(entrypoint: string, calldata: string[], blockHash: string): Promise<string> {
    const selector = hash.getSelectorFromName(entrypoint);
    const blockId = { block_hash: blockHash };
    const [primary, independent] = await Promise.all([
      this.chain.callContractAt(this.pool.address, selector, calldata, blockId),
      this.verifier.callContractAt(this.pool.address, selector, calldata, blockId),
    ]);
    if (primary.length !== 1 || independent.length !== 1 || !validFelt(primary[0]!) ||
        !validFelt(independent[0]!) || !matchesFelts(primary, independent)) throw new Error('STRK20 pool state unavailable');
    return normalizeHex(primary[0]!);
  }

  async inspectDeployment() {
    await this.requireSepolia();
    const { blockNumber, blockHash } = await this.sharedHead();
    const [settings, paused] = await Promise.all([this.readSettings(blockHash), this.readPaused(blockHash)]);
    return {
      chainId: STARKNET_SEPOLIA_CHAIN_ID, poolAddress: this.pool.address, classHash: this.pool.classHash,
      blockNumber, blockHash, paused, ...settings,
    };
  }

  async verifyProofBlock(blockNumber: number, expectedHash: string, maxPoolFee: bigint,
    snapshot?: Awaited<ReturnType<Strk20SepoliaPool['inspectDeployment']>>) {
    const current = snapshot ?? await this.inspectDeployment();
    const age = current.blockNumber - blockNumber;
    if (current.paused || !current.screeningKeyConfigured || !current.auditorKeyConfigured ||
        age < 10 || BigInt(age) >= BigInt(current.proofValidityBlocks) || BigInt(current.poolFeeFri) > maxPoolFee) {
      throw new Error('STRK20 proof block unavailable');
    }
    return { number: blockNumber, hash: await this.requireCanonicalBlock(blockNumber, expectedHash) };
  }

  private async blockTime(blockNumber: number): Promise<number> {
    const [first, second] = await Promise.all([this.chain, this.verifier].map((rpc) => rpc.getBlockTime(blockNumber)));
    if (first !== second) throw new Error('STRK20 block unavailable');
    return first!;
  }

  async sessionDeadline(proofBlockNumber: number): Promise<number> {
    return (await this.blockTime(proofBlockNumber)) + SESSION_SECONDS;
  }

  async sessionOpen(deadline: number, headBlockNumber: number): Promise<boolean> {
    return (await this.blockTime(headBlockNumber)) + SESSION_MARGIN_SECONDS < deadline;
  }

  async waitForBlock(blockNumber: number, waitMs = 60_000) {
    for (let waited = 0; ; waited += FUNDING_RETRY_MS) {
      const head = await this.sharedHead().catch(() => null);
      if (head !== null && head.blockNumber >= blockNumber) return;
      if (waited >= waitMs) throw new Error('STRK20 funding block unavailable');
      await this.wait(FUNDING_RETRY_MS);
    }
  }

  async requireFunding(account: string, usdc: bigint, fee: bigint, gas: bigint, approvedInCall = false) {
    const address = normalizeHex(account);
    if (address === '0x0' || !validFelt(address, ADDRESS_LIMIT) || usdc < 0n || fee < 0n || gas < 0n) {
      throw new Error('Invalid STRK20 funding');
    }
    const readU256 = async (token: string, entrypoint: string, calldata: string[], blockHash: string) => {
      const selector = hash.getSelectorFromName(entrypoint);
      const block = { block_hash: blockHash };
      const values = await Promise.all([this.chain, this.verifier].map((rpc) => rpc.callContractAt(token, selector, calldata, block)));
      const [primary, independent] = values;
      if (primary!.length !== 2 || !matchesFelts(primary!, independent!) || !primary!.every((value) => validFelt(value, 1n << 128n))) {
        throw new Error('STRK20 token state unavailable');
      }
      return BigInt(primary![0]!) + (BigInt(primary![1]!) << 128n);
    };
    const verify = async (token: string, allowance: bigint, balance: bigint, head: string) => {
      if (!balance) return;
      for (let attempt = 0; ; attempt++) {
        const blockHash = attempt === 0 ? head : (await this.sharedHead()).blockHash;
        const available = await readU256(token, 'balanceOf', [address], blockHash);
        if (available < balance) throw new Error('Insufficient STRK20 funding');
        if (!allowance) return;
        const approved = await readU256(token, 'allowance', [address, this.pool.address], blockHash);
        if (approved === allowance) return;
        if (attempt >= FUNDING_ATTEMPTS - 1) throw new Error('STRK20 allowance requires exact approval');
        await this.wait(FUNDING_RETRY_MS);
      }
    };
    const { blockHash: head } = await this.sharedHead();
    await verify(USDC, approvedInCall ? 0n : usdc, usdc, head);
    await verify(SEPOLIA_STRK.address, fee, fee + gas, head);
  }

  async verifyPasskey(account: string, accountClassHash: string, blockHash: string, digest: string, signature: string[]) {
    const address = normalizeHex(account);
    const classHash = normalizeHex(accountClassHash);
    const block = normalizeHex(blockHash);
    const session = signature[0] === '0x3';
    const sessionClass = this.sessionClassHash === null ? null : normalizeHex(this.sessionClassHash);
    const shaped = session
      ? signature.length >= 22 && sessionClass !== null && validFelt(sessionClass) && sessionClass !== '0x0'
      : signature[0] === '0x2' && signature.length >= 9;
    if (!validFelt(address, ADDRESS_LIMIT) || address === '0x0' || address === this.pool.address ||
        !validFelt(classHash) || classHash === '0x0' || !validFelt(block) || block === '0x0' || !validFelt(digest) ||
        !shaped || signature.length > 600 || !signature.every((value) => validFelt(value))) {
      return false;
    }
    return this.accepts(address, block, digest, signature, (deployed) => {
      const personal = hexEquals(deployed, classHash);
      const sessions = sessionClass !== null && hexEquals(deployed, sessionClass);
      return session ? sessions : personal || sessions;
    });
  }

  async verifyKey(account: string, accountClassHash: string, blockHash: string, digest: string, signature: string[]) {
    const address = normalizeHex(account);
    const classHash = normalizeHex(accountClassHash);
    const block = normalizeHex(blockHash);
    if (!validFelt(address, ADDRESS_LIMIT) || address === '0x0' || address === this.pool.address || !validFelt(classHash) ||
        classHash === '0x0' || !validFelt(block) || block === '0x0' || !validFelt(digest) || signature.length !== 2 ||
        !signature.every((value) => validFelt(value) && BigInt(value) !== 0n)) return false;
    return this.accepts(address, block, digest, signature, (deployed) => hexEquals(deployed, classHash));
  }

  private async accepts(address: string, block: string, digest: string, signature: string[], known: (deployed: string) => boolean) {
    await this.requireSepolia();
    const blockId = { block_hash: block };
    const selector = hash.getSelectorFromName('is_valid_signature');
    const calldata = [digest, '0x' + signature.length.toString(16), ...signature];
    const expected = '0x' + Buffer.from('VALID').toString('hex');
    const checks = await Promise.all([this.chain, this.verifier].map(async (rpc) => {
      const deployed = await rpc.getClassHashAt(address, blockId);
      if (!deployed || !known(deployed)) return false;
      const result = await rpc.callContractAt(address, selector, calldata, blockId);
      return result.length === 1 && hexEquals(result[0]!, expected);
    }));
    return checks.every(Boolean);
  }

  async holdsGas(account: string, requiredFri: bigint): Promise<boolean> {
    const { blockHash } = await this.sharedHead();
    const words = await this.chain.callContractAt(SEPOLIA_STRK.address, 'balance_of', [normalizeHex(account)], { block_hash: blockHash });
    return words.length === 2 && unpackU256(words, 0) >= requiredFri;
  }

  async getAuditorPublicKey(): Promise<string> {
    await this.requireSepolia();
    const { blockHash } = await this.sharedHead();
    return this.readFelt('get_auditor_public_key', [], blockHash);
  }

  async getRegisteredViewingPublicKey(account: string): Promise<string | null> {
    const address = normalizeHex(account);
    if (address === '0x0' || !validFelt(address, ADDRESS_LIMIT)) throw new Error('Invalid STRK20 account');
    await this.requireSepolia();
    const { blockHash } = await this.sharedHead();
    const key = await this.readFelt('get_public_key', [address], blockHash);
    return key === '0x0' ? null : key;
  }

  private async requireCanonicalBlock(blockNumber: number, expectedHash?: string): Promise<string> {
    if (!Number.isSafeInteger(blockNumber) || blockNumber < 0) throw new Error('STRK20 block unavailable');
    const [first, second] = await Promise.all([this.chain.getBlockHashAt(blockNumber), this.verifier.getBlockHashAt(blockNumber)]);
    if (!first || !second || !validFelt(first) || BigInt(first) === 0n || !hexEquals(first, second) ||
        (expectedHash !== undefined && !hexEquals(first, expectedHash))) throw new Error('STRK20 block unavailable');
    const blockId = { block_hash: first };
    const classes = await Promise.all([this.chain, this.verifier].map((chain) => chain.getClassHashAt(this.pool.address, blockId)));
    if (!classes.every((classHash) => classHash && hexEquals(classHash, this.pool.classHash))) throw new Error('Unexpected STRK20 pool class');
    return first;
  }

  private async verifyUsdcMovement(txHash: string, accountAddress: string, amountUnits: bigint, direction: 'SHIELD' | 'WITHDRAW') {
    const tx = normalizeHex(txHash);
    const account = normalizeHex(accountAddress);
    if (tx === '0x0' || !validFelt(tx) || account === '0x0' || !validFelt(account, ADDRESS_LIMIT) ||
        hexEquals(account, this.pool.address) || amountUnits <= 0n || amountUnits >= (1n << 128n)) {
      throw new Error('Invalid STRK20 USDC movement');
    }
    await this.requireSepolia();
    const [receipt, independent] = await Promise.all([this.chain.getTransactionReceipt(tx), this.verifier.getTransactionReceipt(tx)]);
    if (!accepted(receipt, tx) || !accepted(independent, tx) || receipt.blockNumber !== independent.blockNumber ||
        !hexEquals(receipt.blockHash, independent.blockHash) || !sameEvents(receipt.events, independent.events)) return null;
    const blockHash = await this.requireCanonicalBlock(receipt.blockNumber, receipt.blockHash);

    const shield = direction === 'SHIELD';
    const poolEvents = receipt.events.filter((event) => hexEquals(event.fromAddress, this.pool.address));
    const [low, high] = splitU256(amountUnits);
    const movements = poolEvents.filter((event) => matchesFelts(event.keys, [shield ? DEPOSIT : WITHDRAWAL, account, USDC]));
    const transferKeys = shield ? [EVENT_KEYS.Transfer, account, this.pool.address] : [EVENT_KEYS.Transfer, this.pool.address, account];
    const transfers = receipt.events.filter((event) => hexEquals(event.fromAddress, USDC) &&
      matchesFelts(event.keys, transferKeys));
    const movement = movements[0];
    if (movements.length !== 1 || !movement || movement.data.length !== (shield ? 1 : 4) ||
        !hexEquals(movement.data.at(-1)!, low) || transfers.length !== 1 || !matchesFelts(transfers[0]!.data, [low, high])) return null;

    const noteEvents = poolEvents.filter((event) => event.keys.length === 2 &&
      hexEquals(event.keys[0]!, shield ? STRK20_ENCRYPTED_NOTE_SELECTOR : NOTE_USED) && event.data.length === (shield ? 1 : 0));
    const noteCount = new Set(noteEvents.map((event) => normalizeHex(event.keys[1]!))).size;
    if (noteCount === 0 || noteCount !== noteEvents.length) return null;
    const finalityStatus = receipt.finalityStatus === 'ACCEPTED_ON_L1' && independent.finalityStatus === 'ACCEPTED_ON_L1'
      ? 'ACCEPTED_ON_L1' as const : 'ACCEPTED_ON_L2' as const;
    const unexpectedUsdc = poolEvents.some((event) => event.keys.length > 0 &&
      (hexEquals(event.keys[0]!, DEPOSIT) || hexEquals(event.keys[0]!, WITHDRAWAL)) && event !== movement);
    if (unexpectedUsdc) return null;
    return { transactionHash: tx, blockNumber: receipt.blockNumber, blockHash, finalityStatus, noteCount };
  }

  async acceptedOperation(transactionHash: string) {
    const tx = normalizeHex(transactionHash);
    if (!validFelt(tx) || tx === '0x0') return null;
    await this.requireSepolia();
    const [receipt, witness] = await Promise.all([this.chain.getTransactionReceipt(tx), this.verifier.getTransactionReceipt(tx)]);
    if (!receipt || !witness || !hexEquals(receipt.transactionHash, tx) || !hexEquals(witness.transactionHash, tx) ||
        receipt.blockNumber === null || receipt.blockNumber !== witness.blockNumber ||
        !receipt.blockHash || !witness.blockHash || !hexEquals(receipt.blockHash, witness.blockHash) ||
        receipt.executionStatus !== 'SUCCEEDED' || witness.executionStatus !== 'SUCCEEDED') return null;
    return { block: { number: receipt.blockNumber, hash: normalizeHex(receipt.blockHash) } };
  }

  async revertedOperation(transactionHash: string) {
    const tx = normalizeHex(transactionHash);
    if (!validFelt(tx) || tx === '0x0') return null;
    await this.requireSepolia();
    const [receipt, witness] = await Promise.all([this.chain.getTransactionReceipt(tx), this.verifier.getTransactionReceipt(tx)]);
    const included = (value: StarknetTxReceipt | null) => value !== null && hexEquals(value.transactionHash, tx) &&
      value.executionStatus === 'REVERTED' && (value.finalityStatus === 'ACCEPTED_ON_L2' || value.finalityStatus === 'ACCEPTED_ON_L1');
    if (!receipt || !witness || !included(receipt) || !included(witness) || receipt.blockNumber === null ||
        receipt.blockNumber !== witness.blockNumber || !receipt.blockHash || !witness.blockHash ||
        !hexEquals(receipt.blockHash, witness.blockHash) || receipt.actualFee?.unit !== 'FRI' || witness.actualFee?.unit !== 'FRI' ||
        !hexEquals(receipt.actualFee.amount, witness.actualFee.amount) || !validFelt(receipt.actualFee.amount, 1n << 128n)) return null;
    const blockHash = await this.requireCanonicalBlock(receipt.blockNumber, receipt.blockHash);
    return { block: { number: receipt.blockNumber, hash: blockHash }, status: 'REVERTED' as const, gasFee: BigInt(receipt.actualFee.amount) };
  }

  async submissionLapsed(transactionHash: string, proofBlockNumber: number): Promise<boolean> {
    const { blockNumber, proofValidityBlocks } = await this.inspectDeployment();
    if (blockNumber <= proofBlockNumber + Number(proofValidityBlocks) + LAPSE_MARGIN_BLOCKS) return false;
    const receipts = await Promise.all([this.chain, this.verifier].map((rpc) => rpc.getTransactionReceipt(normalizeHex(transactionHash))));
    return receipts.every((receipt) => receipt === null);
  }

  async verifyPrivatePayment(input: { transactionHash: string; account: string; consumedNullifiers: string[]; changeNotes: string[] }) {
    const tx = normalizeHex(input.transactionHash);
    const account = normalizeHex(input.account);
    const nonzero = (value: string) => validFelt(value) && BigInt(value) !== 0n;
    if (!nonzero(tx) || !validFelt(account, ADDRESS_LIMIT) || account === '0x0' || input.consumedNullifiers.length === 0 ||
        !input.consumedNullifiers.every(nonzero) || !input.changeNotes.every(nonzero)) return null;
    await this.requireSepolia();
    const [receipt, witness] = await Promise.all([this.chain.getTransactionReceipt(tx), this.verifier.getTransactionReceipt(tx)]);
    if (!accepted(receipt, tx) || !accepted(witness, tx) || receipt.blockNumber !== witness.blockNumber ||
        !hexEquals(receipt.blockHash, witness.blockHash) || !sameEvents(receipt.events, witness.events)) return null;
    const blockHash = await this.requireCanonicalBlock(receipt.blockNumber, receipt.blockHash);
    const poolEvents = receipt.events.filter((event) => hexEquals(event.fromAddress, this.pool.address) && event.keys[0]);
    const ids = (selector: string) => poolEvents.filter((event) => hexEquals(event.keys[0]!, selector) && event.keys[1])
      .map((event) => normalizeHex(event.keys[1]!));
    const spent = ids(NOTE_USED).sort();
    const created = new Set(ids(STRK20_ENCRYPTED_NOTE_SELECTOR));
    const change = new Set(input.changeNotes.map(normalizeHex));
    if (!matchesFelts(spent, input.consumedNullifiers.map(normalizeHex).sort()) || ![...change].every((id) => created.has(id)) ||
        created.size <= change.size) return null;
    const exposed = poolEvents.some((event) => [DEPOSIT, WITHDRAWAL, hash.getSelectorFromName('OpenNoteCreated')]
      .some((selector) => hexEquals(event.keys[0]!, selector))) ||
      receipt.events.some((event) => hexEquals(event.fromAddress, USDC) && event.keys[0] && hexEquals(event.keys[0], EVENT_KEYS.Transfer));
    if (exposed) return null;
    const used = await Promise.all(input.consumedNullifiers.map((value) => this.readFelt('nullifier_exists', [value], blockHash)));
    if (used.some((value) => value !== '0x1')) return null;
    return { transactionHash: tx, blockNumber: receipt.blockNumber, blockHash };
  }

  async finalizedOperation(transactionHash: string) {
    const tx = normalizeHex(transactionHash);
    if (!validFelt(tx) || tx === '0x0') return null;
    await this.requireSepolia();
    const [receipt, witness] = await Promise.all([this.chain.getTransactionReceipt(tx), this.verifier.getTransactionReceipt(tx)]);
    if (!receipt || !witness || receipt.finalityStatus !== 'ACCEPTED_ON_L1' || witness.finalityStatus !== 'ACCEPTED_ON_L1' ||
        !hexEquals(receipt.transactionHash, tx) || !hexEquals(witness.transactionHash, tx) || receipt.blockNumber === null ||
        receipt.blockNumber !== witness.blockNumber || !receipt.blockHash || !witness.blockHash ||
        !hexEquals(receipt.blockHash, witness.blockHash) || receipt.executionStatus !== witness.executionStatus) return null;
    const blockHash = await this.requireCanonicalBlock(receipt.blockNumber, receipt.blockHash);
    const gasFee = receipt.actualFee?.unit === 'FRI' && witness.actualFee?.unit === 'FRI' &&
      validFelt(receipt.actualFee.amount, 1n << 128n) && validFelt(witness.actualFee.amount, 1n << 128n) &&
      hexEquals(receipt.actualFee.amount, witness.actualFee.amount) ? BigInt(receipt.actualFee.amount) : null;
    return { block: { number: receipt.blockNumber, hash: blockHash }, status: receipt.executionStatus, gasFee };
  }

  async verifySettlement(input: {
    direction: 'SHIELD' | 'TRANSFER' | 'WITHDRAW'; transactionHash: string; account: string; amountUnits: bigint;
    outputNotes: string[]; consumedNullifiers: string[]; maxPoolFee: bigint; maxGasFee: bigint; destination?: string;
  }) {
    const tx = normalizeHex(input.transactionHash);
    const account = normalizeHex(input.account);
    if (input.destination !== undefined && input.direction !== 'WITHDRAW') return null;
    if (!validFelt(tx) || tx === '0x0' || !validFelt(account, ADDRESS_LIMIT) || account === '0x0' ||
        input.outputNotes.some((value) => !validFelt(value) || BigInt(value) === 0n) ||
        input.consumedNullifiers.some((value) => !validFelt(value) || BigInt(value) === 0n) ||
        (input.direction === 'SHIELD' ? input.consumedNullifiers.length !== 0 : input.consumedNullifiers.length === 0) ||
        (input.direction !== 'WITHDRAW' && input.outputNotes.length === 0)) return null;
    await this.requireSepolia();
    const [receipt, witness] = await Promise.all([this.chain.getTransactionReceipt(tx), this.verifier.getTransactionReceipt(tx)]);
    if (!accepted(receipt, tx) || !accepted(witness, tx) || receipt.blockNumber !== witness.blockNumber ||
        receipt.finalityStatus !== 'ACCEPTED_ON_L1' || witness.finalityStatus !== 'ACCEPTED_ON_L1' ||
        !hexEquals(receipt.blockHash, witness.blockHash) || !sameEvents(receipt.events, witness.events) ||
        receipt.actualFee?.unit !== 'FRI' || witness.actualFee?.unit !== 'FRI' ||
        !validFelt(receipt.actualFee.amount, 1n << 128n) || !validFelt(witness.actualFee.amount, 1n << 128n) ||
        !hexEquals(receipt.actualFee.amount, witness.actualFee.amount)) return null;
    const blockHash = await this.requireCanonicalBlock(receipt.blockNumber, receipt.blockHash);
    const gasFee = BigInt(receipt.actualFee.amount);
    const [poolFeeValue, collector] = await Promise.all([
      this.readFelt('get_fee_amount', [], blockHash), this.readFelt('get_fee_collector', [], blockHash),
    ]);
    const poolFee = BigInt(poolFeeValue);
    if (gasFee > input.maxGasFee || poolFee > input.maxPoolFee || poolFee >= 1n << 128n) return null;
    if (poolFee > 0n) {
      const feeEvents = receipt.events.filter((event) => hexEquals(event.fromAddress, SEPOLIA_STRK.address) &&
        matchesFelts(event.keys, [EVENT_KEYS.Transfer, account, collector]));
      if (collector === '0x0' || feeEvents.length !== 1 || !matchesFelts(feeEvents[0]!.data, splitU256(poolFee))) return null;
    }
    const poolEvents = receipt.events.filter((event) => hexEquals(event.fromAddress, this.pool.address));
    const exactly = (selector: string, count: number, expected: string[]) => {
      const events = poolEvents.filter((event) => event.keys[0] && hexEquals(event.keys[0], selector));
      if (events.some((event) => event.keys.length !== 2 || event.data.length !== count)) return false;
      const ids = events.map((event) => normalizeHex(event.keys[1]!));
      return new Set(ids).size === ids.length && matchesFelts(ids.sort(), expected.map(normalizeHex).sort());
    };
    if (!exactly(STRK20_ENCRYPTED_NOTE_SELECTOR, 1, input.outputNotes) || !exactly(NOTE_USED, 0, input.consumedNullifiers) ||
        poolEvents.some((event) => event.keys[0] && hexEquals(event.keys[0], hash.getSelectorFromName('OpenNoteCreated')))) return null;
    const publicMovements = receipt.events.filter((event) => hexEquals(event.fromAddress, USDC) && event.keys.length === 3 &&
      hexEquals(event.keys[0]!, EVENT_KEYS.Transfer) &&
      (hexEquals(event.keys[1]!, this.pool.address) || hexEquals(event.keys[2]!, this.pool.address)));
    if (input.direction === 'TRANSFER') {
      if (publicMovements.length || poolEvents.some((event) => event.keys[0] &&
          (hexEquals(event.keys[0], DEPOSIT) || hexEquals(event.keys[0], WITHDRAWAL)))) return null;
    } else {
      if (publicMovements.length !== 1) return null;
      const movement = await this.verifyUsdcMovement(tx, input.destination ?? account, input.amountUnits, input.direction);
      if (movement?.finalityStatus !== 'ACCEPTED_ON_L1' || movement.blockHash !== blockHash) return null;
    }
    const nullifierStatus = await Promise.all(input.consumedNullifiers.map((value) => this.readFelt('nullifier_exists', [value], blockHash)));
    if (nullifierStatus.some((value) => value !== '0x1')) return null;
    return { transactionHash: tx, blockNumber: receipt.blockNumber, blockHash, gasFee, poolFee };
  }

  async verifyPublicUsdcShield(txHash: string, sourceAccount: string, amountUnits: bigint) {
    const evidence = await this.verifyUsdcMovement(txHash, sourceAccount, amountUnits, 'SHIELD');
    if (!evidence) return null;
    const { noteCount: encryptedOutputs, ...receipt } = evidence;
    return { ...receipt, encryptedOutputs };
  }

  async verifyPublicUsdcWithdrawal(txHash: string, destinationAccount: string, amountUnits: bigint) {
    const evidence = await this.verifyUsdcMovement(txHash, destinationAccount, amountUnits, 'WITHDRAW');
    if (!evidence) return null;
    const { noteCount: usedNotes, ...receipt } = evidence;
    return { ...receipt, usedNotes };
  }
}
