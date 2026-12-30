import { createHash } from 'node:crypto';
import { Inject } from '@nestjs/common';
import { Args, Context, Field, ID, InputType, Int, Mutation, ObjectType, Query, Resolver } from '@nestjs/graphql';
import type { Pool, PoolClient } from 'pg';
import { withUserTx } from '@obiba/db';
import {
  collectAttestations, deskSetHash, settleBackup, isSealedBox, passkeyFromCose, statementHash, validStatement, vaultReady,
  type PasskeyApproval, type RecoveryDesk, type SealedBox, type VaultRelease, type VaultStatement,
} from '@obiba/domain';
import { STARKNET_SEPOLIA_CHAIN_ID } from '@obiba/starknet-service';
import { APP_CONFIG, type AppConfig } from '../config';
import { appError } from '../errors';
import { AuditService } from '../infra/audit';
import { GuardianClient } from '../infra/guardian-client';
import { NearChain } from '../infra/near-chain';
import { PG_POOL } from '../infra/tokens';
import { Public, RateLimit, type BackupKind } from '../security/decorators';
import { identityOf, type ObibaRequest } from '../security/request';

const KINDS = ['STELLAR', 'SAVINGS', 'EARN'];
const REF = /^[\x21-\x7e]{1,200}$/;
const UUID = /^[0-9a-f-]{36}$/;
const MAX_ITEMS = 20;

@InputType()
export class RecoveryItemInput {
  @Field() kind!: string;
  @Field() ref!: string;
  @Field() boxJson!: string;
}

@ObjectType()
export class RecoveryItemView {
  @Field() kind!: string;
  @Field() ref!: string;
  @Field() boxJson!: string;
}

@ObjectType()
export class RecoveryPasskeyView {
  @Field() credentialId!: string;
  @Field() publicKey!: string;
  @Field() prfSalt!: string;
}

@ObjectType()
export class RecoverySavingsView {
  @Field(() => ID) accountId!: string;
  @Field() accountAddress!: string;
  @Field() chainId!: string;
  @Field() keyId!: string;
}

@ObjectType()
export class RecoveryVaultView {
  @Field() required!: boolean;
  @Field() ready!: boolean;
  @Field(() => String, { nullable: true }) guardianBoxKey!: string | null;
  @Field(() => String, { nullable: true }) accountId!: string | null;
  @Field(() => String, { nullable: true }) contactName!: string | null;
  @Field(() => String, { nullable: true }) contactPhone!: string | null;
  @Field(() => String, { nullable: true }) statementJson!: string | null;
  @Field(() => String, { nullable: true }) pendingStatementJson!: string | null;
  @Field(() => [String]) saved!: string[];
  @Field(() => [String]) needed!: string[];
  @Field() restored!: boolean;
  @Field(() => [RecoverySavingsView]) savings!: RecoverySavingsView[];
  @Field(() => [RecoveryPasskeyView]) passkeys!: RecoveryPasskeyView[];
}

@ObjectType()
export class OpenedVaultView {
  @Field() statementJson!: string;
  @Field() boxJson!: string;
  @Field(() => [RecoveryItemView]) items!: RecoveryItemView[];
}

function parsed<T>(raw: string, field: string, limit = 6_000): T {
  if (typeof raw !== 'string' || raw.length > limit) throw appError('BAD_INPUT', field);
  try {
    const v = JSON.parse(raw) as T;
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('object');
    return v;
  } catch {
    throw appError('BAD_INPUT', field);
  }
}

@Resolver()
export class RecoveryVaultResolver {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly guardian: GuardianClient,
    private readonly chain: NearChain,
    private readonly audit: AuditService,
  ) {}

  private desks(): RecoveryDesk[] {
    if (!this.config.RECOVERY_DESKS) throw appError('SERVICE_PAUSED');
    return this.config.RECOVERY_DESKS;
  }

  private async accountOf(c: PoolClient, uid: string): Promise<{ account: string | null; name: string | null; phone: string | null }> {
    const r = (
      await c.query<{ account: string | null; name: string | null; phone: string | null }>(
        `select coalesce(a.account_id, u.account_name || $2) as account, u.display_name as name, case when u.phone_verified_at is not null then u.phone_e164 end as phone
           from identity.users u left join chain.accounts a on a.uid = u.uid where u.uid = $1`,
        [uid, this.config.ACCOUNT_SUFFIX],
      )
    ).rows[0];
    return r ?? { account: null, name: null, phone: null };
  }

  private async addItems(c: PoolClient, uid: string, vaultId: string, items: RecoveryItemInput[]): Promise<void> {
    if (!Array.isArray(items) || items.length > MAX_ITEMS) throw appError('BAD_INPUT', 'items');
    for (const item of items) {
      const box = parsed<SealedBox>(item.boxJson, 'items');
      if (!KINDS.includes(item.kind) || !REF.test(item.ref) || !isSealedBox(box)) throw appError('BAD_INPUT', 'items');
      await c.query('insert into ops.recovery_vault_items(vault_id, uid, kind, ref, box) values ($1, $2, $3, $4, $5) on conflict do nothing', [vaultId, uid, item.kind as BackupKind, item.ref, JSON.stringify(box)]);
    }
  }

  @Query(() => RecoveryVaultView)
  @RateLimit('spending_read')
  async recoveryVault(@Context('req') req: ObibaRequest): Promise<RecoveryVaultView> {
    const { uid } = identityOf(req);
    const off = !this.config.RECOVERY_DESKS;
    return withUserTx(this.pool, uid, async (c) => {
      const { account, name, phone } = await this.accountOf(c, uid);
      const vaults = (await c.query<{ vault_id: string; status: string; statement: VaultStatement }>("select vault_id, status, statement from ops.recovery_vaults where status in ('PENDING', 'CURRENT') order by created_at desc")).rows;
      const current = vaults.find((v) => v.status === 'CURRENT');
      const pending = vaults.find((v) => v.status === 'PENDING');
      const items = current ? (await c.query<{ id: string }>("select kind || ':' || ref as id from ops.recovery_vault_items where vault_id = $1", [current.vault_id])).rows.map((r) => r.id) : [];
      const ready = (await c.query<{ ok: boolean }>('select ops.recovery_ready($1) as ok', [uid])).rows[0]?.ok === true;
      const needed = (await c.query<{ id: string }>("select kind || ':' || ref as id from ops.recovery_refs($1)", [uid])).rows.map((r) => r.id);
      const chainId = this.config.STARKNET_CHAIN_ID ?? STARKNET_SEPOLIA_CHAIN_ID;
      const savings = (
        await c.query<{ accountId: string; accountAddress: string; keyId: string }>(
          `select a.id as "accountId", a.smart_account_address as "accountAddress", b.tongo_x as "keyId"
             from starknet.accounts a cross join lateral starknet.savings_key_id(a.id) b where a.owner_uid = $1 and a.status <> 'ARCHIVED'`,
          [uid],
        )
      ).rows.map((s) => ({ ...s, chainId }));
      const passkeys = (await c.query<{ credential_id: string; public_key: string; prf_salt: string }>("select credential_id, public_key, prf_salt from identity.passkeys where uid = $1 and status = 'active' order by created_at", [uid])).rows;
      const restored = current ? ((await c.query("select 1 from ops.recoveries r join ops.recovery_vaults v on v.vault_id = $1 where r.uid = $2 and r.status = 'COMPLETED' and r.updated_at > v.created_at limit 1", [current.vault_id, uid])).rowCount ?? 0) > 0 : false;
      return {
        required: !off,
        ready: off || ready,
        guardianBoxKey: this.config.GUARDIAN_BOX_KEY ?? null,
        accountId: account,
        contactName: name,
        contactPhone: phone,
        statementJson: current ? JSON.stringify(current.statement) : null,
        pendingStatementJson: pending ? JSON.stringify(pending.statement) : null,
        savings,
        saved: items,
        needed,
        restored,
        passkeys: passkeys.map((p) => ({ credentialId: p.credential_id, publicKey: passkeyFromCose(Buffer.from(p.public_key, 'base64url')), prfSalt: p.prf_salt })),
      };
    });
  }

  @Mutation(() => Boolean)
  @RateLimit('recovery_vault')
  async saveRecoveryVault(
    @Context('req') req: ObibaRequest,
    @Args('statementJson') statementJson: string,
    @Args('guardianBoxJson') guardianBoxJson: string,
    @Args('items', { type: () => [RecoveryItemInput] }) items: RecoveryItemInput[],
  ): Promise<boolean> {
    const { uid, emailVerified } = identityOf(req);
    if (!emailVerified) throw appError('EMAIL_NOT_VERIFIED');
    const desks = this.desks();
    const s = parsed<VaultStatement>(statementJson, 'statementJson');
    const box = parsed<SealedBox>(guardianBoxJson, 'guardianBoxJson');
    if (!validStatement(s) || s.network !== this.config.NEAR_NETWORK || !isSealedBox(box) || s.desks.some((d, i) => d !== desks[i]!.publicKey)) throw appError('BAD_INPUT', 'statementJson');
    let held: boolean;
    try {
      held = await this.guardian.vaultCheck(s, box);
    } catch {
      throw appError('SERVICE_PAUSED');
    }
    if (!held) throw appError('BAD_INPUT', 'guardianBoxJson');
    await withUserTx(this.pool, uid, async (c) => {
      const { account } = await this.accountOf(c, uid);
      if (!account || account !== s.account) throw appError('BAD_INPUT', 'statementJson');
      const saved = await c.query(
        'insert into ops.recovery_vaults(vault_id, uid, account_id, statement, statement_hash, guardian_box) values ($1, $2, $3, $4, $5, $6) on conflict do nothing returning vault_id',
        [s.vaultId, uid, account, JSON.stringify(s), statementHash(s), JSON.stringify(box)],
      );
      if (!saved.rowCount) {
        const same = await c.query('select 1 from ops.recovery_vaults where vault_id = $1 and statement_hash = $2', [s.vaultId, statementHash(s)]);
        if (!same.rowCount) throw appError('CONFLICT');
      }
      await this.addItems(c, uid, s.vaultId, items);
      await this.audit.record({ actor: uid, action: 'recovery.backup.save', outcome: 'ALLOWED', requestId: req.requestId }, c);
    });
    return true;
  }

  @Mutation(() => Boolean)
  @RateLimit('recovery_vault')
  async addRecoveryItems(
    @Context('req') req: ObibaRequest,
    @Args('vaultId') vaultId: string,
    @Args('items', { type: () => [RecoveryItemInput] }) items: RecoveryItemInput[],
  ): Promise<boolean> {
    const { uid } = identityOf(req);
    return withUserTx(this.pool, uid, async (c) => {
      const open = await c.query("select 1 from ops.recovery_vaults where vault_id = $1 and status in ('PENDING', 'CURRENT')", [vaultId]);
      if (!open.rowCount) throw appError('NOT_FOUND', 'vaultId');
      await this.addItems(c, uid, vaultId, items);
      return true;
    });
  }

  @Mutation(() => Boolean)
  @RateLimit('recovery_vault')
  async confirmRecoveryVault(@Context('req') req: ObibaRequest, @Args('vaultId') vaultId: string): Promise<boolean> {
    const { uid } = identityOf(req);
    const desks = this.desks();
    const vault = await withUserTx(this.pool, uid, async (c) => (await c.query<{ statement: VaultStatement }>("select statement from ops.recovery_vaults where vault_id = $1 and status in ('PENDING', 'CURRENT')", [vaultId])).rows[0]);
    if (!vault) throw appError('NOT_FOUND', 'vaultId');
    const [attestations, policy] = await Promise.all([collectAttestations(desks, vault.statement), this.chain.passkeyPolicy(vault.statement.account).catch(() => null)]);
    if (!policy || policy.desks !== deskSetHash(vault.statement.desks) || !policy.passkeys.includes(vault.statement.passkey)) return false;
    if (!vaultReady(vault.statement, attestations, Date.now())) return false;
    const r = await this.pool.query<{ ok: boolean }>('select ops.confirm_recovery_vault($1, $2, $3) as ok', [vaultId, statementHash(vault.statement), JSON.stringify(attestations)]);
    if (r.rows[0]?.ok !== true) return false;
    await settleBackup(desks, vault.statement.account, attestations);
    await this.audit.record({ actor: uid, action: 'recovery.backup.ready', outcome: 'ALLOWED', requestId: req.requestId });
    return true;
  }

  @Mutation(() => OpenedVaultView)
  @RateLimit('recovery_vault_open')
  async openRecoveryVault(@Context('req') req: ObibaRequest, @Args('releaseJson') releaseJson: string, @Args('approvalJson') approvalJson: string): Promise<OpenedVaultView> {
    const { uid } = identityOf(req);
    const release = parsed<VaultRelease>(releaseJson, 'releaseJson');
    const approval = parsed<PasskeyApproval>(approvalJson, 'approvalJson');
    const vault = await withUserTx(this.pool, uid, async (c) => {
      const v = (await c.query<{ statement: VaultStatement }>('select statement from ops.recovery_vaults where vault_id = $1 and account_id = $2', [release.vaultId, release.account])).rows[0];
      if (!v) return null;
      return { ...v, items: (await c.query<{ kind: string; ref: string; box: SealedBox }>('select kind, ref, box from ops.recovery_vault_items where vault_id = $1 order by kind, ref', [release.vaultId])).rows };
    });
    if (!vault) throw appError('NOT_FOUND', 'vaultId');
    let answer;
    try {
      answer = await this.guardian.vaultOpen(release, approval);
    } catch {
      throw appError('SERVICE_PAUSED');
    }
    await this.audit.record({ actor: uid, action: 'recovery.backup.open', outcome: answer.ok ? 'ALLOWED' : 'DENIED', requestId: req.requestId });
    if (!answer.ok) throw appError('FORBIDDEN');
    return {
      statementJson: JSON.stringify(vault.statement),
      boxJson: JSON.stringify(answer.box),
      items: vault.items.map((i) => ({ kind: i.kind, ref: i.ref, boxJson: JSON.stringify(i.box) })),
    };
  }

  @Mutation(() => Boolean)
  @RateLimit('savings_step')
  async restoreSavingsKey(
    @Context('req') req: ObibaRequest,
    @Args('accountId', { type: () => ID }) accountId: string,
    @Args('wrappedKey') wrappedKey: string,
    @Args('wrapIv') wrapIv: string,
  ): Promise<boolean> {
    const { uid } = identityOf(req);
    if (!UUID.test(accountId) || !/^[A-Za-z0-9+/]{64}$/.test(wrappedKey) || !/^[A-Za-z0-9+/]{16}$/.test(wrapIv)) throw appError('BAD_INPUT', 'wrappedKey');
    return withUserTx(this.pool, uid, async (c) => (await c.query<{ ok: boolean }>('select starknet.restore_savings_key($1, $2, $3) as ok', [accountId, wrappedKey, wrapIv])).rows[0]?.ok === true);
  }
}
