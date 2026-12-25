export type WithdrawalSourceKind = 'PUBLIC' | 'SAVINGS';
export type WithdrawalExecution = 'ACCOUNT_TRANSFER' | 'LEDGER_PAYOUT' | 'SAVINGS_DIRECT' | 'SAVINGS_ROUTED' | 'COMBINED';
export type PayoutRailId = 'starknet_direct' | 'direct' | 'intents';
export type WithdrawalChainFamily = 'starknet' | 'stellar' | 'evm' | 'solana' | 'near' | 'sui' | 'btc' | 'xrp';

export type WithdrawalProblem =
  | 'INVALID_ADDRESS'
  | 'RECIPIENT_NOT_READY'
  | 'BELOW_MINIMUM'
  | 'ABOVE_MAXIMUM'
  | 'INSUFFICIENT_FUNDS'
  | 'QUOTE_UNAVAILABLE'
  | 'UNAVAILABLE';

export interface WithdrawalAsset {
  key: string;
  symbol: string;
  decimals: number;
  chain: WithdrawalChainFamily;
  network: string;
  networkName: string;
  assetId: string | null;
  token: string | null;
  issuer: string | null;
  native: boolean;
  confirmations: number;
  routeMinUnits?: bigint;
  routeMaxUnits?: bigint;
}

export interface WithdrawalNetwork {
  key: string;
  name: string;
  chain: WithdrawalChainFamily;
  assets: WithdrawalAsset[];
}

export interface RailTopUp {
  network: string;
  minUnits: bigint;
  maxUnits: bigint;
  dailyUnits: bigint;
}

export interface PayoutRail {
  id: PayoutRailId;
  enabled: boolean;
  minUnits: bigint;
  maxUnits: bigint;
  roomUnits: bigint;
  topUp?: RailTopUp | null;
  settles(asset: WithdrawalAsset): boolean;
}

export interface WithdrawalSource {
  kind: WithdrawalSourceKind;
  providerId: string | null;
  network: string;
  availableUnits: bigint | null;
  directUnits: bigint;
  directAssetKey: string | null;
  custodyAddress: string | null;
}

export interface WithdrawalRoute {
  execution: WithdrawalExecution;
  rail: PayoutRailId | null;
  sameAsset: boolean;
  minUnits: bigint;
  maxUnits: bigint;
  movedUnits?: bigint;
}

export type RouteDecision = { ok: true; route: WithdrawalRoute } | { ok: false; problem: WithdrawalProblem; minUnits: bigint | null; maxUnits: bigint | null };
