import {
  Account, Address, Asset, Contract, Keypair, Memo, Operation, Transaction, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr,
} from '@stellar/stellar-sdk';
import type { ConsolidationNetwork } from '@obiba/intents';
import { stroopsToAmount, type Sent, type TxStatus } from './stellar-withdrawals';

const PASSPHRASE = { testnet: 'Test SDF Network ; September 2015', mainnet: 'Public Global Stellar Network ; September 2015' } as const;
const TTL_SECONDS = 90;
const APPROVAL_LEDGERS = 400;

export interface SignedStep {
  hash: string;
  envelope: string;
  validUntil: number;
}

export class ApprovalMissing extends Error {}

export interface ConsolidationSource {
  readonly account: string;
  native(): Promise<bigint>;
  pay(destination: string, memoId: string, stroops: bigint): Promise<SignedStep>;
  exchange(units: bigint, maxNative: bigint): Promise<SignedStep>;
  approve(units: bigint): Promise<SignedStep>;
  burn(units: bigint, recipient: string): Promise<SignedStep>;
  send(envelope: string): Promise<Sent>;
  status(hash: string): Promise<TxStatus>;
}

export class RpcConsolidationSource implements ConsolidationSource {
  readonly account: string;
  private readonly usdc: Asset;
  private readonly held: Asset;
  private readonly token: string;
  private readonly passphrase: string;

  constructor(
    private readonly server: rpc.Server,
    network: 'testnet' | 'mainnet',
    private readonly net: ConsolidationNetwork,
    heldIssuer: string,
    private readonly signer: Keypair,
    private readonly back: { messageTransmitter: string; forwarder: string } | null = null,
  ) {
    this.account = signer.publicKey();
    this.passphrase = PASSPHRASE[network];
    this.usdc = new Asset('USDC', net.issuer);
    this.held = new Asset('USDC', heldIssuer);
    this.token = this.usdc.contractId(this.passphrase);
  }

  private async entries(): Promise<{ native: bigint; trusted: boolean }> {
    const id = this.signer.xdrAccountId();
    const account = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: id }));
    const line = xdr.LedgerKey.trustline(new xdr.LedgerKeyTrustLine({ accountId: id, asset: this.usdc.toTrustLineXDRObject() }));
    const found = new Map((await this.server.getLedgerEntries(account, line)).entries.map((e) => [e.key.toXDR('base64'), e.val]));
    const own = found.get(account.toXDR('base64'));
    return { native: own && own.type === 'account' ? BigInt(own.account.balance) : 0n, trusted: found.has(line.toXDR('base64')) };
  }

  async native(): Promise<bigint> {
    return (await this.entries()).native;
  }

  private async builder(fee: string): Promise<TransactionBuilder> {
    const loaded = await this.server.getAccount(this.account);
    return new TransactionBuilder(new Account(loaded.accountId(), loaded.sequenceNumber()), { fee, networkPassphrase: this.passphrase });
  }

  private seal(tx: Transaction): SignedStep {
    tx.sign(this.signer);
    return { hash: Buffer.from(tx.hash()).toString('hex'), envelope: tx.toXDR(), validUntil: Number(tx.timeBounds?.maxTime ?? 0) };
  }

  async pay(destination: string, memoId: string, stroops: bigint): Promise<SignedStep> {
    return this.seal((await this.builder('1000'))
      .addOperation(Operation.payment({ destination, asset: this.held, amount: stroopsToAmount(stroops) }))
      .addMemo(Memo.id(memoId)).setTimeout(TTL_SECONDS).build());
  }

  async exchange(units: bigint, maxNative: bigint): Promise<SignedStep> {
    const { trusted } = await this.entries();
    const builder = await this.builder('1000');
    if (!trusted) builder.addOperation(Operation.changeTrust({ asset: this.usdc }));
    return this.seal(builder.addOperation(Operation.pathPaymentStrictReceive({
      sendAsset: Asset.native(), sendMax: stroopsToAmount(maxNative), destination: this.account, destAsset: this.usdc,
      destAmount: stroopsToAmount(units * 10n), path: [],
    })).setTimeout(TTL_SECONDS).build());
  }

  private async invoke(contract: string, method: string, args: xdr.ScVal[]): Promise<SignedStep> {
    const tx = (await this.builder('100000')).addOperation(new Contract(contract).call(method, ...args)).setTimeout(TTL_SECONDS).build();
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      if (method === 'deposit_for_burn' && /Error\(Contract, #(9|10)\)/.test(sim.error)) throw new ApprovalMissing('approval missing');
      throw new Error(`${method} refused`);
    }
    return this.seal(rpc.assembleTransaction(tx, sim).build());
  }

  async approve(units: bigint): Promise<SignedStep> {
    const { sequence } = await this.server.getLatestLedger();
    return this.invoke(this.token, 'approve', [
      Address.fromString(this.account).toScVal(), Address.fromString(this.net.tokenMessenger).toScVal(),
      nativeToScVal(units * 10n, { type: 'i128' }), nativeToScVal(sequence + APPROVAL_LEDGERS, { type: 'u32' }),
    ]);
  }

  async burn(units: bigint, recipient: string): Promise<SignedStep> {
    const bytes = (value: bigint) => xdr.ScVal.scvBytes(Buffer.from(value.toString(16).padStart(64, '0'), 'hex'));
    return this.invoke(this.net.tokenMessenger, 'deposit_for_burn', [
      Address.fromString(this.account).toScVal(), nativeToScVal(units * 10n, { type: 'i128' }),
      nativeToScVal(this.net.destinationDomain, { type: 'u32' }), bytes(BigInt(recipient)), Address.fromString(this.token).toScVal(), bytes(0n),
      nativeToScVal(0n, { type: 'i128' }), nativeToScVal(1000, { type: 'u32' }),
    ]);
  }

  async trusts(account: string): Promise<boolean> {
    if (account === this.usdc.getIssuer()) return true;
    const key = xdr.LedgerKey.trustline(new xdr.LedgerKeyTrustLine({ accountId: Keypair.fromPublicKey(account).xdrAccountId(), asset: this.usdc.toTrustLineXDRObject() }));
    const entry = (await this.server.getLedgerEntries(key)).entries[0]?.val;
    return entry?.type === 'trustline' && (entry.trustLine.flags & 1) === 1;
  }

  async trust(): Promise<SignedStep> {
    return this.seal((await this.builder('1000')).addOperation(Operation.changeTrust({ asset: this.usdc })).setTimeout(TTL_SECONDS).build());
  }

  async claimed(nonce: string): Promise<boolean> {
    const { messageTransmitter } = this.returns();
    const tx = (await this.builder('100000')).addOperation(new Contract(messageTransmitter).call('is_nonce_used', xdr.ScVal.scvBytes(Buffer.from(nonce, 'hex')))).setTimeout(TTL_SECONDS).build();
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim) || !sim.result) throw new Error('claim check refused');
    return scValToNative(sim.result.retval) === true;
  }

  async claim(message: string, attestation: string): Promise<SignedStep> {
    const bytes = (hex: string) => xdr.ScVal.scvBytes(Buffer.from(hex.replace(/^0x/, ''), 'hex'));
    return this.invoke(this.returns().forwarder, 'mint_and_forward', [bytes(message), bytes(attestation)]);
  }

  private returns(): { messageTransmitter: string; forwarder: string } {
    if (!this.back) throw new Error('return moves not configured');
    return this.back;
  }

  async send(envelope: string): Promise<Sent> {
    const sent = await this.server.sendTransaction(new Transaction(envelope, this.passphrase));
    if (sent.status === 'PENDING') return 'pending';
    if (sent.status === 'DUPLICATE') return 'duplicate';
    return sent.status === 'TRY_AGAIN_LATER' ? 'retry' : 'rejected';
  }

  async status(hash: string): Promise<TxStatus> {
    const got = await this.server.getTransaction(hash);
    const closeTime = Number(got.latestLedgerCloseTime);
    if (got.status === rpc.Api.GetTransactionStatus.NOT_FOUND) return { state: 'missing', ledger: null, fee: null, closeTime };
    return { state: got.status === rpc.Api.GetTransactionStatus.SUCCESS ? 'success' : 'failed', ledger: got.ledger, fee: null, closeTime };
  }
}
