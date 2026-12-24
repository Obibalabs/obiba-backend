import { EvmRpc, verifyEvmNativeTransfer, verifyEvmTransfer, verifyStellarTransfer } from '../index';

export type SettlementEvidence =
  | { state: 'verified'; txHash: string; amount: bigint }
  | { state: 'pending' }
  | { state: 'mismatch'; reason: string };

export interface SettlementCheck {
  hashes: string[];
  network: string;
  token: string | null;
  issuer: string | null;
  symbol: string;
  native: boolean;
  recipient: string;
  minAmount: bigint;
  confirmations: number;
}

export interface SettlementVerifier {
  readonly network: string;
  verify(check: SettlementCheck): Promise<SettlementEvidence>;
}

type Outcome = { ok: true; amount: bigint } | { ok: false; reason: string; final: boolean };

async function firstMatch(hashes: string[], pattern: RegExp, read: (hash: string) => Promise<Outcome>): Promise<SettlementEvidence> {
  const known = [...new Set(hashes.filter((h) => pattern.test(h)))].slice(0, 8);
  let refused: string | null = null;
  let waiting = known.length === 0;
  for (const txHash of known) {
    const result = await read(txHash);
    if (result.ok) return { state: 'verified', txHash, amount: result.amount };
    if (result.final) refused ??= result.reason;
    else waiting = true;
  }
  return waiting ? { state: 'pending' } : { state: 'mismatch', reason: refused ?? 'not_found' };
}

export function evmVerifier(network: string, rpc: Pick<EvmRpc, 'call'>): SettlementVerifier {
  return {
    network,
    verify: (check) => firstMatch(check.hashes, /^0x[0-9a-fA-F]{64}$/, (txHash) => check.native
      ? verifyEvmNativeTransfer(rpc, { txHash, recipient: check.recipient, minAmount: check.minAmount, confirmations: check.confirmations })
      : verifyEvmTransfer(rpc, { txHash, token: check.token ?? '', recipient: check.recipient, minAmount: check.minAmount, confirmations: check.confirmations })),
  };
}

export function stellarVerifier(network: string, horizonUrl: string, fetchImpl: typeof fetch = fetch): SettlementVerifier {
  return {
    network,
    verify: (check) => firstMatch(check.hashes, /^[0-9a-fA-F]{64}$/, (txHash) => verifyStellarTransfer(horizonUrl, {
      txHash, recipient: check.recipient, minAmount: check.minAmount,
      assetCode: check.native ? null : check.symbol, assetIssuer: check.native ? null : check.issuer,
    }, fetchImpl)),
  };
}

interface SolanaTx {
  meta: {
    err: unknown;
    preBalances: number[];
    postBalances: number[];
    preTokenBalances?: Array<{ owner?: string; mint: string; uiTokenAmount: { amount: string } }>;
    postTokenBalances?: Array<{ owner?: string; mint: string; uiTokenAmount: { amount: string } }>;
  } | null;
  transaction: { message: { accountKeys: Array<{ pubkey: string }> } };
}

export function solanaVerifier(network: string, rpcUrl: string, fetchImpl: typeof fetch = fetch): SettlementVerifier {
  const read = async (check: SettlementCheck, signature: string): Promise<Outcome> => {
    let tx: SolanaTx | null;
    try {
      const res = await fetchImpl(rpcUrl, {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(10_000), redirect: 'error',
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTransaction',
          params: [signature, { encoding: 'jsonParsed', commitment: 'finalized', maxSupportedTransactionVersion: 0 }] }),
      });
      if (!res.ok) return { ok: false, reason: 'rpc', final: false };
      const body = (await res.json()) as { result?: SolanaTx | null; error?: unknown };
      if (body.error) return { ok: false, reason: 'rpc', final: false };
      tx = body.result ?? null;
    } catch {
      return { ok: false, reason: 'rpc', final: false };
    }
    if (!tx?.meta) return { ok: false, reason: 'not_found', final: false };
    if (tx.meta.err) return { ok: false, reason: 'reverted', final: true };
    let amount: bigint;
    if (check.native) {
      const at = tx.transaction.message.accountKeys.findIndex((k) => k.pubkey === check.recipient);
      if (at < 0) return { ok: false, reason: 'transfer_count', final: true };
      amount = BigInt(tx.meta.postBalances[at] ?? 0) - BigInt(tx.meta.preBalances[at] ?? 0);
    } else {
      const held = (rows: NonNullable<SolanaTx['meta']>['preTokenBalances']) => (rows ?? [])
        .filter((row) => row.owner === check.recipient && row.mint === check.token)
        .reduce((total, row) => total + BigInt(row.uiTokenAmount.amount), 0n);
      amount = held(tx.meta.postTokenBalances) - held(tx.meta.preTokenBalances);
    }
    return amount >= check.minAmount ? { ok: true, amount } : { ok: false, reason: 'amount', final: true };
  };
  return { network, verify: (check) => firstMatch(check.hashes, /^[1-9A-HJ-NP-Za-km-z]{64,90}$/, (hash) => read(check, hash)) };
}

export class SettlementVerifiers {
  private readonly byNetwork: Map<string, SettlementVerifier>;

  constructor(verifiers: SettlementVerifier[]) {
    this.byNetwork = new Map(verifiers.map((v) => [v.network, v]));
  }

  networks(): string[] {
    return [...this.byNetwork.keys()].sort();
  }

  async verify(check: SettlementCheck): Promise<SettlementEvidence> {
    const verifier = this.byNetwork.get(check.network);
    return verifier ? verifier.verify(check) : { state: 'mismatch', reason: 'unsupported_network' };
  }
}
