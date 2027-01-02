import type { Pool } from 'pg';
import type { Logger } from 'pino';
import { DESKS, passkeyFromCose, recoveryExpiryNs, treasuryRecoveryDigest, verifyEd25519, type RecoveryDesk } from '@obiba/domain';
import { cloudCaller } from '@obiba/near';
import { GoogleAuth } from 'google-auth-library';
import type { TreasuryChain } from './treasury-clients';

const RETRY_MS = 60_000;
const CONFIRM_MS = 20_000;
const WAIT_MS = 10 * 60_000;
const SIGNATURE = /^[A-Za-z0-9+/]{86}==$/;

export interface TreasuryRecoveryInput {
  id: string;
  account: string;
  newKey: string;
  oldKey: string;
  business: string;
  expiresAtNs: string;
}

export interface TreasuryCosigner {
  publicKey: string;
  sign(input: TreasuryRecoveryInput): Promise<string>;
}

interface Row {
  id: string;
  business_id: string;
  chain_id: string;
  old_key: string;
  new_key: string;
  account_id: string;
  state: 'WAITING' | 'BEGUN';
}

export class TreasuryRecoveries {
  constructor(
    private readonly pool: Pool,
    private readonly chain: Pick<TreasuryChain, 'business' | 'call'>,
    private readonly parties: { network: string; treasury: string; guardian: TreasuryCosigner; desks: readonly TreasuryCosigner[] },
    private readonly log: Logger,
    private readonly now: () => number = () => Date.now(),
  ) {
    if (parties.desks.length !== DESKS.length) throw new Error('Treasury recovery needs both desks');
  }

  async run(limit = 10): Promise<{ moved: number; stopped: number; retrying: number }> {
    await this.open();
    const { rows } = await this.pool.query<Row>(
      `select m.id, m.business_id, t.chain_id, m.old_key, m.new_key, r.account_id, m.state
         from ops.treasury_recoveries m join ops.recoveries r on r.id = m.recovery_id join ops.treasury_businesses t on t.business_id = m.business_id
        where m.state in ('WAITING', 'BEGUN') and m.next_attempt_at <= to_timestamp($1 / 1000.0) order by m.next_attempt_at limit $2`,
      [this.now(), limit],
    );
    const result = { moved: 0, stopped: 0, retrying: 0 };
    for (const row of rows) {
      try {
        const outcome = await this.advance(row);
        if (outcome) result[outcome] += 1;
      } catch (err) {
        await this.later(row.id, RETRY_MS);
        this.log.warn({ recovery: row.id, err: (err as Error).message.slice(0, 120) }, 'treasury recovery deferred');
        result.retrying += 1;
      }
    }
    return result;
  }

  private async open(): Promise<void> {
    const { rows } = await this.pool.query<{ recovery_id: string; business_id: string; founder_key: string; cose: string }>(
      `select r.id as recovery_id, t.business_id, t.founder_key, p.public_key as cose
         from ops.recoveries r
         join chain.accounts n on n.account_id = r.account_id and n.contract_version = 2
         join identity.passkeys p on p.uid = r.uid and p.device_public_key = r.new_public_key and p.status = 'active'
         join ops.treasury_businesses t on t.founder_uid = r.uid and t.state = 'ACTIVE' and t.created_at < r.updated_at
        where r.status = 'COMPLETED'
          and not exists (select 1 from ops.treasury_recoveries m where m.business_id = t.business_id and (m.recovery_id = r.id or m.state in ('WAITING', 'BEGUN')))
          and not exists (select 1 from ops.recoveries later where later.uid = r.uid and later.created_at > r.created_at and later.status not in ('FAILED', 'CANCELLED'))
        limit 50`,
    );
    for (const row of rows) {
      const key = passkeyFromCose(Buffer.from(row.cose, 'base64url'));
      if (key === row.founder_key) continue;
      await this.pool.query('insert into ops.treasury_recoveries(recovery_id, business_id, old_key, new_key, next_attempt_at) values ($1, $2, $3, $4, to_timestamp($5 / 1000.0)) on conflict do nothing', [
        row.recovery_id, row.business_id, row.founder_key, key, this.now(),
      ]);
    }
  }

  private async later(id: string, ms: number): Promise<void> {
    await this.pool.query('update ops.treasury_recoveries set next_attempt_at = to_timestamp($2 / 1000.0), updated_at = now() where id = $1', [id, this.now() + ms]);
  }

  private async settle(row: Row, policyVersion: number | null): Promise<void> {
    await this.pool.query('select ops.settle_treasury_recovery($1, $2)', [row.id, policyVersion]);
  }

  private async advance(row: Row): Promise<'moved' | 'stopped' | null> {
    const live = await this.chain.business(row.chain_id);
    if (!live) throw new Error('business unreadable');
    const has = (key: string) => live.members.some((m) => m.key === key);
    if (has(row.new_key) && !has(row.old_key)) {
      await this.settle(row, live.policy_version);
      return 'moved';
    }
    if (live.recovery_at_ns !== null) {
      if (row.state === 'WAITING') await this.pool.query("update ops.treasury_recoveries set state = 'BEGUN', updated_at = now() where id = $1 and state = 'WAITING'", [row.id]);
      const wait = Number(BigInt(live.recovery_at_ns) / 1_000_000n) - this.now();
      if (wait > 0) {
        await this.later(row.id, Math.min(Math.max(wait, CONFIRM_MS), WAIT_MS));
        return null;
      }
      await this.later(row.id, CONFIRM_MS);
      const { refused } = await this.chain.call({ method: 'complete_recovery', args: { business: row.chain_id } });
      if (refused) throw new Error(refused);
      return null;
    }
    if (row.state === 'BEGUN' || !has(row.old_key)) {
      await this.settle(row, null);
      await this.pool.query("select ops.raise_security_alert($1, 'HIGH', 'Treasury recovery was stopped', $2, 'contracts', $3)", [
        `treasury_recovery:${row.id}`,
        'A business Treasury could not be moved to the new passkey of its owner because the request was stopped on chain. Contact the business before doing anything else.',
        [row.business_id],
      ]);
      return 'stopped';
    }
    const expiresAtNs = recoveryExpiryNs(this.now() - 60_000);
    const input = { id: row.id, account: row.account_id, newKey: row.new_key, oldKey: row.old_key, business: row.chain_id, expiresAtNs };
    const digest = treasuryRecoveryDigest(this.parties.network, this.parties.treasury, row.chain_id, live.nonce, row.old_key, row.new_key, expiresAtNs);
    const signed = await Promise.all([this.parties.guardian, ...this.parties.desks].map(async (who) => {
      const signature = await who.sign(input);
      if (!SIGNATURE.test(signature) || !verifyEd25519(who.publicKey, digest, Buffer.from(signature, 'base64'))) throw new Error('approval does not match');
      return signature;
    }));
    await this.later(row.id, CONFIRM_MS);
    const { refused } = await this.chain.call({
      method: 'begin_recovery',
      args: { business: row.chain_id, old_key: row.old_key, new_key: row.new_key, expires_at_ns: expiresAtNs, guardian_sig: signed[0]!, desks: { keys: this.parties.desks.map((d) => d.publicKey), sigs: signed.slice(1) } },
    });
    if (refused) throw new Error(refused);
    return null;
  }
}

async function post(url: string, body: unknown, headers: Record<string, string> = {}): Promise<{ signature?: unknown }> {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000), redirect: 'error' });
  if (!res.ok) throw new Error(`treasury approval responded ${res.status}`);
  return (await res.json()) as { signature?: unknown };
}

function signatureOf(body: { signature?: unknown }): string {
  if (typeof body?.signature !== 'string') throw new Error('treasury approval refused');
  return body.signature;
}

export function deskTreasurySigner(d: RecoveryDesk): TreasuryCosigner {
  return {
    publicKey: d.publicKey,
    sign: async ({ account, newKey, oldKey, business, expiresAtNs }) => signatureOf(await post(`${d.url}/v1/treasury`, { account, newKey, oldKey, business, expiresAtNs })),
  };
}

export function guardianTreasurySigner(cfg: { url: string; audience?: string; devToken?: string; publicKey: string }): TreasuryCosigner {
  const auth = new GoogleAuth();
  return {
    publicKey: cfg.publicKey,
    async sign({ id, expiresAtNs }) {
      const url = `${cfg.url}/v1/treasury-recovery`;
      const data = { recovery_id: id, expires_at_ns: expiresAtNs };
      if (cfg.devToken) return signatureOf(await post(url, data, { authorization: `Bearer ${cfg.devToken}` }));
      const client = await cloudCaller(auth, cfg.audience!);
      return signatureOf((await client.request<{ signature?: unknown }>({ url, method: 'POST', data, timeout: 10_000 })).data);
    },
  };
}
