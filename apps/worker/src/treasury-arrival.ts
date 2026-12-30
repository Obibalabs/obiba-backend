import { isFailure, type NearRpc } from '@obiba/near';

const EVENT = 'EVENT_JSON:';
const HASH = /^[1-9A-HJ-NP-Za-km-z]{32,64}$/;
const MESSAGE = /^business:[0-9a-f]{32}$/;

export class TreasuryArrivals {
  constructor(
    private readonly rpc: Pick<NearRpc, 'txStatus'>,
    private readonly sender: string,
    private readonly treasury: string,
    private readonly token: string,
  ) {}

  async find(hashes: string[], message: string | null | undefined, atLeast: bigint): Promise<{ txHash: string; units: bigint } | null> {
    if (!message || !MESSAGE.test(message)) return null;
    for (const txHash of hashes) {
      if (!HASH.test(txHash)) continue;
      const status = await this.rpc.txStatus(txHash, this.sender).catch(() => null);
      const kept = (status?.receipts_outcome ?? [])
        .filter((r) => r.outcome.executor_id === this.treasury && !isFailure(r.outcome.status))
        .flatMap((r) => r.outcome.logs)
        .map((log) => this.amount(log, message.slice('business:'.length)));
      const units = kept.find((u) => u !== null && u >= atLeast);
      if (units) return { txHash, units };
    }
    return null;
  }

  private amount(log: string, business: string): bigint | null {
    if (!log.startsWith(EVENT)) return null;
    try {
      const e = JSON.parse(log.slice(EVENT.length)) as { standard?: string; event?: string; data?: Array<{ business?: string; token?: string; amount?: string }> };
      const d = e.standard === 'obiba' && e.event === 'deposited' ? e.data?.[0] : undefined;
      return d?.business === business && d.token === this.token && /^[1-9]\d{0,38}$/.test(d.amount ?? '') ? BigInt(d.amount!) : null;
    } catch {
      return null;
    }
  }
}
