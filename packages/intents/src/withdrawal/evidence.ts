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

async function askJson(url: string, body: unknown, fetchImpl: typeof fetch): Promise<{ status: number; json: unknown } | null> {
  try {
    const res = await fetchImpl(url, {
      ...(body === null ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(10_000), redirect: 'error',
    });
    return { status: res.status, json: res.ok ? await res.json() : null };
  } catch {
    return null;
  }
}

const UNREACHABLE: Outcome = { ok: false, reason: 'rpc', final: false };
const MISSING: Outcome = { ok: false, reason: 'not_found', final: false };
const paid = (amount: bigint, minAmount: bigint): Outcome =>
  amount > 0n && amount >= minAmount ? { ok: true, amount } : { ok: false, reason: 'amount', final: true };

interface NearTx {
  execution_outcome?: { outcome?: { status?: Record<string, unknown> } };
  receipts?: Array<{ receipt: { receiver_id: string }; execution_outcome: { outcome: { status: Record<string, unknown>; logs: string[] } } }>;
}

export function nearVerifier(network: string, indexUrl: string, fetchImpl: typeof fetch = fetch): SettlementVerifier {
  const read = async (check: SettlementCheck, hash: string): Promise<Outcome> => {
    if (!check.token) return { ok: false, reason: 'unsupported_asset', final: true };
    const res = await askJson(indexUrl, { tx_hashes: [hash] }, fetchImpl);
    if (!res?.json) return UNREACHABLE;
    const tx = (res.json as { transactions?: NearTx[] }).transactions?.[0];
    if (!tx) return MISSING;
    if (tx.execution_outcome?.outcome?.status && 'Failure' in tx.execution_outcome.outcome.status) return { ok: false, reason: 'reverted', final: true };
    let amount = 0n;
    for (const { receipt, execution_outcome: { outcome } } of tx.receipts ?? []) {
      if (receipt.receiver_id !== check.token || !('SuccessValue' in outcome.status || 'SuccessReceiptId' in outcome.status)) continue;
      for (const line of outcome.logs) {
        if (!line.startsWith('EVENT_JSON:')) continue;
        try {
          const event = JSON.parse(line.slice(11)) as { standard?: string; event?: string; data?: Array<{ new_owner_id?: string; old_owner_id?: string; amount?: string }> };
          if (event.standard !== 'nep141' || event.event !== 'ft_transfer') continue;
          for (const move of event.data ?? []) {
            if (move.new_owner_id === check.recipient) amount += BigInt(move.amount ?? '0');
            if (move.old_owner_id === check.recipient) amount -= BigInt(move.amount ?? '0');
          }
        } catch {
          continue;
        }
      }
    }
    return amount > 0n ? paid(amount, check.minAmount) : MISSING;
  };
  return { network, verify: (check) => firstMatch(check.hashes, /^[1-9A-HJ-NP-Za-km-z]{43,44}$/, (hash) => read(check, hash)) };
}

const SUI_COIN = '0x2::sui::SUI';
const suiType = (type: string) => type.replace(/^0x0*/, '0x').toLowerCase();
const SUI_QUERY = 'query($digest: String!) { transaction(digest: $digest) { effects { status checkpoint { sequenceNumber } balanceChanges { nodes { owner { address } amount coinType { repr } } } } } }';

export function suiVerifier(network: string, graphqlUrl: string, fetchImpl: typeof fetch = fetch): SettlementVerifier {
  const read = async (check: SettlementCheck, digest: string): Promise<Outcome> => {
    const res = await askJson(graphqlUrl, { query: SUI_QUERY, variables: { digest } }, fetchImpl);
    const body = res?.json as { errors?: unknown; data?: { transaction?: { effects?: {
      status?: string; checkpoint?: { sequenceNumber?: number } | null;
      balanceChanges?: { nodes: Array<{ owner?: { address: string } | null; amount: string; coinType: { repr: string } }> };
    } } | null } } | null | undefined;
    if (!body || body.errors) return UNREACHABLE;
    const effects = body.data?.transaction?.effects;
    if (!effects?.checkpoint) return MISSING;
    if (effects.status !== 'SUCCESS') return { ok: false, reason: 'reverted', final: true };
    const coin = suiType(check.native ? SUI_COIN : (check.token ?? ''));
    const amount = (effects.balanceChanges?.nodes ?? [])
      .filter((n) => n.owner?.address.toLowerCase() === check.recipient.toLowerCase() && suiType(n.coinType.repr) === coin)
      .reduce((total, n) => total + BigInt(n.amount), 0n);
    return paid(amount, check.minAmount);
  };
  return { network, verify: (check) => firstMatch(check.hashes, /^[1-9A-HJ-NP-Za-km-z]{43,44}$/, (hash) => read(check, hash)) };
}

export function xrpVerifier(network: string, rpcUrl: string, fetchImpl: typeof fetch = fetch): SettlementVerifier {
  const read = async (check: SettlementCheck, hash: string): Promise<Outcome> => {
    const res = await askJson(rpcUrl, { method: 'tx', params: [{ transaction: hash, binary: false }] }, fetchImpl);
    const tx = (res?.json as { result?: {
      error?: string; validated?: boolean; Destination?: string; TransactionType?: string; meta?: { TransactionResult?: string; delivered_amount?: unknown };
    } } | null | undefined)?.result;
    if (!tx) return UNREACHABLE;
    if (tx.error || tx.validated !== true) return MISSING;
    if (tx.meta?.TransactionResult !== 'tesSUCCESS') return { ok: false, reason: 'reverted', final: true };
    const delivered = tx.meta.delivered_amount;
    if (!check.native || tx.TransactionType !== 'Payment' || tx.Destination !== check.recipient || typeof delivered !== 'string' || !/^\d+$/.test(delivered)) {
      return { ok: false, reason: 'transfer_count', final: true };
    }
    return paid(BigInt(delivered), check.minAmount);
  };
  return { network, verify: (check) => firstMatch(check.hashes, /^[0-9A-Fa-f]{64}$/, (hash) => read(check, hash)) };
}

export function bitcoinVerifier(network: string, apiUrl: string, fetchImpl: typeof fetch = fetch): SettlementVerifier {
  const base = apiUrl.replace(/\/+$/, '');
  const read = async (check: SettlementCheck, hash: string): Promise<Outcome> => {
    const res = await askJson(`${base}/tx/${hash.toLowerCase()}`, null, fetchImpl);
    if (!res) return UNREACHABLE;
    if (res.status === 404) return MISSING;
    const tx = res.json as { vout?: Array<{ scriptpubkey_address?: string; value: number }>; status?: { confirmed?: boolean } } | null;
    if (!tx) return UNREACHABLE;
    if (!check.native) return { ok: false, reason: 'unsupported_asset', final: true };
    const amount = (tx.vout ?? []).filter((o) => o.scriptpubkey_address === check.recipient).reduce((total, o) => total + BigInt(o.value), 0n);
    const outcome = paid(amount, check.minAmount);
    return outcome.ok && tx.status?.confirmed !== true ? { ok: false, reason: 'unconfirmed', final: false } : outcome;
  };
  return { network, verify: (check) => firstMatch(check.hashes, /^[0-9a-fA-F]{64}$/, (hash) => read(check, hash)) };
}

const ROUTED_NETWORKS = {
  mainnet: new Set(['base', 'ethereum', 'arbitrum', 'bsc', 'solana', 'near']),
  testnet: new Set([
    'base-sepolia', 'ethereum-sepolia', 'arbitrum-sepolia', 'bsc-testnet', 'aurora-testnet', 'solana-devnet', 'near-testnet',
    'sui-testnet', 'xrp-testnet', 'bitcoin-testnet',
  ]),
};

export function routedPayoutNetwork(network: string, mainnet: boolean): boolean {
  return ROUTED_NETWORKS[mainnet ? 'mainnet' : 'testnet'].has(network);
}

export const TESTNET_SETTLEMENT_URLS: Record<string, string> = {
  'bsc-testnet': 'https://bsc-testnet-rpc.publicnode.com',
  'aurora-testnet': 'https://testnet.aurora.dev',
  'solana-devnet': 'https://api.devnet.solana.com',
  'near-testnet': 'https://tx.test.fastnear.com/v0/transactions',
  'sui-testnet': 'https://graphql.testnet.sui.io/graphql',
  'xrp-testnet': 'https://s.altnet.rippletest.net:51234',
  'bitcoin-testnet': 'https://mempool.space/testnet4/api',
};

export function settlementVerifierFor(network: string, url: string): SettlementVerifier {
  if (network.startsWith('near')) return nearVerifier(network, url);
  if (network.startsWith('sui')) return suiVerifier(network, url);
  if (network.startsWith('xrp')) return xrpVerifier(network, url);
  if (network.startsWith('bitcoin')) return bitcoinVerifier(network, url);
  if (network.startsWith('solana')) return solanaVerifier(network, url);
  if (network.startsWith('stellar')) return stellarVerifier(network, url);
  return evmVerifier(network, new EvmRpc(url));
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
