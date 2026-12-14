import { randomBytes } from 'node:crypto';
import { ProverUnavailable, type BatchInput, type BatchProver, type RelaySubmitter } from '../business/payroll';
import type { PersonalChain } from '../personal/chain';
import type { InvocationRequest } from '../soroban';
import type { BatchLineRequest } from './custody';
import { IDENTITY, fieldOf, type TestnetKeyStore } from './testnet-keystore';

const K = 8;

export interface CustodyBatchProverOptions {
  pollMs: number;
  timeoutMs: number;
  sleep?: (ms: number) => Promise<void>;
}

export class CustodyBatchProver implements BatchProver {
  readonly requiresConfirmation = true;
  constructor(
    private readonly custody: TestnetKeyStore,
    private readonly chain: PersonalChain,
    private readonly relayer: RelaySubmitter,
    private readonly opts: CustodyBatchProverOptions,
  ) {}

  async prove(input: BatchInput): Promise<InvocationRequest> {
    const handle = await this.custody.handle(input.businessId);
    if (!handle || handle.account !== input.treasury) throw new ProverUnavailable('no payroll key for this treasury');
    if (input.recipients.length === 0 || input.recipients.length > K || input.recipients.length !== input.units.length) throw new ProverUnavailable('unsupported batch');
    const treasury = await this.chain.confidentialAccount(handle.account);
    if (!treasury) throw new ProverUnavailable('treasury is not registered');
    const ownAuditor = await this.chain.auditorKey(treasury.auditorId);
    if (!ownAuditor) throw new ProverUnavailable('treasury auditor key is missing');
    if (treasury.receiving !== IDENTITY) await this.merge(input, handle.keyRef, handle.account);
    const lines: BatchLineRequest[] = [];
    for (const [i, account] of input.recipients.entries()) {
      const recipient = await this.chain.confidentialAccount(account);
      const auditorKey = recipient ? await this.chain.auditorKey(recipient.auditorId) : null;
      if (!recipient || !auditorKey) throw new ProverUnavailable('a recipient cannot receive yet');
      lines.push({ account, viewingKey: recipient.viewingKey, auditorKey, units: input.units[i]!, data: fieldOf(`${input.runId}:${input.batch}:${i}`) });
    }
    while (lines.length < K) {
      lines.push({ account: handle.account, viewingKey: handle.viewingKey, auditorKey: ownAuditor, units: 0n, data: fieldOf(`${input.runId}:${input.batch}:pad:${lines.length}`) });
    }
    return this.custody.authorize(handle.keyRef, {
      kind: 'batch', authorization: { businessId: input.businessId, runId: input.runId, batch: input.batch },
      statement: fieldOf(`${input.businessId}:${input.runId}:${input.batch}`), lines, senderAuditorKey: ownAuditor, latestLedger: await this.chain.latestLedger(),
    });
  }

  async provePublic(input: BatchInput): Promise<InvocationRequest> {
    const handle = await this.custody.handle(input.businessId);
    if (!handle || handle.account !== input.treasury || input.recipients.length !== 1 || input.units.length !== 1) throw new ProverUnavailable('Unsupported public payroll payout');
    const treasury = await this.chain.confidentialAccount(handle.account);
    const auditor = treasury ? await this.chain.auditorKey(treasury.auditorId) : null;
    if (!treasury || !auditor) throw new ProverUnavailable('Treasury is not registered');
    if (treasury.receiving !== IDENTITY) await this.merge(input, handle.keyRef, handle.account);
    return this.custody.authorize(handle.keyRef, {
      kind: 'public', authorization: { businessId: input.businessId, runId: input.runId, batch: input.batch },
      account: input.recipients[0]!, units: input.units[0]!, senderAuditorKey: auditor, latestLedger: await this.chain.latestLedger(),
    });
  }

  private async merge(input: BatchInput, keyRef: string, account: string): Promise<void> {
    const request = await this.custody.authorize(keyRef, { kind: 'merge', latestLedger: await this.chain.latestLedger() });
    const operationId = `bm-${randomBytes(12).toString('hex')}`;
    await this.relayer.submit(operationId, request, { kind: 'business', id: input.businessId, account });
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const deadline = Date.now() + this.opts.timeoutMs;
    for (;;) {
      const job = await this.relayer.job(operationId);
      if (job?.state === 'confirmed') break;
      if (job?.state === 'failed' || Date.now() > deadline) throw new ProverUnavailable('the treasury could not merge its incoming balance');
      await sleep(this.opts.pollMs);
    }
    await this.custody.afterMerge(keyRef);
  }
}
