import { StrKey, TransactionBuilder, type Operation } from '@stellar/stellar-sdk';
import type { Pool } from 'pg';
import type { AlertSink } from './alerts';
import type { RawTransactionPage, RpcProvider } from './rpc';

export const CAP_CODES = [3427, 3428, 3429] as const;

export type TransactionPage = RawTransactionPage;
export type RawTransaction = RawTransactionPage['transactions'][number];

export interface FailedInvocation {
  txHash: string;
  ledger: number;
  closedAt: number;
  fn: string;
  code: number | null;
}

const ERROR_TOPIC = Buffer.from('0000000f000000056572726f72000000' + '0000000200000000', 'hex');

export function contractErrorCode(diagnostics: string[], contract: string): number | null {
  const id = StrKey.decodeContract(contract);
  for (const b64 of diagnostics) {
    const bytes = Buffer.from(b64, 'base64');
    if (bytes.indexOf(id) < 0) continue;
    const at = bytes.indexOf(ERROR_TOPIC);
    if (at >= 0 && at + ERROR_TOPIC.length + 4 <= bytes.length) return bytes.readUInt32BE(at + ERROR_TOPIC.length);
  }
  return null;
}

export function invokedFunction(envelopeXdr: string, passphrase: string, contract: string): string | null {
  let tx;
  try {
    tx = TransactionBuilder.fromXDR(envelopeXdr, passphrase);
  } catch {
    return null;
  }
  const inner = 'innerTransaction' in tx ? tx.innerTransaction : tx;
  const op = inner.operations[0] as Operation.InvokeHostFunction | undefined;
  if (inner.operations.length !== 1 || op?.type !== 'invokeHostFunction') return null;
  const wire = op.func.toXdrObject() as { invokeContract?: { contractAddress: { contractId?: ArrayLike<number> }; functionName: { bytes?: Uint8Array } | string } };
  const call = wire.invokeContract;
  if (!call?.contractAddress.contractId) return null;
  const target = StrKey.encodeContract(Buffer.from(Array.from(call.contractAddress.contractId)));
  if (target !== contract) return null;
  const name = call.functionName;
  if (typeof name === 'string') return name;
  return name.bytes ? Buffer.from(name.bytes).toString('utf8') : String(name);
}

export function failedInvocations(page: TransactionPage, contract: string, passphrase: string): FailedInvocation[] {
  const out: FailedInvocation[] = [];
  for (const t of page.transactions) {
    if (t.status !== 'FAILED') continue;
    const fn = invokedFunction(t.envelopeXdr, passphrase, contract);
    if (!fn) continue;
    out.push({ txHash: t.txHash, ledger: t.ledger, closedAt: t.createdAt, fn, code: contractErrorCode(t.diagnosticEventsXdr, contract) });
  }
  return out;
}

export interface FailureScannerOptions {
  stream: string;
  contract: string;
  passphrase: string;
  startLedger: number;
  batchLedgers: number;
  now: () => number;
}

export class FailureScanner {
  constructor(
    private readonly db: Pool,
    private readonly primary: RpcProvider,
    private readonly secondary: RpcProvider,
    private readonly alerts: AlertSink,
    private readonly opts: FailureScannerOptions,
  ) {}

  private get cursorKey(): string {
    return `${this.opts.stream}:failures`;
  }

  async cursor(): Promise<number> {
    const { rows } = await this.db.query('SELECT ledger FROM index_cursor WHERE stream = $1', [this.cursorKey]);
    return rows[0] ? Number(rows[0].ledger) : this.opts.startLedger - 1;
  }

  private async page(source: RpcProvider, from: number, to: number): Promise<TransactionPage | undefined> {
    try {
      const page = await source.transactions(from, to);
      return page.oldestLedger > from ? undefined : page;
    } catch {
      return undefined;
    }
  }

  async step(): Promise<{ kind: 'scanned'; from: number; to: number; failures: number; unclassified: number; source: string } | { kind: 'idle' } | { kind: 'blocked' }> {
    const cursor = await this.cursor();
    const from = cursor + 1;
    let latest: number;
    try {
      latest = (await this.primary.latestLedger()).sequence;
    } catch {
      latest = (await this.secondary.latestLedger()).sequence;
    }
    const to = Math.min(latest, from + this.opts.batchLedgers - 1);
    if (to < from) return { kind: 'idle' };
    let source = this.primary;
    let page = await this.page(this.primary, from, to);
    if (!page) {
      source = this.secondary;
      page = await this.page(this.secondary, from, to);
    }
    if (!page) {
      await this.alerts.fire({ rule: 'failure_scan_gap', severity: 'page', summary: 'No RPC source covers the ledgers needed to read failed calls', metrics: { from, to }, at: this.opts.now() });
      return { kind: 'blocked' };
    }
    const end = Math.min(to, page.latestLedger);
    const found = failedInvocations({ ...page, transactions: page.transactions.filter((t) => t.ledger <= end) }, this.opts.contract, this.opts.passphrase);
    for (const item of found) {
      if (item.code !== null) continue;
      const other = source === this.primary ? this.secondary : this.primary;
      try {
        const raw = await other.rawTransaction(item.txHash);
        if (raw) item.code = contractErrorCode(raw.diagnosticEventsXdr, this.opts.contract);
      } catch {
        continue;
      }
    }
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      for (const item of found) {
        await client.query(
          `INSERT INTO failed_invocations (tx_hash, stream, ledger, closed_at, fn, code, source)
           VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (tx_hash) DO NOTHING`,
          [item.txHash, this.opts.stream, item.ledger, item.closedAt, item.fn, item.code, source.name],
        );
      }
      await client.query(
        `INSERT INTO index_cursor (stream, ledger) VALUES ($1, $2) ON CONFLICT (stream) DO UPDATE SET ledger = EXCLUDED.ledger`,
        [this.cursorKey, end],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    return { kind: 'scanned', from, to: end, failures: found.length, unclassified: found.filter((f) => f.code === null).length, source: source.name };
  }

  async catchUp(limit = 10): Promise<void> {
    for (let i = 0; i < limit; i++) {
      const r = await this.step();
      if (r.kind !== 'scanned') return;
    }
  }
}
