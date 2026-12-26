import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { CIRCLE_SEPOLIA_USDC, hexEquals } from './assets';
import { strk20Felt } from './strk20-invoke';
import type { Strk20ProofBlock } from './strk20-prover';
import type { Strk20SepoliaPool } from './strk20-sepolia';
import type { Strk20SubmissionRecovery } from './strk20-submission-recovery';

type Strk20Recovery = Pick<Strk20SubmissionRecovery, 'replacement'>;

type AnchorRow = {
  submission_nonce: string | null;
  proof_block_number: string | null;
  proof_block_hash: string | null;
};

type State = 'PREPARED' | 'SUBMISSION_UNKNOWN' | 'SUBMITTED' | 'RECONCILED' | 'REVERTED' | 'EXPIRED' | 'SUPERSEDED';
export type Strk20Intent = {
  uid: string;
  accountId: string;
  requestKey: string;
  direction: 'SHIELD' | 'TRANSFER' | 'WITHDRAW';
  amountUnits: bigint;
  maxGasFee: bigint;
  maxPoolFee: bigint;
  recipientId?: string;
  destinationAddress?: string;
};

type OperationRow = {
  id: string;
  direction: Strk20Intent['direction'];
  recipient_id: string | null;
  destination_address: string | null;
  amount_units: string;
  max_gas_fee: string;
  max_pool_fee: string;
  state: State;
  reservation_expires_at: Date;
  transaction_hash: string | null;
  l2_confirmed_at: Date | null;
};

export type Strk20DiscoveredNote = {
  id: string; nullifier: string; amountUnits: string; createdBlock: number; transactionHash: string;
};
type Discovery = (account: string, block: Strk20ProofBlock) => Promise<{
  registered: boolean; block?: Strk20ProofBlock; notes: Strk20DiscoveredNote[];
}>;
type NoteRow = { note_id: string; nullifier: string; amount_units: string };

export const STRK20_PAYROLL_UID = 'payroll:payer';
const SENDER = "((a.account_class = 'PERSONAL' and a.passkey_enabled) or a.account_class = 'PAYROLL')";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const u128 = 1n << 128n;
const addressLimit = (1n << 251n) - 256n;

export type Strk20AuthorizationStage = 'ALLOWANCE' | 'PROOF' | 'SUBMIT';
export type Strk20AuthorizationBinding = {
  operationId: string;
  accountId: string;
  uid: string;
  stage: Strk20AuthorizationStage;
  chainId: string;
  poolAddress: string;
  accountAddress: string;
  asset: string;
  direction: Strk20Intent['direction'];
  amountUnits: bigint;
  recipientAddress: string | null;
  maxGasFee: bigint;
  maxPoolFee: bigint;
};
type AuthorizationRow = {
  operation_id: string; account_id: string; owner_uid: string; stage: string; chain_id: string;
  pool_address: string; account_address: string; asset: string; direction: string;
  amount_units: string; recipient_address: string | null; max_gas_fee: string; max_pool_fee: string;
};

const authorizationStages = new Set<string>(['ALLOWANCE', 'PROOF', 'SUBMIT']);

export class Strk20Operations {
  constructor(private readonly db: Pool) {}

  private async transaction<T>(apply: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.db.connect();
    try {
      await client.query('begin');
      const result = await apply(client);
      await client.query('commit');
      return result;
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      client.release();
    }
  }

  async reserve(intent: Strk20Intent, proofBlock?: Strk20ProofBlock) {
    const { direction, accountId, amountUnits, maxPoolFee, maxGasFee, uid } = intent;
    const recipientId = intent.recipientId?.toLowerCase() ?? null;
    const requested = intent.destinationAddress ? strk20Felt(intent.destinationAddress, addressLimit) : null;
    if (!uuid.test(accountId) || !uuid.test(intent.requestKey) || !uid ||
        !['SHIELD', 'TRANSFER', 'WITHDRAW'].includes(direction) || amountUnits <= 0n || amountUnits >= u128 ||
        maxGasFee < 0n || maxGasFee >= u128 || maxPoolFee < 0n || maxPoolFee >= u128 ||
        (direction === 'TRANSFER' ? !recipientId || !uuid.test(recipientId) || recipientId === accountId.toLowerCase() : recipientId !== null) ||
        (requested !== null && (direction !== 'WITHDRAW' || requested === '0x0'))) {
      throw new Error('Invalid STRK20 intent');
    }
    if (direction !== 'SHIELD' && (!proofBlock || !Number.isSafeInteger(proofBlock.number) || proofBlock.number < 10 ||
        strk20Felt(proofBlock.hash) === '0x0')) throw new Error('STRK20 proof block unavailable');
    return this.transaction(async (client) => {
      const [account] = (await client.query<{ asset_contract: string; public_balance_units: string; smart_account_address: string; account_class: string }>(
        `select a.asset_contract, a.public_balance_units, a.smart_account_address, a.account_class from starknet.accounts a where a.id = $1 and a.owner_uid = $2
         and ${SENDER} and a.status = 'ACTIVE' and not a.frozen for update`, [accountId, uid],
      )).rows;
      if (!account || !hexEquals(account.asset_contract, CIRCLE_SEPOLIA_USDC.address) ||
          (account.account_class === 'PAYROLL' && direction === 'WITHDRAW')) throw new Error('STRK20 account unavailable');
      const destination = requested !== null && !hexEquals(requested, account.smart_account_address) ? requested : null;
      if (recipientId) {
        const [recipient] = (await client.query<{ asset_contract: string }>(
          `select asset_contract from starknet.accounts where id = $1 and account_class = 'PERSONAL'
           and status = 'ACTIVE' and passkey_enabled and not frozen and can_receive`, [recipientId],
        )).rows;
        if (!recipient || !hexEquals(recipient.asset_contract, CIRCLE_SEPOLIA_USDC.address)) throw new Error('STRK20 recipient unavailable');
      }
      await client.query(
        `with expired as (
           update starknet.strk20_operations set state = 'EXPIRED', updated_at = now()
           where account_id = $1 and state = 'PREPARED' and reservation_expires_at <= now() returning id
         ) delete from starknet.strk20_note_reservations where operation_id in (select id from expired)`, [accountId],
      );
      const [prior] = (await client.query<OperationRow>(
        'select * from starknet.strk20_operations where account_id = $1 and request_key = $2', [accountId, intent.requestKey],
      )).rows;
      if (prior) {
        if (prior.direction !== direction || prior.recipient_id !== recipientId || prior.destination_address !== destination ||
            BigInt(prior.amount_units) !== amountUnits ||
            BigInt(prior.max_gas_fee) !== maxGasFee || BigInt(prior.max_pool_fee) !== maxPoolFee) throw new Error('STRK20 request changed');
        return this.view(client, prior);
      }
      const active = await client.query(
        `select 1 from starknet.strk20_operations where account_id = $1
         and state in ('PREPARED', 'SUBMISSION_UNKNOWN', 'SUBMITTED') and l2_confirmed_at is null`,
        [accountId],
      );
      if (active.rowCount) throw new Error('STRK20 operation already in progress');
      const ids: string[] = [];
      if (direction === 'SHIELD') {
        const { rows: [outgoing] } = await client.query<{ units: string }>(
          `select coalesce(sum(units), 0)::text as units from starknet.savings_returns where account_id = $1 and state = 'QUEUED'`, [accountId],
        );
        if (BigInt(account.public_balance_units) - BigInt(outgoing!.units) < amountUnits) throw new Error('Insufficient public USDC');
      } else {
        const [coverage] = (await client.query<{ note_ids: string[] | null; amount_units: string }>(
          `with candidates as (
             select n.note_id, n.amount_units from starknet.strk20_notes n
             where n.account_id = $1 and n.spent_block is null and n.created_block <= $2::bigint - 10
               and n.verified_block = $2 and n.verified_block_hash = $3
               and not exists (select 1 from starknet.strk20_operations pending where pending.transaction_hash = n.created_tx_hash
                 and pending.state in ('SUBMISSION_UNKNOWN', 'SUBMITTED') and pending.l2_confirmed_at is null)
               and not exists (select 1 from starknet.strk20_note_reservations r where r.note_id = n.note_id)
             order by n.amount_units desc, n.note_id limit 64 for update
           ), chosen as (
             select *, sum(amount_units) over (order by amount_units desc, note_id) - amount_units as prior_units from candidates
           ) select array_agg(note_id order by amount_units desc, note_id) as note_ids,
                    coalesce(sum(amount_units), 0) as amount_units from chosen where prior_units < $4::numeric`,
          [accountId, proofBlock!.number, strk20Felt(proofBlock!.hash), amountUnits.toString()],
        )).rows;
        if (!coverage?.note_ids || BigInt(coverage.amount_units) < amountUnits) throw new Error('Insufficient verified spendable USDC');
        ids.push(...coverage.note_ids);
      }
      const [operation] = (await client.query<OperationRow>(
        `insert into starknet.strk20_operations(id, account_id, recipient_id, request_key, direction, amount_units,
           max_gas_fee, max_pool_fee, destination_address, reservation_expires_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,now() + interval '5 minutes') returning *`,
        [randomUUID(), accountId, recipientId, intent.requestKey, direction, amountUnits.toString(), String(maxGasFee), String(maxPoolFee), destination],
      )).rows;
      await client.query(
        `insert into starknet.strk20_note_reservations(note_id, account_id, operation_id)
         select note_id, $2, $3 from unnest($1::text[]) note_id`, [ids, accountId, operation!.id],
      );
      return this.view(client, operation!);
    });
  }

  private async view(client: PoolClient, row: OperationRow) {
    const { rows } = await client.query<{ note_id: string }>(
      'select note_id from starknet.strk20_note_reservations where operation_id = $1 order by note_id', [row.id],
    );
    return { id: row.id, state: row.state, expiresAt: row.reservation_expires_at,
      transactionHash: row.transaction_hash, notes: rows.map(({ note_id }) => note_id) };
  }

  async openExecution(operationId: string, uid: string, accountClassHash: string) {
    return this.transaction(async (client) => {
      const [row] = (await client.query<OperationRow & {
        account_id: string; request_key: string; owner_uid: string; source: string; recipient: string | null;
        account_class: 'PERSONAL' | 'PAYROLL';
      }>(
        `select o.*, a.owner_uid, a.account_class, a.smart_account_address as source, r.smart_account_address as recipient
         from starknet.strk20_operations o join starknet.accounts a on a.id = o.account_id
         left join starknet.accounts r on r.id = o.recipient_id and r.account_class = 'PERSONAL'
           and r.status = 'ACTIVE' and r.can_receive and not r.frozen and r.passkey_enabled
         where o.id = $1 and a.owner_uid = $2 and ${SENDER} and a.status = 'ACTIVE' and not a.frozen
           and o.state = 'PREPARED' and o.reservation_expires_at > now()`, [operationId, uid],
      )).rows;
      if (!row || (row.direction === 'TRANSFER' && !row.recipient)) throw new Error('STRK20 operation unavailable');
      return {
        intent: { uid, accountId: row.account_id, requestKey: row.request_key, direction: row.direction, amountUnits: BigInt(row.amount_units),
          maxGasFee: BigInt(row.max_gas_fee), maxPoolFee: BigInt(row.max_pool_fee), recipientId: row.recipient_id ?? undefined,
          destinationAddress: row.destination_address ?? undefined },
        operation: await this.view(client, row),
        account: { id: row.account_id, address: row.source, uid: row.owner_uid, classHash: strk20Felt(accountClassHash), accountClass: row.account_class },
        recipient: row.recipient ? { id: row.recipient_id, address: row.recipient, accountClass: 'PERSONAL' } : null,
      };
    });
  }

  private static authorizationColumns(digest: string, binding: Strk20AuthorizationBinding) {
    const address = (value: string) => {
      const felt = strk20Felt(value, addressLimit);
      if (felt === '0x0') throw new Error('Invalid STRK20 authorization');
      return felt;
    };
    const tx = strk20Felt(digest);
    const amount = binding.amountUnits;
    const recipient = binding.recipientAddress === null ? null : address(binding.recipientAddress);
    if (tx === '0x0' || !uuid.test(binding.operationId) || !uuid.test(binding.accountId) || !binding.uid ||
        !authorizationStages.has(binding.stage) || typeof amount !== 'bigint' || amount <= 0n || amount >= u128 ||
        typeof binding.maxGasFee !== 'bigint' || binding.maxGasFee < 0n || binding.maxGasFee >= u128 ||
        typeof binding.maxPoolFee !== 'bigint' || binding.maxPoolFee < 0n || binding.maxPoolFee >= u128 ||
        (binding.direction === 'TRANSFER' && recipient === null) || (binding.direction === 'SHIELD' && recipient !== null)) {
      throw new Error('Invalid STRK20 authorization');
    }
    const accountAddress = address(binding.accountAddress);
    const poolAddress = address(binding.poolAddress);
    if (accountAddress === poolAddress || recipient === accountAddress || recipient === poolAddress) throw new Error('Invalid STRK20 authorization');
    return {
      digest: tx, operation_id: binding.operationId, account_id: binding.accountId, owner_uid: binding.uid,
      stage: binding.stage, chain_id: strk20Felt(binding.chainId), pool_address: poolAddress,
      account_address: accountAddress, asset: address(binding.asset), direction: binding.direction,
      amount_units: amount.toString(), recipient_address: recipient,
      max_gas_fee: binding.maxGasFee.toString(), max_pool_fee: binding.maxPoolFee.toString(),
    };
  }

  private static sameAuthorization(stored: AuthorizationRow, expected: ReturnType<typeof Strk20Operations.authorizationColumns>) {
    return stored.operation_id === expected.operation_id && stored.account_id === expected.account_id &&
      stored.owner_uid === expected.owner_uid && stored.stage === expected.stage &&
      hexEquals(stored.chain_id, expected.chain_id) && hexEquals(stored.pool_address, expected.pool_address) &&
      hexEquals(stored.account_address, expected.account_address) && hexEquals(stored.asset, expected.asset) &&
      stored.direction === expected.direction && BigInt(stored.amount_units) === BigInt(expected.amount_units) &&
      (stored.recipient_address === null) === (expected.recipient_address === null) &&
      (stored.recipient_address === null || hexEquals(stored.recipient_address, expected.recipient_address!)) &&
      BigInt(stored.max_gas_fee) === BigInt(expected.max_gas_fee) &&
      BigInt(stored.max_pool_fee) === BigInt(expected.max_pool_fee);
  }

  async recordAuthorization(digest: string, binding: Strk20AuthorizationBinding) {
    const row = Strk20Operations.authorizationColumns(digest, binding);
    return this.transaction(async (client) => {
      const inserted = await client.query(
        `insert into starknet.strk20_authorizations (digest, operation_id, account_id, owner_uid, stage, chain_id,
           pool_address, account_address, asset, direction, amount_units, recipient_address, max_gas_fee, max_pool_fee)
         select $1, $2, $3, a.owner_uid, $4, $5, $6, $7, $8, o.direction, o.amount_units, $9::text, o.max_gas_fee, o.max_pool_fee
         from starknet.strk20_operations o join starknet.accounts a on a.id = o.account_id
         where o.id = $2 and o.account_id = $3 and a.owner_uid = $10 and o.direction = $11
           and o.amount_units = $12 and o.max_gas_fee = $13 and o.max_pool_fee = $14
           and (o.direction <> 'WITHDRAW' or o.destination_address is not distinct from $9::text)
         on conflict (digest) do nothing`,
        [row.digest, row.operation_id, row.account_id, row.stage, row.chain_id, row.pool_address, row.account_address,
          row.asset, row.recipient_address, row.owner_uid, row.direction, row.amount_units, row.max_gas_fee, row.max_pool_fee],
      );
      if (inserted.rowCount) return;
      const [stored] = (await client.query<AuthorizationRow>(
        'select * from starknet.strk20_authorizations where digest = $1', [row.digest])).rows;
      if (!stored || !Strk20Operations.sameAuthorization(stored, row)) throw new Error('STRK20 authorization changed');
    });
  }

  async requireAuthorization(digest: string, binding: Strk20AuthorizationBinding) {
    const row = Strk20Operations.authorizationColumns(digest, binding);
    const [stored] = (await this.db.query<AuthorizationRow>(
      'select * from starknet.strk20_authorizations where digest = $1', [row.digest])).rows;
    if (!stored || !Strk20Operations.sameAuthorization(stored, row)) throw new Error('STRK20 authorization changed');
  }

  async recordSubmission(
    operationId: string, accountId: string, transactionHash: string, submissionNonce: string, proofBlock: Strk20ProofBlock,
  ) {
    const tx = strk20Felt(transactionHash);
    const nonce = strk20Felt(submissionNonce);
    const blockHash = strk20Felt(proofBlock.hash);
    if (tx === '0x0' || blockHash === '0x0' || !Number.isSafeInteger(proofBlock.number) || proofBlock.number < 0) {
      throw new Error('Invalid STRK20 transaction');
    }
    const { rowCount } = await this.db.query(
      `update starknet.strk20_operations set state = 'SUBMISSION_UNKNOWN', transaction_hash = $3,
         submission_nonce = $4, proof_block_number = $5, proof_block_hash = $6, updated_at = now()
       where id = $1 and account_id = $2 and (
         (state = 'PREPARED' and reservation_expires_at > now())
         or (state = 'SUBMISSION_UNKNOWN' and transaction_hash = $3 and submission_nonce = $4
             and proof_block_number = $5 and proof_block_hash = $6)
       )`, [operationId, accountId, tx, nonce, proofBlock.number, blockHash],
    );
    if (!rowCount) throw new Error('STRK20 submission unavailable');
  }

  async releaseUnsubmitted(operationId: string) {
    return this.transaction(async (client) => {
      const { rowCount } = await client.query(
        `update starknet.strk20_operations set state = 'EXPIRED', updated_at = now()
         where id = $1 and state = 'PREPARED' and transaction_hash is null`, [operationId],
      );
      if (rowCount) await client.query('delete from starknet.strk20_note_reservations where operation_id = $1', [operationId]);
      return rowCount === 1;
    });
  }

  async releaseRefused(operationId: string, transactionHash: string) {
    return this.transaction(async (client) => {
      const { rowCount } = await client.query(
        `update starknet.strk20_operations set state = 'EXPIRED', transaction_hash = null, submission_nonce = null,
           proof_block_number = null, proof_block_hash = null, updated_at = now()
         where id = $1 and state = 'SUBMISSION_UNKNOWN' and transaction_hash = $2`, [operationId, strk20Felt(transactionHash)],
      );
      if (rowCount) await client.query('delete from starknet.strk20_note_reservations where operation_id = $1', [operationId]);
      return rowCount === 1;
    });
  }

  async confirmSubmission(operationId: string, transactionHash: string) {
    const { rowCount } = await this.db.query(
      `update starknet.strk20_operations set state = 'SUBMITTED', updated_at = now()
       where id = $1 and transaction_hash = $2 and state in ('SUBMISSION_UNKNOWN', 'SUBMITTED')`,
      [operationId, strk20Felt(transactionHash)],
    );
    if (!rowCount) throw new Error('STRK20 submission unavailable');
  }

  async recoverSubmission(operationId: string, recovery: Strk20Recovery) {
    const [operation] = (await this.db.query<OperationRow & AnchorRow & { account_id: string; source: string }>(
      `select o.*, a.smart_account_address as source from starknet.strk20_operations o
       join starknet.accounts a on a.id = o.account_id and a.account_class in ('PERSONAL', 'PAYROLL')
       where o.id = $1`, [operationId],
    )).rows;
    if (!operation || operation.state !== 'SUBMISSION_UNKNOWN' || !operation.transaction_hash ||
        operation.submission_nonce === null || operation.proof_block_number === null || !operation.proof_block_hash) {
      return operation?.state;
    }
    const { rows: reserved } = await this.db.query<{ nullifier: string }>(
      `select n.nullifier from starknet.strk20_note_reservations r
       join starknet.strk20_notes n on n.account_id = r.account_id and n.note_id = r.note_id
       where r.operation_id = $1 order by n.note_id`, [operationId],
    );
    const found = await recovery.replacement({
      transactionHash: operation.transaction_hash,
      account: operation.source,
      nonce: operation.submission_nonce,
      proofBlock: { number: Number(operation.proof_block_number), hash: operation.proof_block_hash },
      reservedNullifiers: reserved.map(({ nullifier }) => nullifier),
    });
    if (!found) return operation.state;
    return this.transaction(async (client) => {
      const changed = await client.query(
        `update starknet.strk20_operations set state = 'SUPERSEDED', replacement_tx_hash = $3,
           replacement_block_number = $4, replacement_block_hash = $5, updated_at = now()
         where id = $1 and transaction_hash = $2 and state = 'SUBMISSION_UNKNOWN'`,
        [operationId, operation.transaction_hash, found.transactionHash, found.block.number, found.block.hash],
      );
      if (!changed.rowCount) return 'SUBMISSION_UNKNOWN';
      await client.query('delete from starknet.strk20_note_reservations where operation_id = $1', [operationId]);
      return 'SUPERSEDED';
    });
  }

  private async recordedOutputs(accountId: string, tx: string, block: Strk20ProofBlock): Promise<Strk20DiscoveredNote[] | null> {
    const covered = await this.db.query(
      'select 1 from starknet.strk20_note_snapshots where account_id = $1 and block_number >= $2', [accountId, block.number],
    );
    if (!covered.rowCount) return null;
    const { rows } = await this.db.query<NoteRow>(
      `select n.note_id, n.nullifier, n.amount_units from starknet.strk20_notes n
       where n.account_id = $1 and n.created_tx_hash = $2 and n.created_block = $3 and n.verified_block >= $3
       order by n.note_id`,
      [accountId, strk20Felt(tx), block.number],
    );
    return rows.map((row) => ({
      id: row.note_id, nullifier: row.nullifier, amountUnits: row.amount_units,
      createdBlock: block.number, transactionHash: tx,
    }));
  }

  private async saveObservedNote(client: PoolClient, accountId: string, block: Strk20ProofBlock, note: Strk20DiscoveredNote) {
    const id = strk20Felt(note.id);
    const nullifier = strk20Felt(note.nullifier);
    const amount = BigInt(note.amountUnits);
    if (id === '0x0' || nullifier === '0x0' || amount <= 0n || amount >= u128 ||
        !Number.isSafeInteger(note.createdBlock) || note.createdBlock < 0 || note.createdBlock > block.number) {
      throw new Error('Invalid STRK20 note');
    }
    const { rowCount } = await client.query(
      `insert into starknet.strk20_notes(note_id, account_id, nullifier, amount_units, created_block, verified_block, verified_block_hash, created_tx_hash)
       values ($1,$2,$3,$4,$5,$6,$7,$8)
       on conflict (note_id) do update set verified_block = greatest(strk20_notes.verified_block, excluded.verified_block),
         verified_block_hash = case when strk20_notes.verified_block <= excluded.verified_block
           then excluded.verified_block_hash else strk20_notes.verified_block_hash end
       where strk20_notes.account_id = excluded.account_id and strk20_notes.nullifier = excluded.nullifier
         and strk20_notes.amount_units = excluded.amount_units and strk20_notes.created_block = excluded.created_block
         and strk20_notes.created_tx_hash = excluded.created_tx_hash
         and (strk20_notes.spent_block is null or strk20_notes.spent_block > excluded.verified_block)`,
      [id, accountId, nullifier, String(amount), note.createdBlock, block.number, strk20Felt(block.hash), strk20Felt(note.transactionHash)],
    );
    if (!rowCount) throw new Error('STRK20 note changed');
  }

  async refreshNotes(accountId: string, uid: string, block: Strk20ProofBlock, discover: Discovery) {
    const [account] = (await this.db.query<{ smart_account_address: string }>(
      `select smart_account_address from starknet.accounts where id = $1 and owner_uid = $2 and account_class in ('PERSONAL', 'PAYROLL')
       and asset_contract = $3 and status = 'ACTIVE' and not frozen`,
      [accountId, uid, '0x' + BigInt(CIRCLE_SEPOLIA_USDC.address).toString(16)],
    )).rows;
    if (!account) throw new Error('STRK20 account unavailable');
    const snapshot = await discover(account.smart_account_address, block);
    if (!snapshot.registered || snapshot.block?.number !== block.number || !hexEquals(snapshot.block.hash, block.hash)) return;
    await this.transaction(async (client) => {
      const locked = await client.query(
        `select id from starknet.accounts where id = $1 and owner_uid = $2 and smart_account_address = $3
         and account_class in ('PERSONAL', 'PAYROLL') and status = 'ACTIVE' and not frozen for update`, [accountId, uid, account.smart_account_address],
      );
      if (!locked.rowCount) throw new Error('STRK20 account unavailable');
      for (const note of snapshot.notes) await this.saveObservedNote(client, accountId, block, note);
      await client.query(
        `insert into starknet.strk20_note_snapshots(account_id, block_number, block_hash) values ($1,$2,$3)
         on conflict (account_id) do update set block_number = excluded.block_number, block_hash = excluded.block_hash, checked_at = now()
         where strk20_note_snapshots.block_number <= excluded.block_number`, [accountId, block.number, strk20Felt(block.hash)],
      );
    });
  }

  async proofFloor(accountId: string) {
    if (!uuid.test(accountId)) throw new Error('STRK20 account unavailable');
    const [row] = (await this.db.query<{ floor: string }>(
      `select greatest(
         coalesce((select max(e.settled_block) from starknet.strk20_ledger_entries e where e.account_id = $1), 0),
         coalesce((select max(greatest(n.created_block, coalesce(n.spent_block, 0))) from starknet.strk20_notes n
           where n.account_id = $1), 0),
         coalesce((select s.block_number from starknet.strk20_note_snapshots s where s.account_id = $1), 0),
         coalesce((select max(o.replacement_block_number) from starknet.strk20_operations o
           where o.account_id = $1 and o.replacement_block_number is not null), 0)
       ) as floor`, [accountId],
    )).rows;
    const floor = Number(row?.floor ?? 0);
    if (!Number.isSafeInteger(floor) || floor < 0) throw new Error('STRK20 proof block unavailable');
    return floor;
  }

  async l2ConfirmedAt(operationId: string): Promise<Date | null> {
    const { rows } = await this.db.query<{ l2_confirmed_at: Date | null }>(
      'select l2_confirmed_at from starknet.strk20_operations where id = $1', [operationId],
    );
    return rows[0]?.l2_confirmed_at ?? null;
  }

  async runReconciliationBatch(
    chain: Pick<Strk20SepoliaPool, 'finalizedOperation' | 'verifySettlement'> & Partial<Pick<Strk20SepoliaPool, 'acceptedOperation' | 'revertedOperation' | 'submissionLapsed'>>,
    discover: Discovery,
    recovery?: Strk20Recovery,
  ) {
    const { rows } = await this.db.query<{ id: string }>(
      `select id from starknet.strk20_operations where state in ('SUBMISSION_UNKNOWN', 'SUBMITTED')
       order by updated_at, id limit 20`,
    );
    let settled = 0;
    let failed = 0;
    let superseded = 0;
    const reasons = new Map<string, number>();
    for (const { id } of rows) {
      try {
        const status = await this.reconcile(id, chain, discover);
        if (status === 'RECONCILED' || status === 'REVERTED') settled++;
        else if (status === 'SUBMISSION_UNKNOWN' && recovery) {
          if (await this.recoverSubmission(id, recovery) === 'SUPERSEDED') superseded++;
        }
      } catch (error) {
        failed++;
        const reason = error instanceof Error && error.message ? error.message : 'unknown';
        reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
      } finally {
        await this.db.query(
          `update starknet.strk20_operations set updated_at = now() where id = $1 and state in ('SUBMISSION_UNKNOWN','SUBMITTED')`, [id],
        );
      }
    }
    return { settled, failed, superseded,
      failures: [...reasons].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count) };
  }

  async reconcile(operationId: string,
    chain: Pick<Strk20SepoliaPool, 'finalizedOperation' | 'verifySettlement'> & Partial<Pick<Strk20SepoliaPool, 'acceptedOperation' | 'revertedOperation' | 'submissionLapsed'>>,
    discover: Discovery) {
    const [operation] = (await this.db.query<OperationRow & AnchorRow & { account_id: string; source: string; account_class: string; recipient: string | null }>(
      `select o.*, a.smart_account_address as source, a.account_class, r.smart_account_address as recipient from starknet.strk20_operations o
       join starknet.accounts a on a.id = o.account_id and a.account_class in ('PERSONAL', 'PAYROLL')
       left join starknet.accounts r on r.id = o.recipient_id and r.account_class = 'PERSONAL'
       where o.id = $1`, [operationId],
    )).rows;
    if (!operation?.transaction_hash || !['SUBMISSION_UNKNOWN', 'SUBMITTED'].includes(operation.state)) return operation?.state;
    const tx = operation.transaction_hash;
    const finalized = await chain.finalizedOperation(tx) ??
      (operation.account_class === 'PAYROLL' && !operation.l2_confirmed_at && chain.revertedOperation ? await chain.revertedOperation(tx) : null);
    if (!finalized) {
      const payroll = operation.account_class === 'PAYROLL';
      if ((operation.state === 'SUBMITTED' || payroll) && !operation.l2_confirmed_at && chain.acceptedOperation) {
        const accepted = await chain.acceptedOperation(tx).catch(() => null);
        if (accepted) {
          await this.db.query(
            `update starknet.strk20_operations set state = 'SUBMITTED', l2_confirmed_at = now(), l2_confirmed_block = $3
             where id = $1 and transaction_hash = $2 and (state = 'SUBMITTED' or ($4 and state = 'SUBMISSION_UNKNOWN')) and l2_confirmed_at is null`,
            [operationId, tx, accepted.block.number, payroll],
          );
        } else if (payroll && operation.state === 'SUBMISSION_UNKNOWN' && operation.proof_block_number !== null && chain.submissionLapsed &&
            await chain.submissionLapsed(tx, Number(operation.proof_block_number))) {
          return await this.releaseRefused(operationId, tx) ? 'EXPIRED' : operation.state;
        }
      }
      return operation.state;
    }
    if (finalized.status === 'REVERTED') {
      const gas = finalized.gasFee;
      if (gas === null || gas > BigInt(operation.max_gas_fee)) return operation.state;
      return this.transaction(async (client) => {
        const changed = await client.query(
          `update starknet.strk20_operations set state = 'REVERTED', updated_at = now()
           where id = $1 and transaction_hash = $2 and state in ('SUBMISSION_UNKNOWN','SUBMITTED')`, [operationId, tx],
        );
        if (changed.rowCount) {
          await client.query('delete from starknet.strk20_note_reservations where operation_id = $1', [operationId]);
          if (gas > 0n) await client.query(
            `insert into starknet.strk20_ledger_entries(operation_id, account_id, entry_kind, units, settled_block, settled_block_hash)
             values ($1,$2,'GAS_FRI',$3,$4,$5)`, [operationId, operation.account_id, String(-gas), finalized.block.number, finalized.block.hash],
          );
        }
        return changed.rowCount ? 'REVERTED' : undefined;
      });
    }
    const { block } = finalized;
    const atReceipt = (snapshot: Awaited<ReturnType<Discovery>>) => {
      if (!snapshot.registered || snapshot.block?.number !== block.number || !hexEquals(snapshot.block.hash, block.hash)) {
        throw new Error('STRK20 note discovery pending');
      }
      return snapshot.notes.filter((note) => note.createdBlock === block.number && hexEquals(note.transactionHash, tx));
    };
    const outputs = async (address: string, accountId: string): Promise<Strk20DiscoveredNote[]> => {
      try {
        return atReceipt(await discover(address, block));
      } catch (error) {
        const recorded = await this.recordedOutputs(accountId, tx, block);
        const mayBeEmpty = operation.direction === 'WITHDRAW' || (operation.direction === 'TRANSFER' && accountId === operation.account_id && recorded !== null);
        if (!recorded?.length && !mayBeEmpty) throw error;
        return recorded ?? [];
      }
    };
    const [change, credits, reserved] = await Promise.all([
      outputs(operation.source, operation.account_id),
      operation.recipient && operation.recipient_id
        ? outputs(operation.recipient, operation.recipient_id) : Promise.resolve<Strk20DiscoveredNote[]>([]),
      this.db.query<NoteRow>(`select n.note_id, n.nullifier, n.amount_units from starknet.strk20_note_reservations r
        join starknet.strk20_notes n on n.account_id = r.account_id and n.note_id = r.note_id
        where r.operation_id = $1 and n.spent_block is null order by n.note_id`, [operationId]),
    ]);
    const inputs = reserved.rows;
    const sum = (notes: Strk20DiscoveredNote[]) => notes.reduce((total, note) => total + BigInt(note.amountUnits), 0n);
    const debit = inputs.reduce((total, note) => total + BigInt(note.amount_units), 0n);
    const amount = BigInt(operation.amount_units);
    const matched = operation.direction === 'SHIELD'
      ? debit === 0n && sum(change) === amount
      : debit === amount + sum(change) && (operation.direction === 'WITHDRAW' || !!operation.recipient_id && sum(credits) === amount);
    if (!matched) return operation.state;
    const evidence = await chain.verifySettlement({
      direction: operation.direction, transactionHash: tx, account: operation.source, amountUnits: amount,
      ...(operation.destination_address ? { destination: operation.destination_address } : {}),
      outputNotes: [...change, ...credits].map((note) => note.id), consumedNullifiers: inputs.map((note) => note.nullifier),
      maxGasFee: BigInt(operation.max_gas_fee), maxPoolFee: BigInt(operation.max_pool_fee),
    });
    if (!evidence || evidence.blockHash !== block.hash || evidence.blockNumber !== block.number || evidence.transactionHash !== tx) return operation.state;
    return this.transaction(async (client) => {
      const [locked] = (await client.query<Pick<OperationRow, 'state'>>(
        'select state from starknet.strk20_operations where id = $1 and transaction_hash = $2 for update', [operationId, tx],
      )).rows;
      if (!locked || !['SUBMISSION_UNKNOWN', 'SUBMITTED'].includes(locked.state)) return locked?.state;
      await client.query('select id from starknet.accounts where id = any($1::uuid[]) order by id for update',
        [[operation.account_id, operation.recipient_id].filter(Boolean)]);
      const { rowCount } = await client.query(
        `update starknet.strk20_notes set spent_block = $3 where account_id = $1 and note_id = any($2::text[])
         and spent_block is null`, [operation.account_id, inputs.map((note) => note.note_id), block.number],
      );
      if (rowCount !== inputs.length) throw new Error('STRK20 reservations changed');
      for (const note of change) await this.saveObservedNote(client, operation.account_id, block, note);
      if (operation.recipient_id) for (const note of credits) await this.saveObservedNote(client, operation.recipient_id, block, note);
      const entries: Array<[string, string, bigint]> = [
        [operation.account_id, 'SAVINGS_USDC', operation.direction === 'SHIELD' ? amount : -amount],
        [operation.account_id, 'GAS_FRI', -evidence.gasFee], [operation.account_id, 'POOL_FRI', -evidence.poolFee],
      ];
      if (operation.direction === 'TRANSFER') entries.push([operation.recipient_id!, 'SAVINGS_USDC', amount]);
      else if (!operation.destination_address) entries.push([operation.account_id, 'PUBLIC_USDC', operation.direction === 'SHIELD' ? -amount : amount]);
      for (const [accountId, kind, units] of entries) {
        if (units === 0n) continue;
        await client.query(
          `insert into starknet.strk20_ledger_entries(operation_id, account_id, entry_kind, units, settled_block, settled_block_hash)
           values ($1,$2,$3,$4,$5,$6)`, [operationId, accountId, kind, String(units), block.number, block.hash],
        );
      }
      await client.query('delete from starknet.strk20_note_reservations where operation_id = $1', [operationId]);
      await client.query(`update starknet.strk20_operations set state = 'RECONCILED', updated_at = now() where id = $1`, [operationId]);
      return 'RECONCILED';
    });
  }
}
