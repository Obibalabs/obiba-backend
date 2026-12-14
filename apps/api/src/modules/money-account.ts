import type { AppConfig } from '../config';
import { withdrawalDestinations } from './withdrawals.resolver';
import { depositOrigins } from './deposits.resolver';

export type Capability = 'send_obiba' | 'request' | 'pay' | 'receive_wallet' | 'send_wallet' | 'add_from_wallet' | 'add_other_networks' | 'withdraw_other_networks';

export interface StandardAccountFacts {
  kind: 'standard';
  asset: 'USDC';
  privacy: 'public';
  networkKey: 'near';
  networkName: string;
  capabilities: Capability[];
}

export function standardAccount(config: AppConfig): StandardAccountFacts {
  const capabilities: Capability[] = ['send_obiba', 'request', 'pay', 'receive_wallet', 'send_wallet', 'add_from_wallet'];
  if (depositOrigins(config).length) capabilities.push('add_other_networks');
  if (withdrawalDestinations(config).length) capabilities.push('withdraw_other_networks');
  return {
    kind: 'standard',
    asset: 'USDC',
    privacy: 'public',
    networkKey: 'near',
    networkName: config.NEAR_NETWORK === 'mainnet' ? 'NEAR' : config.NEAR_NETWORK === 'testnet' ? 'NEAR testnet' : 'NEAR sandbox',
    capabilities,
  };
}
