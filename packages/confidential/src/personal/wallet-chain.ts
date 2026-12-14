import { Account, Address, Asset, BASE_FEE, Keypair, Memo, Operation, Transaction, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import { ChainFailed } from './chain';

export interface WalletAsset {
  code: string;
  issuer: string;
  sac: string;
}

export interface WalletSnapshot {
  exists: boolean;
  native: bigint;
  subentries: number;
  sponsoring: number;
  sponsored: number;
  sellingNative: bigint;
  trustline: boolean;
  authorized: boolean;
  usdc: bigint;
}

export type EnvelopeSent = 'pending' | 'duplicate' | 'retry' | 'rejected';
export type TxOutcome = 'success' | 'failed' | 'pending';

export interface WalletChain {
  latestLedger(): Promise<number>;
  snapshot(account: string, asset: WalletAsset): Promise<WalletSnapshot>;
  prepareTopUp(account: string, stroops: bigint): Promise<{ envelope: string; hash: string }>;
  prepareTrustline(account: string, asset: WalletAsset, ttlSeconds: number): Promise<{ envelope: string; hash: string }>;
  preparePayment(account: string, destination: string, stroops: bigint, memoId: string, ttlSeconds: number): Promise<{ envelope: string; hash: string }>;
  send(envelope: string): Promise<EnvelopeSent>;
  outcome(hash: string): Promise<TxOutcome>;
  shieldAuth(account: string, token: string, units: bigint): Promise<string>;
}

export const BASE_RESERVE = 5_000_000n;
export const FEE_HEADROOM = 1_000_000n;
const AUTHORIZED = 1;

export function trustlineReserve(s: WalletSnapshot): bigint {
  return BigInt(2 + s.subentries + 1 + s.sponsoring - s.sponsored) * BASE_RESERVE + s.sellingNative + FEE_HEADROOM;
}

export function spendableNative(s: WalletSnapshot): bigint {
  return s.native - BigInt(2 + s.subentries + s.sponsoring - s.sponsored) * BASE_RESERVE - s.sellingNative - FEE_HEADROOM;
}

export function xlmAmount(stroops: bigint): string {
  const s = stroops.toString().padStart(8, '0');
  return `${s.slice(0, -7)}.${s.slice(-7)}`;
}

function accountKey(account: string): xdr.LedgerKey {
  return xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(account).xdrAccountId() }));
}

function trustKey(account: string, asset: WalletAsset): xdr.LedgerKey {
  return xdr.LedgerKey.trustline(
    new xdr.LedgerKeyTrustLine({ accountId: Keypair.fromPublicKey(account).xdrAccountId(), asset: new Asset(asset.code, asset.issuer).toTrustLineXDRObject() }),
  );
}

export async function resolveWalletAsset(server: rpc.Server, passphrase: string, token: string, viewAccount: string): Promise<WalletAsset> {
  const call = async (contract: string, fn: string): Promise<xdr.ScVal> => {
    const tx = new TransactionBuilder(new Account(viewAccount, '0'), { fee: BASE_FEE, networkPassphrase: passphrase })
      .addOperation(Operation.invokeContractFunction({ contract, function: fn, args: [] }))
      .setTimeout(30)
      .build();
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim) || !sim.result) throw new ChainFailed(`${fn} unavailable`);
    return sim.result.retval;
  };
  const sac = Address.fromScVal(await call(token, 'underlying_asset')).toString();
  const name = scValToNative(await call(sac, 'name'));
  const match = typeof name === 'string' ? /^([A-Za-z0-9]{1,12}):(G[A-Z2-7]{55})$/.exec(name) : null;
  if (!match) throw new ChainFailed('underlying asset is not an issued asset');
  const asset = { code: match[1]!, issuer: match[2]!, sac };
  if (new Asset(asset.code, asset.issuer).contractId(passphrase) !== sac) throw new ChainFailed('underlying asset does not match its contract');
  return asset;
}

export class SorobanWalletChain implements WalletChain {
  constructor(
    private readonly server: rpc.Server,
    private readonly passphrase: string,
    private readonly funder: Keypair | null,
    private readonly simulationSource: string,
  ) {}

  async latestLedger(): Promise<number> {
    return (await this.server.getLatestLedger()).sequence;
  }

  async snapshot(account: string, asset: WalletAsset): Promise<WalletSnapshot> {
    const aKey = accountKey(account);
    const tKey = trustKey(account, asset);
    const res = await this.server.getLedgerEntries(aKey, tKey);
    const found = new Map(res.entries.map((e) => [e.key.toXDR('base64'), e.val]));
    const acc = found.get(aKey.toXDR('base64'));
    const out: WalletSnapshot = { exists: false, native: 0n, subentries: 0, sponsoring: 0, sponsored: 0, sellingNative: 0n, trustline: false, authorized: false, usdc: 0n };
    if (!acc || acc.type !== 'account') return out;
    const entry = acc.account;
    out.exists = true;
    out.native = BigInt(entry.balance);
    out.subentries = entry.numSubEntries;
    if (entry.ext.type === 'v1') {
      out.sellingNative = BigInt(entry.ext.v1.liabilities.selling);
      const ext2 = entry.ext.v1.ext;
      if (ext2.type === 'v2') {
        out.sponsored = ext2.v2.numSponsored;
        out.sponsoring = ext2.v2.numSponsoring;
      }
    }
    const line = found.get(tKey.toXDR('base64'));
    if (line && line.type === 'trustline') {
      out.trustline = true;
      out.authorized = (line.trustLine.flags & AUTHORIZED) === AUTHORIZED;
      out.usdc = BigInt(line.trustLine.balance);
    }
    return out;
  }

  async prepareTopUp(account: string, stroops: bigint): Promise<{ envelope: string; hash: string }> {
    if (!this.funder) throw new ChainFailed('no funder');
    if (stroops <= 0n) throw new ChainFailed('nothing to fund');
    const source = await this.server.getAccount(this.funder.publicKey());
    const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: this.passphrase })
      .addOperation(Operation.payment({ destination: account, asset: Asset.native(), amount: xlmAmount(stroops) }))
      .setTimeout(120)
      .build();
    tx.sign(this.funder);
    return { envelope: tx.toXDR(), hash: Buffer.from(tx.hash()).toString('hex') };
  }

  async prepareTrustline(account: string, asset: WalletAsset, ttlSeconds: number): Promise<{ envelope: string; hash: string }> {
    const source = await this.server.getAccount(account);
    const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: this.passphrase })
      .addOperation(Operation.changeTrust({ asset: new Asset(asset.code, asset.issuer) }))
      .setTimeout(ttlSeconds)
      .build();
    return { envelope: tx.toXDR(), hash: Buffer.from(tx.hash()).toString('hex') };
  }

  async preparePayment(account: string, destination: string, stroops: bigint, memoId: string, ttlSeconds: number): Promise<{ envelope: string; hash: string }> {
    const source = await this.server.getAccount(account);
    const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: this.passphrase })
      .addOperation(Operation.payment({ destination, asset: Asset.native(), amount: xlmAmount(stroops) }))
      .addMemo(Memo.id(memoId))
      .setTimeout(ttlSeconds)
      .build();
    return { envelope: tx.toXDR(), hash: Buffer.from(tx.hash()).toString('hex') };
  }

  async send(envelope: string): Promise<EnvelopeSent> {
    const sent = await this.server.sendTransaction(new Transaction(envelope, this.passphrase));
    if (sent.status === 'PENDING') return 'pending';
    if (sent.status === 'DUPLICATE') return 'duplicate';
    if (sent.status === 'TRY_AGAIN_LATER') return 'retry';
    return 'rejected';
  }

  async outcome(hash: string): Promise<TxOutcome> {
    const got = await this.server.getTransaction(hash);
    if (got.status === rpc.Api.GetTransactionStatus.SUCCESS) return 'success';
    if (got.status === rpc.Api.GetTransactionStatus.FAILED) return 'failed';
    return 'pending';
  }

  async shieldAuth(account: string, token: string, units: bigint): Promise<string> {
    const holder = new Address(account).toScVal();
    const tx = new TransactionBuilder(new Account(this.simulationSource, '0'), { fee: BASE_FEE, networkPassphrase: this.passphrase })
      .addOperation(Operation.invokeContractFunction({ contract: token, function: 'deposit', args: [holder, holder, nativeToScVal(units, { type: 'i128' })] }))
      .setTimeout(30)
      .build();
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim) || !sim.result) throw new ChainFailed('deposit cannot run');
    const entries = sim.result.auth.filter((e) => e.credentials.type !== 'sorobanCredentialsSourceAccount');
    if (entries.length !== 1) throw new ChainFailed('unexpected authorization');
    return entries[0]!.toXDR('base64');
  }
}
