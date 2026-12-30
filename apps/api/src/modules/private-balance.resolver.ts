import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import { Args, Context, Mutation, Query, Resolver } from '@nestjs/graphql';
import { GraphQLError } from 'graphql';
import { type BusinessService, type PayrollDesk, BusinessError, RelayRejected, parseInvocation, type PersonalAccounts, type PersonalService, type StellarWallets, type VerifiedCaller } from '@obiba/confidential';
import type { Pool } from 'pg';
import { withUserTx } from '@obiba/db';
import {
  InvocationInput,
  PendingPrivateClaim,
  PendingPrivateItem,
  PendingPrivatePayment,
  PendingPrivateTarget,
  PrivateAccount,
  PrivateKeyBackup,
  PrivatePayment,
  PrivateRecipient,
  PrivateSetup,
  PrivateWallet,
  StellarDeposit,
  StellarShieldDraft,
  StellarTrustlineDraft,
  StellarWalletStatus,
  TestMoney,
} from '../graphql/types';
import { AuditService } from '../infra/audit';
import { PG_POOL, PRIVATE_BALANCES } from '../infra/tokens';
import { AddsMoney, RateLimit } from '../security/decorators';
import { identityOf, type ObibaRequest } from '../security/request';

@Injectable()
export class PrivateBalances implements OnModuleDestroy {
  constructor(
    readonly service: PersonalService | null,
    private readonly business: BusinessService | null = null,
  ) {}

  get desk(): PayrollDesk | null {
    return this.service?.desk ?? this.business?.desk ?? null;
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all([this.service?.close(), this.business?.close()]);
  }
}

const invocationOf = (i: InvocationInput) => parseInvocation({ contract: i.contract, fn: i.fn, args: i.args, auth: i.auth });

@Resolver()
export class PrivateBalanceResolver {
  constructor(
    @Inject(PRIVATE_BALANCES) private readonly balances: PrivateBalances,
    private readonly audit: AuditService,
    @Inject(PG_POOL) private readonly pool: Pool,
  ) {}

  @Query(() => PrivateWallet, { nullable: true })
  async privateWallet(@Context('req') req: ObibaRequest, @Args('after', { type: () => String, nullable: true }) after: string | null): Promise<PrivateWallet | null> {
    return this.run(req, 'wallet', (p, caller) => p.wallet(caller, after ?? null));
  }

  @Query(() => [PrivateKeyBackup])
  async privateKeyBackups(@Context('req') req: ObibaRequest): Promise<PrivateKeyBackup[]> {
    return this.run(req, 'key_backups', (p, caller) => p.keyBackups(caller));
  }

  @Mutation(() => Boolean)
  @RateLimit('private_setup')
  async savePrivateKeyBackup(
    @Context('req') req: ObibaRequest,
    @Args('credentialId') credentialId: string,
    @Args('account') account: string,
    @Args('wrappedSecret') wrappedSecret: string,
    @Args('iv') iv: string,
  ): Promise<boolean> {
    return this.run(req, 'key_backup_save', (p, caller) => p.saveKeyBackup(caller, { credentialId, account, wrappedSecret, iv }));
  }

  @Query(() => PrivateRecipient)
  @RateLimit('lookup')
  async privateRecipient(@Context('req') req: ObibaRequest, @Args('handle') handle: string): Promise<PrivateRecipient> {
    return this.run(req, 'recipient', (p, caller) => p.recipient(caller, handle));
  }

  @Query(() => PrivatePayment, { nullable: true })
  async privatePayment(@Context('req') req: ObibaRequest, @Args('operationId') operationId: string): Promise<PrivatePayment | null> {
    return this.run(req, 'payment', (p, caller) => p.payment(caller, operationId));
  }

  @Mutation(() => PrivateSetup)
  @RateLimit('private_setup')
  async setupPrivateBalance(
    @Context('req') req: ObibaRequest,
    @Args('account') account: string,
    @Args('spendingKey') spendingKey: string,
    @Args('viewingKey') viewingKey: string,
  ): Promise<PrivateSetup> {
    return this.run(req, 'setup', (p, caller) => p.setup(caller, { account, spendingKey, viewingKey }));
  }

  @Mutation(() => PrivateAccount)
  @RateLimit('private_setup')
  @AddsMoney('STELLAR')
  async registerPrivateBalance(@Context('req') req: ObibaRequest, @Args('invocation') invocation: InvocationInput): Promise<PrivateAccount> {
    return this.run(req, 'register', (p, caller) => p.register(caller, invocationOf(invocation)));
  }

  @Mutation(() => PrivatePayment)
  @RateLimit('money', 'money_daily')
  async sendPrivatePayment(
    @Context('req') req: ObibaRequest,
    @Args('clientId') clientId: string,
    @Args('to') to: string,
    @Args('invocation') invocation: InvocationInput,
    @Args('requestId', { type: () => String, nullable: true }) requestId: string | null,
    @Args('requestProof', { type: () => String, nullable: true }) requestProof: string | null,
  ): Promise<PrivatePayment> {
    return this.run(req, 'send', (p, caller) => p.send(caller, clientId, to, invocationOf(invocation), requestId ?? null, requestProof ?? null));
  }

  @Mutation(() => PrivatePayment)
  @RateLimit('private_merge')
  async mergePrivateBalance(@Context('req') req: ObibaRequest, @Args('clientId') clientId: string, @Args('invocation') invocation: InvocationInput): Promise<PrivatePayment> {
    return this.run(req, 'merge', (p, caller) => p.merge(caller, clientId, invocationOf(invocation)));
  }

  @Mutation(() => PendingPrivatePayment)
  @RateLimit('money', 'money_daily')
  async createPendingPrivatePayment(
    @Context('req') req: ObibaRequest,
    @Args('clientId') clientId: string,
    @Args('to') to: string,
    @Args('units') units: string,
  ): Promise<PendingPrivatePayment> {
    return this.run(req, 'pending_create', (p, caller) => p.createPending(caller, clientId, to, units));
  }

  @Mutation(() => PendingPrivateClaim)
  @RateLimit('private_claim')
  async claimPendingPrivatePayment(
    @Context('req') req: ObibaRequest,
    @Args('token', { type: () => String, nullable: true }) token: string | null,
    @Args('paymentId', { type: () => String, nullable: true }) paymentId: string | null,
  ): Promise<PendingPrivateClaim> {
    if (this.balances.service) return this.run(req, 'pending_claim', (p, caller) => p.claimPending(caller, { token: token ?? null, paymentId: paymentId ?? null }));
    if (!token === !paymentId) throw new GraphQLError('This link is no longer valid', { extensions: { code: 'INVALID_CLAIM' } });
    const { uid } = identityOf(req);
    const out = await withUserTx(this.pool, uid, async (c) =>
      (await c.query<{ status: string; payment_id: string | null; state: string | null }>('select * from ops.claim_confidential_pending($1, $2)', [token ?? null, paymentId ?? null])).rows[0]);
    if (out?.status === 'EXPIRED') throw new GraphQLError('This payment has expired', { extensions: { code: 'PENDING_EXPIRED' } });
    if (out?.status === 'CLOSED') throw new GraphQLError('This payment is closed', { extensions: { code: 'PENDING_CLOSED' } });
    if (!out?.payment_id || !out.state) throw new GraphQLError('This link is no longer valid', { extensions: { code: 'INVALID_CLAIM' } });
    return { status: out.status, paymentId: out.payment_id, state: out.state };
  }

  @Query(() => [PendingPrivateItem])
  async pendingPrivatePayments(@Context('req') req: ObibaRequest): Promise<PendingPrivateItem[]> {
    if (this.balances.service) return this.run(req, 'pending_list', (p, caller) => p.pendingPayments(caller));
    const { uid } = identityOf(req);
    return withUserTx(this.pool, uid, async (c) => (await c.query<{ items: PendingPrivateItem[] }>('select ops.my_confidential_pending() as items')).rows[0]!.items);
  }

  @Query(() => PendingPrivateTarget)
  async pendingPrivateTarget(@Context('req') req: ObibaRequest, @Args('paymentId') paymentId: string): Promise<PendingPrivateTarget> {
    return this.run(req, 'pending_target', (p, caller) => p.pendingTarget(caller, paymentId));
  }

  @Mutation(() => PrivatePayment)
  @RateLimit('money', 'money_daily')
  async settlePendingPrivatePayment(
    @Context('req') req: ObibaRequest,
    @Args('paymentId') paymentId: string,
    @Args('invocation') invocation: InvocationInput,
    @Args('amountProof') amountProof: string,
  ): Promise<PrivatePayment> {
    return this.run(req, 'pending_settle', (p, caller) => p.settlePending(caller, paymentId, invocationOf(invocation), amountProof));
  }

  @Mutation(() => String)
  @RateLimit('private_claim')
  async cancelPendingPrivatePayment(@Context('req') req: ObibaRequest, @Args('paymentId') paymentId: string): Promise<string> {
    const { uid } = identityOf(req);
    const state = await withUserTx(this.pool, uid, async (c) => (await c.query<{ state: string }>('select ops.cancel_confidential_pending($1) as state', [paymentId])).rows[0]!.state);
    if (state === 'SETTLING') throw new GraphQLError('This payment is already being sent', { extensions: { code: 'PENDING_SETTLING' } });
    if (state !== 'NOT_FOUND') return state;
    if (!this.balances.service) throw new GraphQLError('Payment not found', { extensions: { code: 'NOT_FOUND' } });
    return this.run(req, 'pending_cancel', (p, caller) => p.cancelPending(caller, paymentId));
  }

  @Mutation(() => TestMoney)
  @RateLimit('test_money')
  @AddsMoney()
  async requestTestMoney(@Context('req') req: ObibaRequest): Promise<TestMoney> {
    const { uid } = identityOf(req);
    const mode = await withUserTx(this.pool, uid, async (c) => (await c.query<{ privacy_mode: string }>('select privacy_mode from identity.users where uid = $1', [uid])).rows[0]?.privacy_mode);
    if (mode !== 'confidential') throw new GraphQLError('Test money is for confidential accounts', { extensions: { code: 'FORBIDDEN' } });
    return this.run(req, 'test_money', (p, caller) => p.requestTestMoney(caller));
  }

  @Query(() => StellarWalletStatus, { nullable: true })
  async stellarWallet(@Context('req') req: ObibaRequest): Promise<StellarWalletStatus | null> {
    return this.runWallets(req, 'wallet_status', (w, caller) => w.status(caller));
  }

  @Mutation(() => StellarTrustlineDraft, { nullable: true })
  @RateLimit('wallet_setup')
  async prepareStellarTrustline(@Context('req') req: ObibaRequest): Promise<StellarTrustlineDraft | null> {
    return this.runWallets(req, 'wallet_prepare', (w, caller) => w.prepareTrustline(caller));
  }

  @Mutation(() => StellarWalletStatus)
  @RateLimit('wallet_setup')
  async submitStellarTrustline(@Context('req') req: ObibaRequest, @Args('envelope') envelope: string): Promise<StellarWalletStatus> {
    return this.runWallets(req, 'wallet_submit', (w, caller) => w.submitTrustline(caller, envelope));
  }

  @Query(() => [StellarDeposit])
  async stellarDeposits(@Context('req') req: ObibaRequest): Promise<StellarDeposit[]> {
    return this.runWallets(req, 'wallet_deposits', async (w, caller) => {
      const list = await w.deposits(caller);
      const open = list.filter((d) => d.routeDepositId && (d.routeState === 'quoted' || d.routeState === 'submitted'));
      if (open.length === 0) return list;
      const statuses = await withUserTx(this.pool, caller.uid, async (c) =>
        (await c.query<{ id: string; status: string }>('select id::text, status from ops.deposits where id::text = any($1)', [open.map((d) => d.routeDepositId)])).rows,
      );
      const byId = new Map(statuses.map((r) => [r.id, r.status]));
      let changed = false;
      for (const d of open) {
        const status = byId.get(d.routeDepositId!);
        const outcome = status === 'CREDITED' ? 'routed'
          : status === 'REFUNDED' || status === 'EXPIRED' || status === 'FAILED' || status === 'INCOMPLETE' || status === 'REFUND_PENDING'
            ? (d.routeState === 'submitted' ? 'refunded' : 'failed')
            : null;
        if (!outcome) continue;
        await w.routeOutcome(caller, d.id, outcome);
        changed = true;
      }
      return changed ? w.deposits(caller) : list;
    });
  }

  @Mutation(() => StellarShieldDraft, { nullable: true })
  @RateLimit('wallet_setup')
  async prepareStellarShield(@Context('req') req: ObibaRequest, @Args('id') id: string): Promise<StellarShieldDraft | null> {
    return this.runWallets(req, 'wallet_shield_prepare', (w, caller) => w.prepareShield(caller, id));
  }

  @Mutation(() => StellarDeposit)
  @RateLimit('wallet_setup')
  async submitStellarShield(@Context('req') req: ObibaRequest, @Args('id') id: string, @Args('invocation') invocation: InvocationInput): Promise<StellarDeposit> {
    return this.runWallets(req, 'wallet_shield', (w, caller) => w.submitShield(caller, id, invocationOf(invocation)));
  }

  private runWallets<T>(req: ObibaRequest, action: string, fn: (w: StellarWallets, caller: VerifiedCaller) => Promise<T>): Promise<T> {
    return this.run(req, action, async (_p, caller) => {
      const service = this.balances.service!;
      let wallets: StellarWallets;
      try {
        wallets = await service.wallets();
      } catch {
        throw new BusinessError('UNAVAILABLE', 'Your wallet is not available right now');
      }
      return fn(wallets, caller);
    });
  }

  private async run<T>(req: ObibaRequest, action: string, fn: (p: PersonalAccounts, caller: VerifiedCaller) => Promise<T>): Promise<T> {
    const identity = identityOf(req);
    const service = this.balances.service;
    if (!service) throw new GraphQLError('Private balances are not available right now', { extensions: { code: 'UNAVAILABLE' } });
    const caller: VerifiedCaller = { uid: identity.uid, email: identity.email, emailVerified: identity.emailVerified, authTime: identity.authTime };
    try {
      return await fn(service.personal, caller);
    } catch (error) {
      if (error instanceof BusinessError) {
        if (error.code === 'SUSPICIOUS') {
          await this.audit.record({ actor: identity.uid, action: `private.${action}`, outcome: 'DENIED', requestId: req.requestId, details: { reason: error.message } });
        }
        throw new GraphQLError(error.message, { extensions: { code: error.code } });
      }
      if (error instanceof RelayRejected) {
        await this.audit.record({ actor: identity.uid, action: `private.${action}`, outcome: 'DENIED', requestId: req.requestId, details: { reason: 'relay rejected' } });
        throw new GraphQLError('This request cannot be sent', { extensions: { code: 'RELAY_REJECTED' } });
      }
      throw error;
    }
  }
}
