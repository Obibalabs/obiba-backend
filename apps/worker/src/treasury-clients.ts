import { GoogleAuth } from 'google-auth-library';
import type { IntentsPayoutLine, PasskeyApproval, TreasuryOrder } from '@obiba/domain';
import type { QuoteResponse, RawEd25519SignedPayload } from '@obiba/intents';
import { actions, buildSignedTx, isFailure, neverIncluded, RpcError, type NearRpc, type NonceSource, type Signer } from '@obiba/near';

const TGAS = 1_000_000_000_000n;
const GAS = { register_business: 30n, approve_order: 100n, open_run: 30n, fund_run: 200n, close_run: 30n, begin_recovery: 60n, complete_recovery: 30n } as const;

export interface TreasuryOrderState {
  digest: string;
  state: 'active' | 'paused' | 'cancelled';
  runs: number;
  run: { number: number; remaining: string; inflight: number } | null;
}

export interface TreasuryBusinessState {
  members: Array<{ key: string; roles: number }>;
  threshold: number;
  policy_version: number;
  nonce: string;
  recovery_at_ns: string | null;
}

export type TreasuryCall =
  | { method: 'register_business'; args: { founder: string; salt: string } }
  | { method: 'approve_order'; args: { business: string; order: TreasuryOrder; approvals: PasskeyApproval[]; guardian_sig: string } }
  | { method: 'begin_recovery'; args: { business: string; old_key: string; new_key: string; expires_at_ns: string; guardian_sig: string; desks: { keys: string[]; sigs: string[] } } }
  | { method: 'complete_recovery'; args: { business: string } }
  | { method: 'open_run' | 'fund_run' | 'close_run'; args: { business: string; order_id: string } };

export interface TreasuryChain {
  paused(): Promise<boolean>;
  order(business: string, orderId: string): Promise<TreasuryOrderState | null>;
  business(id: string): Promise<TreasuryBusinessState | null>;
  balance(business: string): Promise<bigint>;
  call(call: TreasuryCall): Promise<{ refused: string | null }>;
}

export class NearTreasuryChain implements TreasuryChain {
  constructor(
    private readonly rpc: NearRpc,
    private readonly signer: Signer,
    private readonly nonces: NonceSource,
    private readonly relayer: string,
    private readonly treasury: string,
    private readonly token: string,
  ) {}

  async paused(): Promise<boolean> {
    return (await this.rpc.view<unknown>(this.treasury, 'is_paused', {})) !== false;
  }

  private async known<T>(method: string, args: object, missing: RegExp): Promise<T | null> {
    try {
      return await this.rpc.view<T>(this.treasury, method, args);
    } catch (err) {
      if (err instanceof RpcError && missing.test(String(err.data))) return null;
      throw err;
    }
  }

  order(business: string, orderId: string): Promise<TreasuryOrderState | null> {
    return this.known('get_order', { business, order_id: orderId }, /ERR_UNKNOWN_ORDER/);
  }

  business(id: string): Promise<TreasuryBusinessState | null> {
    return this.known('get_business', { business: id }, /ERR_UNKNOWN_BUSINESS/);
  }

  async balance(business: string): Promise<bigint> {
    return BigInt(await this.rpc.view<string>(this.treasury, 'get_balance', { business, token: this.token }));
  }

  async call(call: TreasuryCall): Promise<{ refused: string | null }> {
    const tx = await buildSignedTx(this.rpc, this.signer, this.nonces, this.relayer, this.treasury, [actions.functionCall(call.method, call.args, GAS[call.method] * TGAS, 0n)]);
    const status = await this.rpc.sendTx(tx.signedBase64, 'FINAL').catch(async (err: unknown) => {
      if (neverIncluded(err)) await this.nonces.reset(this.relayer, await this.signer.publicKey());
      throw err;
    });
    if (!isFailure(status.status)) return { refused: null };
    return { refused: /ERR_[A-Z_]+/.exec(JSON.stringify(status.status))?.[0] ?? 'ERR_CALL' };
  }
}

export interface SignRequest {
  business: string;
  order: TreasuryOrder;
  salt: string;
  lines: IntentsPayoutLine[];
  run: number;
  quote: QuoteResponse;
  payload: string;
  index?: number;
  amount?: string;
}

export interface TreasurySigner {
  accounts(business: string, orderId: string, count: number): Promise<string[]>;
  signAuth(input: { business: string; orderId: string; run: number; payload: string }): Promise<RawEd25519SignedPayload>;
  sign(kind: 'shield' | 'line' | 'return', input: SignRequest): Promise<RawEd25519SignedPayload>;
}

export class SignerRefusal extends Error {
  constructor(readonly reason: string) {
    super(`payroll signer refused: ${reason}`);
  }
}

export function googleCaller(audience: string): () => Promise<string> {
  const auth = new GoogleAuth();
  return async () => (await auth.getIdTokenClient(audience)).idTokenProvider.fetchIdToken(audience);
}

export class HttpTreasurySigner implements TreasurySigner {
  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly timeoutMs = 20_000,
    private readonly caller: (() => Promise<string>) | null = null,
  ) {
    if (!/^https:\/\//.test(url) && !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(url)) throw new Error('payroll signer URL must be https or local');
  }

  private async request<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const caller: Record<string, string> = this.caller ? { 'x-serverless-authorization': `Bearer ${await this.caller()}` } : {};
    const res = await fetch(`${this.url.replace(/\/$/, '')}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.token}`, ...caller, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
      redirect: 'error',
    });
    const json = (await res.json().catch(() => null)) as { error?: string } | null;
    if (!res.ok || !json) throw new SignerRefusal(/^[a-z_]{2,48}$/.test(String(json?.error)) ? json!.error! : 'unavailable');
    return json as T;
  }

  async accounts(business: string, orderId: string, count: number): Promise<string[]> {
    const q = new URLSearchParams({ business, order_id: orderId, count: String(count) });
    return (await this.request<{ accounts: string[] }>('GET', `/v1/accounts?${q}`)).accounts;
  }

  async signAuth(input: { business: string; orderId: string; run: number; payload: string }): Promise<RawEd25519SignedPayload> {
    return (await this.request<{ signedData: RawEd25519SignedPayload }>('POST', '/v1/sign/auth', input)).signedData;
  }

  async sign(kind: 'shield' | 'line' | 'return', input: SignRequest): Promise<RawEd25519SignedPayload> {
    return (await this.request<{ signedData: RawEd25519SignedPayload }>('POST', `/v1/sign/${kind}`, input)).signedData;
  }
}
