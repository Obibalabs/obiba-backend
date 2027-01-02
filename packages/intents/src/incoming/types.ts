import type { DepositAccountKind } from '../deposit-routes/types';

export type IncomingDepositPhase = 'PROCESSING' | 'DELAYED' | 'SUCCESSFUL' | 'FAILED';

export type IncomingDepositReason =
  | 'NETWORK'
  | 'PROVIDER'
  | 'REVIEW'
  | 'INCOMPLETE'
  | 'DEVICE'
  | 'APPROVAL'
  | 'BELOW_MINIMUM'
  | 'UNSUPPORTED_ASSET'
  | 'TRANSACTION_FAILED'
  | 'TRANSACTION_DROPPED'
  | 'NOT_MATCHED'
  | 'RETURNED';

export type IncomingDepositCredit = 'PUBLIC' | 'SAVINGS' | 'TREASURY';

export interface IncomingDeposit {
  id: string;
  chain: string;
  network: string;
  networkName: string;
  assetSymbol: string | null;
  assetDecimals: number;
  amount: string | null;
  txHash: string;
  creditsTo: IncomingDepositCredit;
  phase: IncomingDepositPhase;
  reason: IncomingDepositReason | null;
  detectedAt: string;
  completedAt: string | null;
}

export interface IncomingDepositWatch {
  chain: string;
  network: string;
  live: boolean;
}

export interface IncomingDepositFeed {
  watching: IncomingDepositWatch[];
  deposits: IncomingDeposit[];
}

export interface IncomingDepositScope {
  uid: string;
  kind: DepositAccountKind;
  account: string;
  privacy: 'public' | 'confidential';
}

export interface IncomingDepositSource {
  readonly id: string;
  networks(scope: IncomingDepositScope): ReadonlyArray<{ chain: string; network: string }>;
  read(scope: IncomingDepositScope): Promise<IncomingDepositFeed>;
}
