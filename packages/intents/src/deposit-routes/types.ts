export type DepositAccountKind = 'PERSONAL' | 'BUSINESS';
export type DepositAttribution = 'MEMO' | 'DEDICATED_ADDRESS' | 'MUXED_ADDRESS' | 'CONTRACT_REFERENCE';
export type DepositReferenceType = 'id' | 'text' | 'hash';

export interface DepositRouteAsset {
  id: string;
  symbol: string;
  issuer: string | null;
  decimals: number;
}

export interface DepositRouteSpec {
  adapter: string;
  chain: string;
  network: string;
  networkName: string;
  chainId: string | null;
  asset: DepositRouteAsset;
  destination: string;
  attribution: DepositAttribution;
  referenceType: DepositReferenceType | null;
  minUnits: bigint;
  confirmations: number;
  accountKinds: readonly DepositAccountKind[];
  privacy: 'public' | 'confidential';
  scanner: string;
}

export interface DetectedInbound {
  txHash: string;
  logIndex: number;
  reference?: string | null;
  referenceType?: string | null;
  amount?: bigint | null;
}

export interface InboundScan {
  items: DetectedInbound[];
  cursor: string | null;
}

export type InboundRejection = 'not_found' | 'reverted' | 'wrong_asset' | 'no_payment' | 'rpc';

export type InboundVerification =
  | {
      ok: true;
      amount: bigint;
      assetId: string;
      issuer: string | null;
      reference: string | null;
      referenceType: string | null;
      ledger: bigint;
      source: string | null;
    }
  | { ok: false; final: boolean; reason: InboundRejection };

export interface DepositRouteAdapter {
  readonly spec: DepositRouteSpec;
  checkNetwork(): Promise<boolean>;
  scan(cursor: string | null, limit: number): Promise<InboundScan>;
  verify(txHash: string): Promise<InboundVerification>;
}
