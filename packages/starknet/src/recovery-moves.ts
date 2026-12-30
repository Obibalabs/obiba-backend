import type { Pool } from 'pg';
import { passkeyPoint } from './account-provisioning';
import { hexEquals, normalizeHex } from './assets';
import {
  councilBeginCall, councilDigest, councilObjectCall, councilSignatureValid, heldByCouncil, readCouncilAccount,
  type CouncilAccount, type CouncilAction, type StarkSignature,
} from './recovery-council';
import type { RpcStarknetClient } from './rpc';
import type { StarknetCallPayload } from './types';

const RETRY_MS = 60_000;
const CONFIRM_MS = 20_000;
const WAIT_MS = 10 * 60_000;

export interface SavingsCosigner {
  publicKey: string;
  sign(input: { moveId: string; account: string; newKey: string; savings: string; action: CouncilAction }): Promise<StarkSignature>;
}

export interface CouncilParties {
  chainId: string;
  council: string;
  guardian: SavingsCosigner;
  desks: readonly SavingsCosigner[];
}

function compressedKey(p: { x: string; y: string }): string {
  const x = BigInt(p.x).toString(16).padStart(64, '0');
  return Buffer.from(`${BigInt(p.y) & 1n ? '03' : '02'}${x}`, 'hex').toString('base64');
}

interface Move {
  id: string;
  account_id: string;
  address: string;
  near_account: string;
  near_status: string;
  to_key: string;
  to_x: string;
  to_y: string;
  state: 'WAITING' | 'BEGUN';
}

export class StarknetRecoveryMoves {
  constructor(
    private readonly pool: Pool,
    private readonly chain: Pick<RpcStarknetClient, 'callContract' | 'submitRelayedCalls'>,
    private readonly parties: CouncilParties,
    private readonly now: () => Date = () => new Date(),
  ) {
    if (parties.desks.length !== 2) throw new Error('Savings recovery needs both desks');
  }

  async run(limit = 10): Promise<{ moved: number; stopped: number; retrying: number }> {
    await this.open();
    const { rows } = await this.pool.query<Move>(
      `select m.id, m.account_id, a.smart_account_address as address, r.account_id as near_account, r.status as near_status, m.to_key, m.to_x, m.to_y, m.state
         from starknet.recovery_moves m
         join starknet.accounts a on a.id = m.account_id
         join ops.recoveries r on r.id = m.recovery_id
        where m.state in ('WAITING', 'BEGUN') and m.next_attempt_at <= $1
        order by m.next_attempt_at limit $2`,
      [this.now(), limit],
    );
    const result = { moved: 0, stopped: 0, retrying: 0 };
    for (const move of rows) {
      try {
        const outcome = await this.advance(move);
        if (outcome) result[outcome] += 1;
      } catch {
        await this.later(move.id, RETRY_MS);
        result.retrying += 1;
      }
    }
    return result;
  }

  private async open(): Promise<void> {
    const { rows } = await this.pool.query<{ recovery_id: string; account_id: string; owner_uid: string; passkey_id: string; cose: string }>(
      `select r.id as recovery_id, a.id as account_id, a.owner_uid, p.id as passkey_id, p.public_key as cose
         from ops.recoveries r
         join chain.accounts n on n.account_id = r.account_id and n.contract_version = 2
         join identity.passkeys p on p.uid = r.uid and p.device_public_key = r.new_public_key
         join starknet.accounts a on a.owner_uid = r.uid and a.account_class = 'PERSONAL' and a.status <> 'ARCHIVED' and a.guardian_address = $1
        where r.status in ('PENDING_TIMELOCK', 'COMPLETED') and r.updated_at > $2::timestamptz - interval '30 days'
          and not exists (select 1 from starknet.recovery_moves m where m.account_id = a.id and (m.recovery_id = r.id or m.state in ('WAITING', 'BEGUN')))
          and not exists (select 1 from ops.recoveries later where later.uid = r.uid and later.created_at > r.created_at and later.status in ('PENDING_TIMELOCK', 'COMPLETED'))
        limit 50`,
      [normalizeHex(this.parties.council), this.now()],
    );
    for (const row of rows) {
      const point = passkeyPoint(row.cose);
      if (!point) continue;
      await this.pool.query(
        `insert into starknet.recovery_moves(recovery_id, account_id, owner_uid, to_passkey_id, to_key, to_x, to_y, next_attempt_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict do nothing`,
        [row.recovery_id, row.account_id, row.owner_uid, row.passkey_id, compressedKey(point), point.x, point.y, this.now()],
      );
    }
  }

  private async later(id: string, ms: number): Promise<void> {
    await this.pool.query('update starknet.recovery_moves set next_attempt_at = $2, updated_at = now() where id = $1', [id, new Date(this.now().getTime() + ms)]);
  }

  private async settle(id: string, moved: boolean): Promise<void> {
    await this.pool.query('select starknet.settle_recovery_move($1, $2)', [id, moved]);
  }

  private async submit(move: Move, call: StarknetCallPayload, column: 'begin_tx_hash' | 'finish_tx_hash' | null): Promise<void> {
    await this.later(move.id, CONFIRM_MS);
    const { txHash } = await this.chain.submitRelayedCalls({ actorAddress: move.address, calls: [call], opId: `0x${move.id.replaceAll('-', '')}`, outsideNonce: null });
    if (column) await this.pool.query(`update starknet.recovery_moves set ${column} = $2, updated_at = now() where id = $1`, [move.id, normalizeHex(txHash)]);
  }

  private async signed(who: SavingsCosigner, move: Move, action: CouncilAction, digest: string): Promise<StarkSignature | null> {
    try {
      const signature = await who.sign({ moveId: move.id, account: move.near_account, newKey: move.to_key, savings: move.address, action });
      return councilSignatureValid(who.publicKey, digest, signature) ? signature : null;
    } catch {
      return null;
    }
  }

  private async advance(move: Move): Promise<'moved' | 'stopped' | null> {
    const { council, chainId } = this.parties;
    const state: CouncilAccount = await readCouncilAccount((address, method, calldata) => this.chain.callContract(address, method, calldata), council, move.address);
    const x = BigInt(move.to_x);
    const y = BigInt(move.to_y);
    if (state.passkeyX === x && state.passkeyY === y) {
      await this.settle(move.id, true);
      return 'moved';
    }
    if (!heldByCouncil(state, council)) throw new Error('savings recovery is not set up');
    const ours = state.waiting && state.pendingX === x && state.pendingY === y;
    const digest = (action: CouncilAction) => councilDigest({ chainId, council, action, account: move.address, x: ours ? state.pendingX : x, y: ours ? state.pendingY : y, nonce: state.nonce });
    if (['CANCELLED', 'FAILED'].includes(move.near_status)) {
      if (!ours) {
        await this.settle(move.id, false);
        return 'stopped';
      }
      const objection = await this.signed(this.parties.guardian, move, 'OBJECT', digest('OBJECT'));
      if (!objection) throw new Error('objection unavailable');
      await this.submit(move, councilObjectCall(council, move.address, objection), null);
      return null;
    }
    if (ours) {
      if (move.state === 'WAITING') await this.pool.query("update starknet.recovery_moves set state = 'BEGUN', updated_at = now() where id = $1 and state = 'WAITING'", [move.id]);
      const wait = state.readyAt * 1_000 - this.now().getTime();
      if (wait > 0 || move.near_status !== 'COMPLETED') await this.later(move.id, Math.min(Math.max(wait, CONFIRM_MS), WAIT_MS));
      else await this.submit(move, { contractAddress: move.address, entrypoint: 'finalize_recovery', calldata: [] }, 'finish_tx_hash');
      return null;
    }
    if (state.waiting) throw new Error('another savings change is waiting');
    const begin = digest('BEGIN');
    const [guardian, support, security] = await Promise.all([this.parties.guardian, ...this.parties.desks].map((who) => this.signed(who, move, 'BEGIN', begin)));
    if (!guardian || !support || !security) throw new Error('savings approvals unavailable');
    await this.submit(move, councilBeginCall(council, move.address, x, y, guardian, [support, security]), 'begin_tx_hash');
    return null;
  }
}

export function recoverableBy(account: { guardianAddress: string | null }, council: string): boolean {
  return account.guardianAddress !== null && hexEquals(account.guardianAddress, council);
}
