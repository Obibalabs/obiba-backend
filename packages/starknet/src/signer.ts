import fs from 'node:fs';
import path from 'node:path';
import { Account, RpcProvider, ec, type Call } from 'starknet';
import { STARKNET_SEPOLIA_CHAIN_ID, hexEquals, normalizeHex } from './assets';
import type { RelayerSubmitter } from './rpc';
import type { StarknetCallPayload } from './types';

export const STARKNET_MAINNET_CHAIN_ID = '0x534e5f4d41494e';
const STARKNET_CURVE_ORDER = 0x0800000000000010ffffffffffffffffb781126dcae7b2321e66a241adc64d2fn;

export function starknetNetworkForChainId(chainId: string): 'starknet' | 'starknet-sepolia' {
  if (hexEquals(chainId, STARKNET_SEPOLIA_CHAIN_ID)) return 'starknet-sepolia';
  if (hexEquals(chainId, STARKNET_MAINNET_CHAIN_ID)) return 'starknet';
  throw new Error('Unsupported Starknet chain ID');
}

export function parseStarknetPrivateKey(raw: string): string {
  const trimmed = raw.trim();
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(trimmed)) {
    throw new Error('Invalid Starknet relayer key format');
  }
  const value = BigInt(trimmed);
  if (value <= 0n || value >= STARKNET_CURVE_ORDER) {
    throw new Error('Starknet relayer key out of curve bounds');
  }
  return `0x${value.toString(16)}`;
}

export interface LoadStarknetKeyOptions {
  keyFile?: string;
  credentialName?: string;
  privateKeyEnv?: string;
  nodeEnv?: string;
  credentialsDir?: string;
}

export interface LoadedStarknetKey {
  privateKey: string;
  source: 'credential' | 'key_file' | 'env';
}

function readProtectedKeyFile(filePath: string): string {
  const st = fs.statSync(filePath);
  if (!st.isFile()) {
    throw new Error('Starknet relayer key path is not a regular file');
  }
  if (process.platform !== 'win32' && (st.mode & 0o027) !== 0) {
    throw new Error('Starknet relayer key file permissions are too open');
  }
  if (st.size <= 0 || st.size > 256) {
    throw new Error('Starknet relayer key file size is invalid');
  }
  return parseStarknetPrivateKey(fs.readFileSync(filePath, 'utf8'));
}

export function loadStarknetRelayerKey(opts: LoadStarknetKeyOptions): LoadedStarknetKey | null {
  if (opts.keyFile) {
    return { privateKey: readProtectedKeyFile(opts.keyFile), source: 'key_file' };
  }
  const credDir = opts.credentialsDir ?? process.env.CREDENTIALS_DIRECTORY;
  const credName = opts.credentialName ?? 'starknet_relayer_key';
  if (credDir) {
    const candidate = path.join(credDir, credName);
    if (fs.existsSync(candidate)) {
      return { privateKey: readProtectedKeyFile(candidate), source: 'credential' };
    }
  }
  if (opts.privateKeyEnv) {
    if (opts.nodeEnv === 'production') {
      throw new Error('Production Starknet relayer must load its key from a credential or key file');
    }
    return { privateKey: parseStarknetPrivateKey(opts.privateKeyEnv), source: 'env' };
  }
  return null;
}

export interface AccountRelayerSubmitterConfig {
  rpcUrl: string;
  chainId: string;
  relayerAddress: string;
  privateKey: string;
  cairoVersion?: '0' | '1';
}

export interface StarknetRelayerBinding {
  chainId: string;
  network: 'starknet' | 'starknet-sepolia';
  relayerAddress: string;
  publicKey: string;
}

export class RelayerOutOfGas extends Error {
  constructor() {
    super('Starknet relayer needs more gas');
    this.name = 'RelayerOutOfGas';
  }
}

const OUT_OF_GAS = /^\s*(53|54|55): .*(insufficient account balance|exceed(s|ed)? (the )?(account )?balance|balance is smaller)/is;

export function relayerFailureText(raw: string): string {
  const at = raw.search(/\n\s*-?\d+: /);
  return raw.startsWith('RPC:') && at > 0 ? raw.slice(at).trim() : raw;
}

export function isOutOfGas(err: unknown): boolean {
  return OUT_OF_GAS.test(relayerFailureText(err instanceof Error ? err.message : String(err)));
}

export class AccountRelayerSubmitter implements RelayerSubmitter {
  private readonly provider: RpcProvider;
  private readonly account: Account;
  private readonly relayerAddress: string;
  private readonly expectedChainId: string;
  private readonly expectedPublicKey: string;
  private readonly secretKey: string;
  private verified = false;
  private lastSubmittedNonce: bigint | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(cfg: AccountRelayerSubmitterConfig) {
    this.secretKey = parseStarknetPrivateKey(cfg.privateKey);
    this.relayerAddress = normalizeHex(cfg.relayerAddress);
    this.expectedChainId = normalizeHex(cfg.chainId);
    starknetNetworkForChainId(this.expectedChainId);
    this.expectedPublicKey = normalizeHex(ec.starkCurve.getStarkKey(this.secretKey));
    this.provider = new RpcProvider({ nodeUrl: cfg.rpcUrl });
    this.account = new Account({
      provider: this.provider,
      address: this.relayerAddress,
      signer: this.secretKey,
      cairoVersion: cfg.cairoVersion ?? '1',
    });
  }

  get address(): string {
    return this.relayerAddress;
  }

  get publicKey(): string {
    return this.expectedPublicKey;
  }

  get chainId(): string {
    return this.expectedChainId;
  }

  private sanitize(err: unknown): string {
    const raw = err instanceof Error ? err.message : String(err);
    const cleaned = relayerFailureText(raw)
      .replaceAll(this.secretKey, '[REDACTED]')
      .replaceAll(this.secretKey.slice(2), '[REDACTED]');
    return cleaned.slice(0, 180);
  }

  private async readOnChainPublicKey(): Promise<string> {
    for (const entrypoint of ['get_public_key', 'getPublicKey']) {
      try {
        const res = await this.provider.callContract({
          contractAddress: this.relayerAddress,
          entrypoint,
          calldata: [],
        });
        if (res.length > 0 && res[0]) {
          return normalizeHex(res[0]);
        }
      } catch {}
    }
    throw new Error('Unable to read on-chain public key for Starknet relayer account');
  }

  async verifyBinding(): Promise<StarknetRelayerBinding> {
    try {
      const rpcChainId = normalizeHex(await this.provider.getChainId());
      if (!hexEquals(rpcChainId, this.expectedChainId)) {
        throw new Error(`Starknet RPC chain ID mismatch: expected ${this.expectedChainId}, got ${rpcChainId}`);
      }
      const classHash = await this.provider.getClassHashAt(this.relayerAddress);
      if (!classHash || BigInt(classHash) === 0n) {
        throw new Error('Starknet relayer account contract is not deployed');
      }
      const onChainPubKey = await this.readOnChainPublicKey();
      if (!hexEquals(onChainPubKey, this.expectedPublicKey)) {
        throw new Error('Starknet relayer key does not match on-chain account public key');
      }
      this.verified = true;
      return {
        chainId: this.expectedChainId,
        network: starknetNetworkForChainId(this.expectedChainId),
        relayerAddress: this.relayerAddress,
        publicKey: this.expectedPublicKey,
      };
    } catch (err) {
      this.verified = false;
      throw new Error(this.sanitize(err));
    }
  }

  private async fetchRpcNonce(): Promise<bigint> {
    try {
      return BigInt(await this.account.getNonce('pre_confirmed'));
    } catch {
      return BigInt(await this.account.getNonce('latest'));
    }
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async submit(input: {
    actorAddress: string;
    calls: StarknetCallPayload[];
    opId: string;
    outsideNonce: string | null;
  }): Promise<{ txHash: string }> {
    if (!input.calls.length) {
      throw new Error('No Starknet calls provided');
    }
    return this.enqueue(async () => {
      if (!this.verified) {
        await this.verifyBinding();
      }
      const formatted: Call[] = input.calls.map((c) => ({
        contractAddress: normalizeHex(c.contractAddress),
        entrypoint: c.entrypoint,
        calldata: c.calldata.map((v) => normalizeHex(v)),
      }));
      const rpcNonce = await this.fetchRpcNonce();
      const nonce =
        this.lastSubmittedNonce !== null && rpcNonce <= this.lastSubmittedNonce
          ? this.lastSubmittedNonce + 1n
          : rpcNonce;
      try {
        const res = await this.account.execute(formatted, { nonce });
        this.lastSubmittedNonce = nonce;
        return { txHash: normalizeHex(res.transaction_hash) };
      } catch (err) {
        const msg = this.sanitize(err);
        if (isOutOfGas(err)) throw new RelayerOutOfGas();
        if (/invalid transaction nonce|nonce/i.test(msg)) {
          this.lastSubmittedNonce = null;
          try {
            const freshNonce = await this.fetchRpcNonce();
            const retryRes = await this.account.execute(formatted, { nonce: freshNonce });
            this.lastSubmittedNonce = freshNonce;
            return { txHash: normalizeHex(retryRes.transaction_hash) };
          } catch (retryErr) {
            throw isOutOfGas(retryErr) ? new RelayerOutOfGas() : new Error(this.sanitize(retryErr));
          }
        }
        throw new Error(msg);
      }
    });
  }
}
