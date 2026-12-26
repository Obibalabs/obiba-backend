import { hexEquals } from './assets';
import type { Strk20AuthorizationStage, Strk20Intent } from './strk20-operations';
import type { Strk20CompatibilityCheck } from './strk20-compat';

export type Strk20SealedViewingKey = { epk: string; iv: string; ct: string };
export type Strk20TransactionPreimage = {
  senderAddress: string;
  calldata: string[];
  nonce: string;
  resourceBounds: Record<'l1_gas' | 'l1_data_gas' | 'l2_gas', { max_amount: string; max_price_per_unit: string }>;
  proofFacts: string[];
};
export type Strk20ApprovalChallenge = {
  requestId: string;
  operationId: string;
  stage: Strk20AuthorizationStage;
  digest: string;
  account: string;
  recipient: string | null;
  asset: string;
  direction: Strk20Intent['direction'] | 'REGISTER';
  amountUnits: string;
  maxGasFee: string;
  maxPoolFee?: string;
  sessionExpiresAt?: number | null;
  transaction: Strk20TransactionPreimage;
};
export type Strk20AgentHealth = {
  status: string;
  viewingKeyPublic: string;
  compatible: boolean | null;
  checks: Strk20CompatibilityCheck[];
};
export type Strk20PreparedOperation = { operationId: string; notes: string[]; expiresAt: string };
export type Strk20SubmissionResult = { transactionHash: string; status: string };

const loopback = new Set(['127.0.0.1', '[::1]', 'localhost']);

export class Strk20AgentClient {
  private readonly endpoint: URL;

  constructor(
    endpoint: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = 300_000,
  ) {
    const url = new URL(endpoint);
    const insecure = url.protocol === 'http:' && loopback.has(url.hostname);
    if ((url.protocol !== 'https:' && !insecure) || url.username || url.password || url.search || url.hash) {
      throw new Error('Invalid STRK20 agent configuration');
    }
    if (!token || token.length < 32) throw new Error('STRK20 agent token unavailable');
    this.endpoint = url;
  }

  private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown, query?: Record<string, string>): Promise<T> {
    const url = new URL(path, this.endpoint);
    for (const [name, value] of Object.entries(query ?? {})) url.searchParams.set(name, value);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(url.toString(), {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body, (_name, value) => (typeof value === 'bigint' ? value.toString() : value)),
        signal: controller.signal,
      });
      const payload = (await res.json()) as T & { error?: string };
      if (!res.ok || payload?.error) {
        throw new Error('Private Savings is unavailable right now', { cause: payload?.error ?? `status ${res.status}` });
      }
      return payload;
    } finally {
      clearTimeout(timer);
    }
  }

  health(): Promise<Strk20AgentHealth> {
    return this.call('GET', 'health');
  }

  addReady(accountId: string, address: string): Promise<{ ready: boolean }> {
    return this.call('GET', 'add/ready', undefined, { accountId, address });
  }

  sealViewingKey(accountAddress: string, envelope: Strk20SealedViewingKey): Promise<{ accepted: boolean }> {
    return this.call('POST', 'key', { accountAddress, envelope });
  }

  releaseViewingKey(accountAddress: string): Promise<{ released: boolean }> {
    return this.call('POST', 'key/release', { accountAddress });
  }

  sealedViewingKeys(): Promise<{ keys: Array<{ accountAddress: string; expiresAt: string }> }> {
    return this.call('GET', 'keys');
  }

  async holdsKey(accountAddress: string, marginMs = 60_000): Promise<boolean> {
    const { keys } = await this.call<{ keys: Array<{ accountAddress: string; expiresAt: string }> }>('GET', 'keys');
    return keys.some((key) => hexEquals(key.accountAddress, accountAddress) && Date.parse(key.expiresAt) > Date.now() + marginMs);
  }

  approvalChallenge(userId: string): Promise<{ challenge: Strk20ApprovalChallenge | null }> {
    return this.call('GET', 'approval', undefined, { userId });
  }

  approve(userId: string, digest: string, signature: string[]): Promise<{ accepted: boolean }> {
    return this.call('POST', 'approval', { userId, digest, signature });
  }

  deny(userId: string): Promise<{ denied: boolean }> {
    return this.call('POST', 'approval/deny', { userId });
  }

  prepare(intent: Strk20Intent): Promise<Strk20PreparedOperation> {
    return this.call('POST', 'prepare', { intent });
  }

  approveAllowance(operationId: string, userId: string, asset: 'USDC' | 'STRK'): Promise<Strk20SubmissionResult> {
    return this.call('POST', 'allowance', { operationId, userId, asset });
  }

  execute(operationId: string, userId: string): Promise<Strk20SubmissionResult> {
    return this.call('POST', 'execute', { operationId, userId });
  }

  register(accountId: string, userId: string, limits: { maxGasFee: bigint; maxPoolFee: bigint }): Promise<Strk20SubmissionResult> {
    return this.call('POST', 'register', { accountId, userId, ...limits });
  }

  refresh(accountId: string, uid: string, maxPoolFee: bigint): Promise<{ refreshed: boolean }> {
    return this.call('POST', 'refresh', { accountId, uid, maxPoolFee });
  }

  reconcile(): Promise<{ settled: number; failed: number; superseded: number;
    failures?: { reason: string; count: number }[] }> {
    return this.call('POST', 'reconcile');
  }
}
