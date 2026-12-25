import type { Pool } from 'pg';
import { hash, num } from 'starknet';
import { hexEquals, normalizeHex, SEPOLIA_STRK, splitU256, unpackU256 } from './assets';
import { Strk20SubmissionRejected, type RpcStarknetClient } from './rpc';
import { prepareInvoke, strk20InvokeDigest, type Strk20GasBounds, type Strk20Invoke } from './strk20-invoke';

const SET_PASSKEY = hash.getSelectorFromName('set_passkey_with_rp');
export const PASSKEY_ROTATION_MAX_FEE = 6n * 10n ** 18n;
const GAS = { l1_gas: 0n, l1_data_gas: 1_000n, l2_gas: 90_000_000n };
const PRICE_MARGIN = 2n;
const FUNDING_RETRY_MS = 5 * 60_000;
const ABANDON_MS = 60 * 60_000;

type GasPrices = Awaited<ReturnType<RpcStarknetClient['getGasPrices']>>;

function rotationBounds(prices: GasPrices): Strk20GasBounds {
  const bound = (name: keyof typeof GAS) => ({
    max_amount: num.toHex(GAS[name]), max_price_per_unit: num.toHex(prices[name] * PRICE_MARGIN),
  });
  return { l1_gas: bound('l1_gas'), l1_data_gas: bound('l1_data_gas'), l2_gas: bound('l2_gas') };
}

export function passkeyRotationCost(tx: Strk20Invoke): bigint {
  return Object.values(tx.resource_bounds).reduce((sum, b) => sum + BigInt(b.max_amount) * BigInt(b.max_price_per_unit), 0n);
}

export async function preparePasskeyRotation(
  chain: Pick<RpcStarknetClient, 'callContract' | 'getNonceAt' | 'getGasPrices'>,
  input: { account: string; x: string; y: string },
): Promise<{ transaction: Strk20Invoke; digest: string }> {
  const account = normalizeHex(input.account);
  const [rp, nonce, prices] = await Promise.all([
    chain.callContract(account, 'get_passkey_rp_id_hash', []), chain.getNonceAt(account, 'latest'), chain.getGasPrices(),
  ]);
  if (rp.length !== 2 || unpackU256(rp, 0) === 0n) throw new Error('Savings passkey unavailable');
  const args = [...splitU256(BigInt(input.x)), ...splitU256(BigInt(input.y)), ...splitU256(unpackU256(rp, 0))];
  const transaction = prepareInvoke(account, ['0x1', account, SET_PASSKEY, num.toHex(args.length), ...args],
    nonce, rotationBounds(prices), PASSKEY_ROTATION_MAX_FEE);
  return { transaction, digest: strk20InvokeDigest(transaction) };
}

interface OpenRotation {
  id: string;
  address: string;
  to_x: string;
  to_y: string;
  digest: string;
  transaction: Strk20Invoke;
  state: 'AUTHORIZED' | 'SUBMITTED';
  funding_tx_hash: string | null;
  funding_started_at: Date | null;
  created_at: Date;
}

export class StarknetPasskeyRotations {
  constructor(
    private readonly pool: Pool,
    private readonly chain: RpcStarknetClient,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async run(limit = 10): Promise<{ moved: number; failed: number; retrying: number }> {
    const { rows } = await this.pool.query<OpenRotation>(
      `select r.id, a.smart_account_address as address, r.to_x, r.to_y, r.digest, r.transaction, r.state,
              r.funding_tx_hash, r.funding_started_at, r.created_at
       from starknet.passkey_rotations r join starknet.accounts a on a.id = r.account_id
       where r.state in ('AUTHORIZED', 'SUBMITTED') order by r.updated_at limit $1`, [limit],
    );
    const result = { moved: 0, failed: 0, retrying: 0 };
    for (const row of rows) {
      try {
        const outcome = await this.advance(row);
        if (outcome) result[outcome] += 1;
      } catch {
        result.retrying += 1;
      }
    }
    return result;
  }

  private async settle(id: string, moved: boolean): Promise<'moved' | 'failed' | null> {
    const { rows } = await this.pool.query<{ settled: boolean }>('select starknet.settle_passkey_rotation($1, $2) as settled', [id, moved]);
    return rows[0]?.settled ? (moved ? 'moved' : 'failed') : null;
  }

  private async advance(row: OpenRotation): Promise<'moved' | 'failed' | null> {
    const head = await this.chain.getBlockHashAt(await this.chain.getBlockNumber());
    if (!head) throw new Error('Starknet block unavailable');
    const block = { block_hash: head };
    const [bound, nonce] = await Promise.all([
      this.chain.callContractAt(row.address, 'get_passkey', [], block),
      this.chain.getNonceAt(row.address, block),
    ]);
    if (bound.length !== 5) throw new Error('Savings passkey unavailable');
    if (BigInt(bound[0]!) === 1n && unpackU256(bound, 1) === BigInt(row.to_x) && unpackU256(bound, 3) === BigInt(row.to_y)) {
      return this.settle(row.id, true);
    }
    if (BigInt(nonce) > BigInt(row.transaction.nonce)) return this.settle(row.id, false);
    if (!hexEquals(strk20InvokeDigest(row.transaction), row.digest)) throw new Error('Savings passkey move changed');
    if (!(await this.funded(row))) return null;
    await this.pool.query(
      `update starknet.passkey_rotations set state = 'SUBMITTED', tx_hash = digest, updated_at = now()
       where id = $1 and state in ('AUTHORIZED', 'SUBMITTED')`, [row.id],
    );
    try {
      await this.chain.submitSignedInvoke(row.transaction);
    } catch (error) {
      if (!(error instanceof Strk20SubmissionRejected)) throw error;
      const stale = this.now().getTime() - row.created_at.getTime() > ABANDON_MS;
      if ((row.state === 'AUTHORIZED' || stale) && !(await this.chain.getTransactionReceipt(row.digest))) return this.settle(row.id, false);
    }
    return null;
  }

  private async funded(row: OpenRotation): Promise<boolean> {
    const required = passkeyRotationCost(row.transaction);
    if (required > PASSKEY_ROTATION_MAX_FEE) throw new Error('Savings passkey move costs too much');
    const words = await this.chain.callContract(SEPOLIA_STRK.address, 'balance_of', [row.address]);
    if (words.length !== 2) throw new Error('Savings gas unavailable');
    const held = unpackU256(words, 0);
    if (held >= required) return true;
    if (row.funding_tx_hash) {
      const receipt = await this.chain.getTransactionReceipt(row.funding_tx_hash);
      if (receipt && receipt.executionStatus !== 'REVERTED') return false;
    }
    if (row.funding_started_at && this.now().getTime() - row.funding_started_at.getTime() < FUNDING_RETRY_MS) return false;
    const claimed = await this.pool.query(
      `update starknet.passkey_rotations set funding_started_at = $2, funding_tx_hash = null, updated_at = now()
       where id = $1 and state = 'AUTHORIZED' and funding_started_at is not distinct from $3`,
      [row.id, this.now(), row.funding_started_at],
    );
    if (!claimed.rowCount) return false;
    const { txHash } = await this.chain.submitRelayedCalls({
      actorAddress: row.address, opId: row.digest, outsideNonce: null,
      calls: [{ contractAddress: SEPOLIA_STRK.address, entrypoint: 'transfer', calldata: [row.address, ...splitU256(required - held)] }],
    });
    await this.pool.query('update starknet.passkey_rotations set funding_tx_hash = $2 where id = $1', [row.id, normalizeHex(txHash)]);
    return false;
  }
}
