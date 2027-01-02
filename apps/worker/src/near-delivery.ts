import { isFailure, type NearRpc } from '@obiba/near';

const EVENT = 'EVENT_JSON:';
const HASH = /^[1-9A-HJ-NP-Za-km-z]{32,64}$/;

export class NearDeliveries {
  constructor(
    private readonly rpc: Pick<NearRpc, 'txStatus'>,
    private readonly sender: string,
  ) {}

  async find(hashes: string[], token: string, recipient: string, atLeast: bigint): Promise<{ txHash: string; units: bigint } | null> {
    for (const txHash of hashes) {
      if (!HASH.test(txHash)) continue;
      const status = await this.rpc.txStatus(txHash, this.sender).catch(() => null);
      const units = (status?.receipts_outcome ?? [])
        .filter((r) => r.outcome.executor_id === token && !isFailure(r.outcome.status))
        .flatMap((r) => r.outcome.logs)
        .map((log) => this.received(log, recipient))
        .reduce((sum, u) => sum + u, 0n);
      if (units >= atLeast && units > 0n) return { txHash, units };
    }
    return null;
  }

  private received(log: string, recipient: string): bigint {
    if (!log.startsWith(EVENT)) return 0n;
    try {
      const e = JSON.parse(log.slice(EVENT.length)) as { standard?: string; event?: string; data?: Array<{ new_owner_id?: string; old_owner_id?: string; amount?: string }> };
      if (e.standard !== 'nep141' || e.event !== 'ft_transfer' || !Array.isArray(e.data)) return 0n;
      return e.data.reduce((sum, d) => {
        if (!/^[1-9]\d{0,38}$/.test(d.amount ?? '')) return sum;
        if (d.new_owner_id === recipient) return sum + BigInt(d.amount!);
        return d.old_owner_id === recipient ? sum - BigInt(d.amount!) : sum;
      }, 0n);
    } catch {
      return 0n;
    }
  }
}
