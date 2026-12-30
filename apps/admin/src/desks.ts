import type { Desk, RecoveryDesk, SignedDecision } from '@obiba/domain';

export interface DeskCase {
  status: 'OPEN' | 'APPROVED' | 'STOPPED';
  nonce: string;
  moved: boolean;
  ready: boolean;
  approval: SignedDecision | null;
  signature: DeskSignature | null;
  clearance: SignedDecision | null;
}

export interface DeskSignature {
  desk: string;
  nonce: string;
  signature: string;
}

export class DeskRefused extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

export interface DeskClient {
  readonly publicKey: string;
  readonly url: string;
  open(input: { caseId: string; account: string; newKey: string }): Promise<DeskCase>;
  view(caseId: string): Promise<DeskCase>;
  supported(caseId: string, support: SignedDecision): Promise<void>;
  cancel(caseId: string): Promise<DeskSignature>;
  clear(caseId: string, own: SignedDecision): Promise<void>;
  stop(caseId: string): Promise<void>;
  remind(caseId: string): Promise<void>;
  anchor(seq: string, hash: string): Promise<void>;
  heads(): Promise<Array<{ seq: string; hash: string }>>;
  log(): Promise<{ ok: boolean; brokenAt: string | null }>;
}

export type Desks = Record<Desk, DeskClient>;

export class HttpDesk implements DeskClient {
  readonly publicKey: string;
  readonly url: string;

  constructor(
    private readonly desk: RecoveryDesk,
    private readonly token: string,
  ) {
    this.publicKey = desk.publicKey;
    this.url = desk.url;
  }

  private async call<T>(path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.desk.url}/v1/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(12_000),
      redirect: 'error',
    });
    const answer = (await res.json()) as T & { reason?: string };
    if (!res.ok) throw new DeskRefused(answer.reason ?? 'unavailable');
    return answer;
  }

  private async signature(path: string, body: unknown): Promise<DeskSignature> {
    return this.call<DeskSignature>(path, body);
  }

  open(input: { caseId: string; account: string; newKey: string }) {
    return this.call<DeskCase>('cases', input);
  }
  view(caseId: string) {
    return this.call<DeskCase>(`cases/${caseId}`);
  }
  async supported(caseId: string, support: SignedDecision) {
    await this.call(`cases/${caseId}/support`, { support });
  }
  cancel(caseId: string) {
    return this.signature(`cases/${caseId}/cancel`, {});
  }
  async clear(caseId: string, own: SignedDecision) {
    await this.call(`cases/${caseId}/clear`, { own });
  }
  async stop(caseId: string) {
    await this.call(`cases/${caseId}/stop`, {});
  }
  async remind(caseId: string) {
    await this.call(`cases/${caseId}/remind`, {});
  }
  async anchor(seq: string, hash: string) {
    await this.call('heads', { seq, hash });
  }
  heads() {
    return this.call<Array<{ seq: string; hash: string }>>('heads');
  }
  log() {
    return this.call<{ ok: boolean; brokenAt: string | null }>('log');
  }
}
