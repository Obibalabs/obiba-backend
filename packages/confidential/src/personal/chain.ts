import { Account, Address, BASE_FEE, Keypair, Operation, Transaction, TransactionBuilder, authorizeEntry, nativeToScVal, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';

export class ChainFailed extends Error {}

export interface ChainAccount {
  spendingKey: string;
  viewingKey: string;
  spendable: string;
  receiving: string;
  auditorId: number;
}

export interface PersonalChain {
  latestLedger(): Promise<number>;
  accountExists(account: string): Promise<boolean>;
  createAccount(account: string): Promise<string>;
  auditorAccount(auditorId: number): Promise<string | null>;
  auditorKey(auditorId: number): Promise<string | null>;
  bindAuditorKey(auditorId: number, point: string, account: string): Promise<string>;
  membershipPending(account: string): Promise<boolean>;
  allowRegistration(account: string, auditorId: number, groupId: number, expiryLedger: number, grantId: Buffer): Promise<string>;
  confidentialAccount(account: string): Promise<ChainAccount | null>;
}

export interface ChainSigners {
  funder: Keypair;
  registrar: Keypair;
  owner: Keypair;
}

function hex(value: xdr.ScVal): string {
  if (value.type !== 'scvBytes') throw new ChainFailed('expected bytes');
  return Buffer.from(value.bytes.value).toString('hex');
}

function field(map: xdr.ScMapEntry[], name: string): xdr.ScVal {
  const entry = map.find((e) => e.key.type === 'scvSymbol' && e.key.sym.toString() === name);
  if (!entry) throw new ChainFailed(`missing ${name}`);
  return entry.val;
}

export class SorobanPersonalChain implements PersonalChain {
  constructor(
    private readonly server: rpc.Server,
    private readonly passphrase: string,
    private readonly token: string,
    private readonly auditor: string,
    private readonly signers: ChainSigners,
    private readonly startingBalance = '2',
    private readonly confirmSeconds = 60,
  ) {}

  private ledger: { value: number; at: number } | null = null;

  async latestLedger(): Promise<number> {
    if (this.ledger && Date.now() - this.ledger.at < 2_000) return this.ledger.value;
    const value = (await this.server.getLatestLedger()).sequence;
    this.ledger = { value, at: Date.now() };
    return value;
  }

  async accountExists(account: string): Promise<boolean> {
    try {
      await this.server.getAccount(account);
      return true;
    } catch (error) {
      if (/not found/i.test(String((error as Error)?.message))) return false;
      throw error;
    }
  }

  async createAccount(account: string): Promise<string> {
    const funder = this.signers.funder;
    const source = await this.server.getAccount(funder.publicKey());
    const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: this.passphrase })
      .addOperation(Operation.createAccount({ destination: account, startingBalance: this.startingBalance }))
      .setTimeout(60)
      .build();
    tx.sign(funder);
    return this.send(tx);
  }

  async auditorAccount(auditorId: number): Promise<string | null> {
    const value = await this.view(this.auditor, 'account_of', [xdr.ScVal.scvU32(auditorId)]);
    return value.type === 'scvVoid' ? null : Address.fromScVal(value).toString();
  }

  async auditorKey(auditorId: number): Promise<string | null> {
    try {
      return hex(this.unwrap(await this.view(this.auditor, 'get_key', [xdr.ScVal.scvU32(auditorId)])));
    } catch (error) {
      if (error instanceof ChainFailed) return null;
      throw error;
    }
  }

  bindAuditorKey(auditorId: number, point: string, account: string): Promise<string> {
    const registrar = this.signers.registrar;
    return this.invoke(registrar, this.auditor, 'add_account_key', [
      xdr.ScVal.scvU32(auditorId),
      xdr.ScVal.scvBytes(Buffer.from(point, 'hex')),
      new Address(account).toScVal(),
      new Address(registrar.publicKey()).toScVal(),
    ], []);
  }

  depositFrom(source: Keypair, account: string, units: bigint): Promise<string> {
    return this.invoke(source, this.token, 'deposit_with_receipt', [
      new Address(source.publicKey()).toScVal(),
      new Address(account).toScVal(),
      nativeToScVal(units, { type: 'i128' }),
    ], []);
  }

  async prepareDeposit(source: Keypair, account: string, units: bigint): Promise<{ envelope: string; hash: string }> {
    const tx = await this.prepareInvoke(source, this.token, 'deposit_with_receipt', [
      new Address(source.publicKey()).toScVal(),
      new Address(account).toScVal(),
      nativeToScVal(units, { type: 'i128' }),
    ], []);
    return { envelope: tx.toXDR(), hash: Buffer.from(tx.hash()).toString('hex') };
  }

  async settleDeposit(envelope: string): Promise<'sent' | 'failed' | 'sending'> {
    const tx = new Transaction(envelope, this.passphrase);
    const got = await this.server.getTransaction(Buffer.from(tx.hash()).toString('hex'));
    if (got.status === rpc.Api.GetTransactionStatus.FAILED) return 'failed';
    if (got.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      const value = got.returnValue;
      if (!value || value.type !== 'scvVec') throw new ChainFailed('missing deposit result');
      const result = value.vec?.[0];
      if (!result || result.type !== 'scvSymbol') throw new ChainFailed('invalid deposit result');
      const receipt = result.sym.toString();
      if (receipt === 'Deposited') return 'sent';
      if (receipt === 'PoolCapUnset' || receipt === 'PoolCapExceeded') return 'failed';
      throw new ChainFailed('unknown deposit result');
    }
    const maxTime = Number(tx.timeBounds?.maxTime ?? 0);
    if (maxTime > 0 && Number(got.latestLedgerCloseTime) > maxTime) {
      return Number(got.oldestLedgerCloseTime) <= maxTime - 60 ? 'failed' : 'sending';
    }
    await this.server.sendTransaction(tx);
    return 'sending';
  }

  async membershipPending(account: string): Promise<boolean> {
    const value = await this.view(this.token, 'registration_allowance', [new Address(account).toScVal()]);
    return value.type !== 'scvVoid';
  }

  allowRegistration(account: string, auditorId: number, groupId: number, expiryLedger: number, grantId: Buffer): Promise<string> {
    return this.invoke(this.signers.registrar, this.token, 'allow_registration', [
      new Address(account).toScVal(),
      xdr.ScVal.scvU32(auditorId),
      xdr.ScVal.scvU32(groupId),
      xdr.ScVal.scvU32(expiryLedger),
      xdr.ScVal.scvBytes(grantId),
      new Address(this.signers.registrar.publicKey()).toScVal(),
      new Address(this.signers.owner.publicKey()).toScVal(),
    ], [this.signers.owner]);
  }

  async assetBalance(asset: string, holder: string): Promise<bigint> {
    return BigInt(scValToNative(await this.view(asset, 'balance', [new Address(holder).toScVal()])) as bigint);
  }

  async confidentialAccount(account: string): Promise<ChainAccount | null> {
    let value: xdr.ScVal;
    try {
      value = await this.view(this.token, 'confidential_balance', [new Address(account).toScVal()]);
    } catch (error) {
      if (error instanceof ChainFailed) return null;
      throw error;
    }
    if (value.type !== 'scvMap') throw new ChainFailed('expected a record');
    const map = value.map ?? [];
    const auditorId = field(map, 'auditor_id');
    if (auditorId.type !== 'scvU32') throw new ChainFailed('expected an auditor id');
    return {
      spendingKey: hex(field(map, 'spending_public_key')),
      viewingKey: hex(field(map, 'viewing_public_key')),
      spendable: hex(field(map, 'spendable_commitment')),
      receiving: hex(field(map, 'receiving_commitment')),
      auditorId: auditorId.u32,
    };
  }

  private unwrap(value: xdr.ScVal): xdr.ScVal {
    if (value.type === 'scvVoid') throw new ChainFailed('empty');
    return value;
  }

  private operation(contract: string, fn: string, args: xdr.ScVal[], auth: xdr.SorobanAuthorizationEntry[] = []) {
    return Operation.invokeHostFunction({
      func: xdr.HostFunction.hostFunctionTypeInvokeContract(
        new xdr.InvokeContractArgs({ contractAddress: Address.fromString(contract).toScAddress(), functionName: fn, args }),
      ),
      auth,
    });
  }

  private async view(contract: string, fn: string, args: xdr.ScVal[]): Promise<xdr.ScVal> {
    const tx = new TransactionBuilder(new Account(this.signers.funder.publicKey(), '0'), { fee: BASE_FEE, networkPassphrase: this.passphrase })
      .addOperation(this.operation(contract, fn, args))
      .setTimeout(30)
      .build();
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new ChainFailed(sim.error);
    if (!sim.result) throw new ChainFailed('no result');
    return sim.result.retval;
  }

  private async invoke(source: Keypair, contract: string, fn: string, args: xdr.ScVal[], cosigners: Keypair[]): Promise<string> {
    return this.send(await this.prepareInvoke(source, contract, fn, args, cosigners));
  }

  private async prepareInvoke(source: Keypair, contract: string, fn: string, args: xdr.ScVal[], cosigners: Keypair[]): Promise<Transaction> {
    const build = async (auth: xdr.SorobanAuthorizationEntry[]) =>
      new TransactionBuilder(await this.server.getAccount(source.publicKey()), { fee: BASE_FEE, networkPassphrase: this.passphrase })
        .addOperation(this.operation(contract, fn, args, auth))
        .setTimeout(60)
        .build();
    const first = await this.server.simulateTransaction(await build([]));
    if (rpc.Api.isSimulationError(first)) throw new ChainFailed(first.error);
    const until = (await this.latestLedger()) + 60;
    const signed: xdr.SorobanAuthorizationEntry[] = [];
    for (const entry of first.result?.auth ?? []) {
      const credentials = entry.credentials;
      if (credentials.type === 'sorobanCredentialsSourceAccount') {
        signed.push(entry);
        continue;
      }
      if (credentials.type !== 'sorobanCredentialsAddress' && credentials.type !== 'sorobanCredentialsAddressV2') throw new ChainFailed('unsupported authorization');
      const who = Address.fromScAddress(credentials.value.address).toString();
      const signer = cosigners.find((k) => k.publicKey() === who);
      if (!signer) throw new ChainFailed('unexpected signer');
      signed.push(await authorizeEntry(entry, signer, until, this.passphrase));
    }
    const tx = await build(signed);
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new ChainFailed(sim.error);
    const ready = rpc.assembleTransaction(tx, sim).build();
    ready.sign(source);
    return ready;
  }

  private async send(tx: ReturnType<TransactionBuilder['build']>): Promise<string> {
    const sent = await this.server.sendTransaction(tx);
    if (sent.status === 'ERROR' || sent.status === 'TRY_AGAIN_LATER') throw new ChainFailed(`send ${sent.status}`);
    const deadline = Date.now() + this.confirmSeconds * 1000;
    while (Date.now() < deadline) {
      const got = await this.server.getTransaction(sent.hash);
      if (got.status === rpc.Api.GetTransactionStatus.SUCCESS) return sent.hash;
      if (got.status === rpc.Api.GetTransactionStatus.FAILED) throw new ChainFailed('transaction failed');
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new ChainFailed('confirmation timed out');
  }
}
