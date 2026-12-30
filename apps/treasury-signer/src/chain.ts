import { RpcError, type NearRpc } from '@obiba/near';

export interface ChainOrderView {
  digest: string;
  state: 'active' | 'paused' | 'cancelled';
  runs: number;
  next_at_ns: string;
  run: {
    number: number;
    remaining: string;
    inflight: number;
    paid: string;
  } | null;
}

export interface SignerChain {
  order(business: string, orderId: string): Promise<ChainOrderView | null>;
  paused(): Promise<boolean>;
}

export class LiveSignerChain implements SignerChain {
  constructor(
    private readonly rpc: NearRpc,
    private readonly treasury: string,
  ) {}

  async paused(): Promise<boolean> {
    return (await this.rpc.view<unknown>(this.treasury, 'is_paused', {})) !== false;
  }

  async order(business: string, orderId: string): Promise<ChainOrderView | null> {
    try {
      return await this.rpc.view<ChainOrderView>(this.treasury, 'get_order', { business, order_id: orderId });
    } catch (err) {
      if (err instanceof RpcError && /ERR_UNKNOWN_ORDER/.test(String(err.data))) return null;
      throw err;
    }
  }
}
