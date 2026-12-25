import type { IncomingDepositFeed, IncomingDepositScope, IncomingDepositSource } from './types';

export class IncomingDepositRegistry {
  private readonly sources = new Map<string, IncomingDepositSource>();

  constructor(private readonly onUnavailable: (source: string) => void = () => undefined) {}

  register(source: IncomingDepositSource): this {
    if (this.sources.has(source.id)) throw new Error(`incoming deposit source ${source.id} is already registered`);
    this.sources.set(source.id, source);
    return this;
  }

  async read(scope: IncomingDepositScope, limit = 10): Promise<IncomingDepositFeed> {
    const feeds = await Promise.all(
      [...this.sources.values()].map(async (source) => {
        const networks = source.networks(scope);
        if (networks.length === 0) return { watching: [], deposits: [] };
        try {
          return await source.read(scope);
        } catch {
          this.onUnavailable(source.id);
          return { watching: networks.map((n) => ({ chain: n.chain, network: n.network, live: false })), deposits: [] };
        }
      }),
    );
    const seen = new Set<string>();
    return {
      watching: feeds.flatMap((feed) => feed.watching),
      deposits: feeds
        .flatMap((feed) => feed.deposits)
        .filter((deposit) => !seen.has(deposit.id) && Boolean(seen.add(deposit.id)))
        .sort((a, b) => b.detectedAt.localeCompare(a.detectedAt))
        .slice(0, limit),
    };
  }
}
