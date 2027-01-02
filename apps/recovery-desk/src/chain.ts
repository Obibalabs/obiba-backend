import type { AccountPolicyV2, NearRpc, TreasuryBusinessView } from '@obiba/near';
import { readCouncilAccount, type CouncilAccount } from '@obiba/starknet-service';
import { hash } from 'starknet';

export interface DeskChain {
  policy(account: string): Promise<AccountPolicyV2 | null>;
  savings(council: string, account: string): Promise<CouncilAccount>;
  business(treasury: string, id: string): Promise<TreasuryBusinessView>;
}

export class LiveChain implements DeskChain {
  constructor(private readonly near: Pick<NearRpc, 'accountExists' | 'view'>, private readonly starknetUrl: string | null) {}

  async policy(account: string): Promise<AccountPolicyV2 | null> {
    if (!(await this.near.accountExists(account))) return null;
    const p = await this.near.view<AccountPolicyV2>(account, 'get_policy', {});
    if (p.version !== 2 || !Array.isArray(p.passkeys) || !/^\d{1,20}$/.test(p.nonce)) throw new Error('account unreadable');
    return p;
  }

  business(treasury: string, id: string): Promise<TreasuryBusinessView> {
    return this.near.view<TreasuryBusinessView>(treasury, 'get_business', { business: id });
  }

  private async call(to: string, method: string, calldata: string[]): Promise<string[]> {
    if (!this.starknetUrl) throw new Error('savings are not configured');
    const res = await fetch(this.starknetUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'starknet_call', params: [{ contract_address: to, entry_point_selector: hash.getSelectorFromName(method), calldata }, 'latest'] }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await res.json()) as { result?: string[] };
    if (!Array.isArray(body.result)) throw new Error('savings account unreadable');
    return body.result;
  }

  async savings(council: string, account: string): Promise<CouncilAccount> {
    return readCouncilAccount((to, method, calldata) => this.call(to, method, calldata), council, account);
  }
}
