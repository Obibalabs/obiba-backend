import type { Pool } from 'pg';
import { withTx } from '@obiba/db';
import {
  RECOVERY_APPROVAL_LIFE_MS, freezeDigest, orderDigest, treasuryFreezeDigest, treasuryRecoveryDigest, usdUnits, verifyApprovalByKey, vetoDigest,
  type PasskeyApproval, type TreasuryOrder,
} from '@obiba/domain';
import { TREASURY_APPROVER, type AccountPolicyV2, type NearRpc, type Signer, type TreasuryBusinessView } from '@obiba/near';
import type { CosignResult, GuardianIdentity, RecoveryResult, UserTokenVerifier } from './guardian';

export interface SafeguardPolicy {
  networkId: string;
  rpId: string;
  decimals: ReadonlyMap<string, number>;
  treasury: { contract: string; orderMaxUsd: bigint; dailyMaxUsd: bigint } | null;
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const HEX_ID = /^[0-9a-f]{32}$/;
const ACTION_FRESH_MS = 10 * 60_000;
const MAX_FREEZE_MS = 3 * 86_400_000;
const MAX_ACTIONS_PER_HOUR = 20;

type Rules = Record<string, boolean>;

export class Safeguards {
  constructor(
    private readonly pool: Pool,
    private readonly rpc: Pick<NearRpc, 'view'>,
    private readonly signer: Signer,
    private readonly users: UserTokenVerifier,
    private readonly policy: SafeguardPolicy,
    private readonly now: () => number = () => Date.now(),
  ) {}

  private nowNs(): bigint {
    return BigInt(this.now()) * 1_000_000n;
  }

  private async record(ref: string, uid: string | null, usd: bigint, outcome: 'SIGNED' | 'REFUSED', rules: object): Promise<void> {
    await this.pool.query('insert into ops.guardian_decisions(op_id, uid, usd, outcome, rules) values ($1, $2, $3, $4, $5)', [ref, uid, usd.toString(), outcome, JSON.stringify(rules)]);
  }

  private async refuse(ref: string, uid: string | null, reason: string, rules: Rules = {}, usd = 0n): Promise<{ ok: false; reason: string }> {
    await this.record(ref, uid, usd, 'REFUSED', { ...rules, reason });
    return { ok: false, reason };
  }

  private failed(rules: Rules): string | null {
    const names = Object.entries(rules).filter(([, v]) => !v).map(([k]) => k);
    return names.length ? names.join(',') : null;
  }

  private async sign(digest: Uint8Array): Promise<string> {
    return Buffer.from(await this.signer.sign(digest)).toString('base64');
  }

  private business(contract: string, id: string): Promise<TreasuryBusinessView | null> {
    return this.rpc.view<TreasuryBusinessView>(contract, 'get_business', { business: id }).catch(() => null);
  }

  private account(id: string): Promise<AccountPolicyV2 | null> {
    return this.rpc.view<AccountPolicyV2>(id, 'get_policy', {}).catch(() => null);
  }

  async approveOrder(orderId: string, idToken: string): Promise<CosignResult> {
    if (!HEX_ID.test(orderId)) return { ok: false, reason: 'bad_request' };
    const ref = `order:${orderId}`;
    const row = (
      await this.pool.query<{ business_id: string; body: TreasuryOrder; digest: string; state: string; total: string; chain_id: string; founder_uid: string; user_status: string; recovering: boolean; restored: boolean }>(
        `select o.business_id, o.body, o.digest, o.state, o.total_units::text as total, t.chain_id, t.founder_uid, u.status as user_status, ops.recovery_open(t.founder_uid) as recovering,
                exists (select 1 from ops.treasury_recoveries r where r.business_id = o.business_id and r.state in ('WAITING', 'BEGUN')) as restored
           from ops.treasury_orders o join ops.treasury_businesses t on t.business_id = o.business_id join identity.users u on u.uid = t.founder_uid where o.order_id = $1`,
        [orderId],
      )
    ).rows[0];
    const cfg = this.policy.treasury;
    if (!row || !cfg) return this.refuse(ref, null, 'unknown_order');
    const decimals = this.policy.decimals.get(row.body.token);
    const usd = decimals === undefined ? 0n : usdUnits(BigInt(row.total), decimals);
    let identity: GuardianIdentity;
    try {
      identity = await this.users.verify(idToken);
    } catch {
      return this.refuse(ref, row.founder_uid, 'identity_invalid', {}, usd);
    }
    const approvals = (await this.pool.query<{ uid: string; key: string; approval: PasskeyApproval }>('select uid, key, approval from ops.treasury_order_approvals where order_id = $1', [orderId])).rows;
    const live = await this.business(cfg.contract, row.chain_id);
    let digest: Buffer | null;
    try {
      digest = orderDigest(this.policy.networkId, cfg.contract, row.chain_id, row.body);
    } catch {
      digest = null;
    }
    const able = new Set((live?.members ?? []).filter((m) => (m.roles & TREASURY_APPROVER) !== 0).map((m) => m.key));
    const approved = new Set(approvals.filter((a) => digest !== null && a.approval.key === a.key && able.has(a.key) && verifyApprovalByKey(a.approval, this.policy.rpId, digest)).map((a) => a.key));
    const rules: Rules = {
      identity_matches: identity.uid === row.founder_uid && approvals.some((a) => a.uid === identity.uid),
      email_verified: identity.emailVerified,
      user_active: row.user_status === 'active',
      no_recovery: !row.recovering && !row.restored,
      order_waiting: row.state === 'DRAFT',
      order_intact: digest !== null && digest.toString('hex') === row.digest && row.body.order_id === orderId && row.body.total === row.total,
      single_run: row.body.max_runs === 1 && row.body.route === 'intents',
      order_in_time: BigInt(row.body.end_at_ns) > this.nowNs(),
      known_token: decimals !== undefined,
      chain_readable: live !== null,
      policy_current: live !== null && live.policy_version === row.body.policy_version,
      no_recovery_on_chain: live !== null && live.recovery_at_ns === null,
      not_frozen: live !== null && BigInt(live.frozen_until_ns) <= this.nowNs(),
      enough_approvals: live !== null && approved.size >= live.threshold,
      within_order_cap: usd > 0n && usd <= cfg.orderMaxUsd,
    };
    const why = this.failed(rules);
    if (why || !digest) return this.refuse(ref, row.founder_uid, why ?? 'order', rules, usd);
    const signature = await withTx(this.pool, async (c) => {
      await c.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`treasury_cap:${row.business_id}`]);
      const spent = await c.query<{ usd: string }>(
        `select coalesce(sum(d.usd), 0)::text as usd from (select distinct on (g.op_id) g.op_id, g.usd from ops.guardian_decisions g
            where g.op_id like 'order:%' and g.outcome = 'SIGNED' and g.decided_at > now() - interval '24 hours' and g.op_id <> $2 order by g.op_id) d
          where (select o.business_id from ops.treasury_orders o where o.order_id = substr(d.op_id, 7)) = $1`,
        [row.business_id, ref],
      );
      if (BigInt(spent.rows[0]!.usd) + usd > cfg.dailyMaxUsd) return null;
      const sig = await this.sign(digest);
      await c.query("insert into ops.guardian_decisions(op_id, uid, usd, outcome, rules) values ($1, $2, $3, 'SIGNED', $4)", [ref, row.founder_uid, usd.toString(), JSON.stringify(rules)]);
      return sig;
    });
    if (signature === null) return this.refuse(ref, row.founder_uid, 'daily_cap', rules, usd);
    return { ok: true, signature };
  }

  async treasuryRecovery(id: string, expiresAtNs: string): Promise<RecoveryResult> {
    if (!UUID.test(id) || !/^\d{1,20}$/.test(expiresAtNs)) return { ok: false, reason: 'bad_request' };
    const ref = `recovery:treasury:${id}`;
    const row = (
      await this.pool.query<{ state: string; old_key: string; new_key: string; founder_key: string; chain_id: string; founder_uid: string; uid: string; status: string; account_id: string }>(
        `select m.state, m.old_key, m.new_key, t.founder_key, t.chain_id, t.founder_uid, r.uid, r.status, r.account_id
           from ops.treasury_recoveries m join ops.recoveries r on r.id = m.recovery_id join ops.treasury_businesses t on t.business_id = m.business_id where m.id = $1`,
        [id],
      )
    ).rows[0];
    const cfg = this.policy.treasury;
    if (!row || !cfg) return this.refuse(ref, null, 'unknown_recovery');
    const [near, live] = await Promise.all([this.account(row.account_id), this.business(cfg.contract, row.chain_id)]);
    const left = Number(BigInt(expiresAtNs) / 1_000_000n) - this.now();
    const rules: Rules = {
      move_open: row.state === 'WAITING',
      owner_matches: row.uid === row.founder_uid && row.old_key === row.founder_key,
      account_restored: row.status === 'COMPLETED' && near !== null && near.version === 2 && near.recovery_at_ns === null && near.passkeys.length === 1 && near.passkeys[0] === row.new_key,
      chain_readable: live !== null,
      old_key_on_chain: live !== null && live.members.some((m) => m.key === row.old_key) && !live.members.some((m) => m.key === row.new_key),
      no_recovery_on_chain: live !== null && live.recovery_at_ns === null,
      approval_in_time: left > 0 && left <= RECOVERY_APPROVAL_LIFE_MS,
    };
    const why = this.failed(rules);
    if (why || !live) return this.refuse(ref, row.uid, why ?? 'chain', rules);
    const signature = await this.sign(treasuryRecoveryDigest(this.policy.networkId, cfg.contract, row.chain_id, live.nonce, row.old_key, row.new_key, expiresAtNs));
    await this.record(ref, row.uid, 0n, 'SIGNED', rules);
    return { ok: true, signature, guardianNonce: live.nonce };
  }

  async securityAction(id: string): Promise<RecoveryResult> {
    if (!UUID.test(id)) return { ok: false, reason: 'bad_request' };
    const ref = `security:${id}`;
    const row = (await this.pool.query<{ kind: string; target: string; state: string; until_ns: string | null; created_at: Date }>('select kind, target, state, until_ns::text, created_at from ops.security_actions where id = $1', [id])).rows[0];
    if (!row) return this.refuse(ref, null, 'unknown_action');
    const recent = await this.pool.query<{ n: string }>("select count(*)::text as n from ops.guardian_decisions where op_id like 'security:%' and outcome = 'SIGNED' and decided_at > now() - interval '1 hour'");
    const left = row.until_ns === null ? 0 : Number(BigInt(row.until_ns) / 1_000_000n) - this.now();
    const rules: Rules = {
      action_waiting: row.state === 'REQUESTED',
      action_fresh: this.now() - new Date(row.created_at).getTime() <= ACTION_FRESH_MS,
      within_hourly_cap: Number(recent.rows[0]!.n) < MAX_ACTIONS_PER_HOUR,
    };
    if (row.until_ns !== null) rules.within_freeze_window = left > 0 && left <= MAX_FREEZE_MS;
    let digest: Buffer | null = null;
    let nonce = '0';
    let uid: string | null = null;
    if (row.kind === 'FREEZE_BUSINESS') {
      const cfg = this.policy.treasury;
      const known = (await this.pool.query<{ chain_id: string; founder_uid: string }>('select chain_id, founder_uid from ops.treasury_businesses where business_id = $1', [row.target])).rows[0];
      const live = cfg && known ? await this.business(cfg.contract, known.chain_id) : null;
      uid = known?.founder_uid ?? null;
      rules.chain_readable = live !== null;
      if (cfg && known && live && row.until_ns !== null) digest = treasuryFreezeDigest(this.policy.networkId, cfg.contract, known.chain_id, row.until_ns);
    } else {
      const known = (await this.pool.query<{ uid: string }>('select uid from chain.accounts where account_id = $1 and contract_version = 2', [row.target])).rows[0];
      const live = known ? await this.account(row.target) : null;
      uid = known?.uid ?? null;
      rules.chain_readable = live !== null && live.version === 2;
      rules.guardian_on_chain = live !== null && live.guardian === (await this.signer.publicKey());
      if (row.kind === 'STOP_CHANGES') rules.change_waiting = live !== null && [live.guardian_change_at_ns, live.upgrade_at_ns, live.limits_at_ns].some((v) => v !== null);
      if (live) {
        nonce = live.nonce;
        digest = row.kind === 'STOP_CHANGES' ? vetoDigest(this.policy.networkId, row.target, nonce) : freezeDigest(this.policy.networkId, row.target, nonce, row.until_ns!);
      }
    }
    const why = this.failed(rules);
    if (why || !digest) return this.refuse(ref, uid, why ?? 'chain', rules);
    const signature = await this.sign(digest);
    await this.record(ref, uid, 0n, 'SIGNED', rules);
    return { ok: true, signature, guardianNonce: nonce };
  }
}
