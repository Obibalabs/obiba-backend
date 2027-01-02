import { randomBytes } from 'node:crypto';
import { Inject, Optional } from '@nestjs/common';
import { Args, Context, ID, Int, Mutation, Query, Resolver } from '@nestjs/graphql';
import { GraphQLError } from 'graphql';
import type Redis from 'ioredis';
import type { Pool } from 'pg';
import { withUserTx } from '@obiba/db';
import { businessId as treasuryBusinessId, publishUserEvents } from '@obiba/domain';
import {
  BusinessError,
  RelayRejected,
  maxFeeUnits6For,
  moveFeeCeilingUnits6,
  validateExternalPayout,
  type PayrollDesk,
  type VerifiedCaller,
} from '@obiba/confidential';
import {
  OneClickClient,
  OneClickError,
  TidepoolCatalog,
  quoteExactPayrollRoute,
} from '@obiba/intents';
import {
  BusinessContact, BusinessContactInput, BusinessPayoutQuote, PaymentApproval, BusinessTreasury, BusinessTreasuryAccount, MyPayroll, PayrollDraft, PayrollDraftLine, PayrollDraftRevision, PersonalContact, PersonalContactInput, RecipientInput, RecipientPreview, AcceptResult, AuditEntry, Decision, Employee, InvitationIssued, PayrollLineInput, PayrollRun, PayrollSchedule, PayrollScheduleInput, PayrollTerms,
  PreparedPayroll, PrivacyMode, ScheduleState, TreasuryTransfer, TreasuryTransferKind, WithdrawReason,
} from '../graphql/types';
import { APP_CONFIG, type AppConfig } from '../config';
import { GuardianClient } from '../infra/guardian-client';
import { appError } from '../errors';
import { AuditService } from '../infra/audit';
import { PG_POOL, PRIVATE_BALANCES, REDIS } from '../infra/tokens';
import { Approvals, accountKey } from '../security/approvals';
import { AddsMoney, RateLimit, RequireFreshSession } from '../security/decorators';
import { identityOf, type ObibaRequest } from '../security/request';
import { ONECLICK } from './deposits.resolver';
import { AccountStatement, STATEMENT_ROWS, statementRange } from './statements.resolver';
import type { PrivateBalances } from './private-balance.resolver';

const BUSINESS_ID_RE = /^[0-9a-f]{24}$/;

@Resolver()
export class PayrollResolver {
  private readonly catalog: TidepoolCatalog | null;

  constructor(
    @Inject(PRIVATE_BALANCES) private readonly balances: PrivateBalances,
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly audit: AuditService,
    private readonly approvals: Approvals,
    @Optional() @Inject(APP_CONFIG) private readonly config?: AppConfig,
    @Optional() @Inject(ONECLICK) private readonly oneclick?: OneClickClient,
    @Optional() private readonly guardian?: GuardianClient,
  ) {
    this.catalog = oneclick && config
      ? new TidepoolCatalog(oneclick, {
          destinationAssetId: '',
          isTestnet: config.NEAR_NETWORK !== 'mainnet',
          fallbackOrigins: [],
          fallbackDestinations: [],
        })
      : null;
  }

  private async requireBusinessAction(req: ObibaRequest, businessId: string, actions: string[]): Promise<void> {
    const { uid } = identityOf(req);
    if (!BUSINESS_ID_RE.test(businessId)) throw appError('BAD_INPUT', 'businessId');
    const ok = await withUserTx(this.pool, uid, async (c) => {
      for (const action of actions) {
        const res = await c.query<{ ok: boolean }>('select ops.business_can($1, $2, $3) as ok', [businessId, uid, action]);
        if (res.rows[0]?.ok === true) return true;
      }
      return false;
    }).catch(() => false);
    if (!ok) throw appError('FORBIDDEN', 'businessId');
  }

  private async notifyBusinessMembers(req: ObibaRequest, businessId: string, id: string, status: string): Promise<void> {
    const { uid } = identityOf(req);
    if (!BUSINESS_ID_RE.test(businessId)) return;
    const rows = await withUserTx(this.pool, uid, (c) =>
      c.query<{ uid: string }>('select uid from ops.business_member_uids($1)', [businessId]),
    ).catch(() => ({ rows: [{ uid }] }));
    const targets = [...new Set([uid, ...rows.rows.map((r) => r.uid)])];
    await publishUserEvents(
      this.redis,
      targets.map((u) => ({ uid: u, kind: 'balance' as const, id, status })),
    ).catch(() => undefined);
  }

  @Query(() => [PayrollDraft])
  async payrollDrafts(@Context('req') req: ObibaRequest, @Args('businessId', { type: () => ID }) businessId: string) {
    return this.run(req, 'drafts', (d, c) => d.drafts(c, businessId));
  }

  @Query(() => BusinessTreasury)
  async businessTreasury(@Context('req') req: ObibaRequest, @Args('businessId', { type: () => ID }) businessId: string): Promise<BusinessTreasury> {
    return this.run(req, 'treasury_summary', (d, c) => d.businessTreasury(c, businessId));
  }

  @Query(() => AccountStatement)
  @RateLimit('account_statement')
  async businessStatement(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('from') from: string,
    @Args('to') to: string,
  ): Promise<AccountStatement> {
    if (!BUSINESS_ID_RE.test(businessId)) throw appError('BAD_INPUT', 'businessId');
    const range = statementRange(from, to);
    const found = await this.run(req, 'statement', (d, c) => d.businessStatement(c, businessId, range.from, range.to, STATEMENT_ROWS));
    return { ...found, confidential: false, needsDevice: false };
  }

  @Query(() => BusinessPayoutQuote)
  @RateLimit('quote')
  async quoteBusinessPayout(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('network') network: string,
    @Args('destinationAddress') destinationAddress: string,
    @Args('units') rawUnits: string,
    @Args('asset', { type: () => String, defaultValue: 'USDC' }) asset: string,
  ): Promise<BusinessPayoutQuote> {
    await this.requireBusinessAction(req, businessId, ['treasury.manage', 'business.view']);
    if (asset.trim().toUpperCase() !== 'USDC') throw appError('BAD_INPUT', 'asset');
    if (!/^[1-9]\d{0,38}$/.test(rawUnits.trim())) throw appError('BAD_INPUT', 'units');
    const units = BigInt(rawUnits.trim());
    const checked = validateExternalPayout(network, destinationAddress);
    if (!checked.ok) {
      throw new GraphQLError(checked.error, { extensions: { code: 'INVALID_INPUT' } });
    }
    const { spec, address } = checked;
    const base = {
      network: spec.network,
      networkName: spec.networkName,
      asset: 'USDC',
      destinationAddress: address,
      amountUnits: units.toString(),
    };
    if (units * 10n < spec.minUnits7) {
      return {
        ...base,
        available: false,
        unavailableReason: `Minimum payout for ${spec.networkName} is $${Number(spec.minUnits7) / 10_000_000}`,
        routeType: spec.route === 'intents_withdrawal' ? 'routed' : 'direct',
        provider: spec.route === 'starknet_withdrawal' ? 'starknet_direct' : spec.route === 'stellar_withdrawal' ? 'stellar_direct' : (this.config?.DEPOSIT_NETWORKS === 'tidepool' ? 'tidepool' : 'oneclick'),
        feeUnits: '0',
        maxFeeUnits: '0',
        totalDebitUnits: units.toString(),
        expectedOutUnits: units.toString(),
        estimatedSeconds: null,
      };
    }
    const { uid } = identityOf(req);
    if (spec.route === 'starknet_withdrawal' || spec.route === 'stellar_withdrawal') {
      const toStellar = spec.route === 'stellar_withdrawal';
      const move = await withUserTx(this.pool, uid, async (c) =>
        (await c.query<{ moved: string | null; fee: string | null }>(toStellar
          ? 'select units::text as moved, fee_units::text as fee from ops.payout_return_move($1::numeric, $2)'
          : "select ops.payout_move_units($1::numeric, $2)::text as moved, '0' as fee", [units.toString(), spec.network])).rows[0],
      ).catch(() => null);
      const moved = move?.moved ? BigInt(move.moved) : 0n;
      const fee = move?.fee ? BigInt(move.fee) : 0n;
      const ceiling = moveFeeCeilingUnits6(units, spec.network);
      const ok = move?.moved != null && fee <= ceiling;
      return {
        ...base,
        available: ok,
        unavailableReason: ok ? null : `${spec.networkName} payouts are not available for this amount right now.`,
        routeType: moved > 0n ? 'routed' : 'direct',
        provider: moved > 0n ? 'circle' : toStellar ? 'stellar_direct' : 'starknet_direct',
        feeUnits: fee.toString(),
        maxFeeUnits: ceiling.toString(),
        totalDebitUnits: (units + fee).toString(),
        expectedOutUnits: units.toString(),
        estimatedSeconds: (toStellar ? 10 : 20) + (moved > 0n ? (toStellar ? 35 : 90) : 0),
      };
    }
    const maxFeeUnits = maxFeeUnits6For(units, spec.network);
    const totalMax = units + maxFeeUnits;
    const provider = this.config?.DEPOSIT_NETWORKS === 'tidepool' ? 'tidepool' : 'oneclick';
    const room = await withUserTx(this.pool, uid, async (c) => {
      const r = (await c.query<{ enabled: boolean; daily_left: string; liquidity_left: string }>("select enabled, daily_left, liquidity_left from ops.stellar_withdrawal_room('intents')")).rows[0];
      const f = (await c.query<{ account: string; route_asset: string | null }>('select account, route_asset from ops.stellar_funder_status where id = 1')).rows[0];
      return { r, f };
    }).catch(() => null);
    const roomy = room?.r?.enabled && BigInt(room.r.daily_left) >= totalMax && BigInt(room.r.liquidity_left) >= totalMax;
    if (!roomy) {
      const forward = await withUserTx(this.pool, uid, async (c) =>
        (await c.query<{ fee: string | null }>('select ops.payout_forward_fee($1::numeric, $2)::text as fee', [units.toString(), spec.network])).rows[0]?.fee ?? null,
      ).catch(() => null);
      if (forward && BigInt(forward) <= maxFeeUnits) {
        return {
          ...base,
          available: true,
          unavailableReason: null,
          routeType: 'routed',
          provider: 'circle',
          feeUnits: forward,
          maxFeeUnits: maxFeeUnits.toString(),
          totalDebitUnits: (units + BigInt(forward)).toString(),
          expectedOutUnits: units.toString(),
          estimatedSeconds: 45,
        };
      }
    }
    if (!room?.r?.enabled || BigInt(room.r.daily_left) < totalMax || BigInt(room.r.liquidity_left) < totalMax || !room.f?.account || !this.oneclick || !this.catalog) {
      return {
        ...base,
        available: false,
        unavailableReason: 'Cross-chain routing is temporarily unavailable for this amount.',
        routeType: 'routed',
        provider,
        feeUnits: maxFeeUnits.toString(),
        maxFeeUnits: maxFeeUnits.toString(),
        totalDebitUnits: totalMax.toString(),
        expectedOutUnits: units.toString(),
        estimatedSeconds: null,
      };
    }
    const originAsset = this.config?.STELLAR_ROUTING_USDC_ASSET ?? room.f.route_asset;
    const dests = await this.catalog.destinations().catch(() => []);
    const dest = dests.find((d) => d.network.toLowerCase() === spec.network && (d.symbol ?? d.key.split('_')[0] ?? '').toUpperCase() === 'USDC');
    if (!originAsset || !dest) {
      return {
        ...base,
        available: false,
        unavailableReason: `${spec.networkName} routing is not available right now.`,
        routeType: 'routed',
        provider,
        feeUnits: maxFeeUnits.toString(),
        maxFeeUnits: maxFeeUnits.toString(),
        totalDebitUnits: totalMax.toString(),
        expectedOutUnits: units.toString(),
        estimatedSeconds: null,
      };
    }
    try {
      const quoted = await quoteExactPayrollRoute({
        oneclick: this.oneclick,
        originAsset,
        destination: dest,
        funderStellarAccount: room.f.account,
        recipientAddress: address,
        salaryUnits6: units,
        maxFeeUnits6: maxFeeUnits,
        quotePublicKey: this.config?.ONECLICK_QUOTE_PUBLIC_KEY,
        dry: true,
      });
      return {
        ...base,
        available: true,
        unavailableReason: null,
        routeType: 'routed',
        provider,
        feeUnits: quoted.feeUnits6.toString(),
        maxFeeUnits: maxFeeUnits.toString(),
        totalDebitUnits: (units + quoted.feeUnits6).toString(),
        expectedOutUnits: quoted.expectedOutUnits,
        estimatedSeconds: 120,
      };
    } catch (err) {
      const reason = err instanceof OneClickError ? err.message : 'Unable to quote this route right now.';
      return {
        ...base,
        available: false,
        unavailableReason: reason,
        routeType: 'routed',
        provider,
        feeUnits: maxFeeUnits.toString(),
        maxFeeUnits: maxFeeUnits.toString(),
        totalDebitUnits: totalMax.toString(),
        expectedOutUnits: units.toString(),
        estimatedSeconds: null,
      };
    }
  }

  @Query(() => [PersonalContact])
  async personalContacts(@Context('req') req: ObibaRequest): Promise<PersonalContact[]> {
    return this.run(req, 'personal_contacts', (d, c) => d.personalContacts(c));
  }

  @Mutation(() => PersonalContact)
  @RateLimit('money')
  async savePersonalContact(
    @Context('req') req: ObibaRequest,
    @Args('input', { type: () => PersonalContactInput }) input: PersonalContactInput,
  ): Promise<PersonalContact> {
    return this.run(req, 'personal_contact_save', (d, c) =>
      d.savePersonalContact(c, { ...input, kind: input.kind as 'obiba_account' | 'external_wallet' }),
    );
  }

  @Mutation(() => Boolean)
  @RateLimit('money')
  async deletePersonalContact(
    @Context('req') req: ObibaRequest,
    @Args('contactId', { type: () => ID }) contactId: string,
  ): Promise<boolean> {
    return this.run(req, 'personal_contact_delete', (d, c) => d.deletePersonalContact(c, contactId));
  }

  @Query(() => [BusinessContact])
  async businessContacts(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
  ): Promise<BusinessContact[]> {
    return this.run(req, 'business_contacts', (d, c) => d.businessContacts(c, businessId));
  }

  @Mutation(() => BusinessContact)
  @RateLimit('money')
  async saveBusinessContact(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('input', { type: () => BusinessContactInput }) input: BusinessContactInput,
  ): Promise<BusinessContact> {
    return this.run(req, 'business_contact_save', (d, c) =>
      d.saveBusinessContact(c, businessId, { ...input, kind: input.kind as 'obiba_account' | 'external_wallet' }),
    );
  }

  @Mutation(() => Boolean)
  @RateLimit('money')
  async deleteBusinessContact(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('contactId', { type: () => ID }) contactId: string,
  ): Promise<boolean> {
    return this.run(req, 'business_contact_delete', (d, c) => d.deleteBusinessContact(c, businessId, contactId));
  }

  @Mutation(() => BusinessContact)
  @RateLimit('money')
  async addPersonalContactToBusiness(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('personalContactId', { type: () => ID }) personalContactId: string,
    @Args('category', { type: () => String, nullable: true }) category: string | null,
    @Args('department', { type: () => String, nullable: true }) department: string | null,
    @Args('payrollId', { type: () => String, nullable: true }) payrollId: string | null,
  ): Promise<BusinessContact> {
    return this.run(req, 'business_contact_import_personal', (d, c) =>
      d.addPersonalContactToBusiness(c, businessId, personalContactId, { category, department, payrollId }),
    );
  }

  @Mutation(() => TreasuryTransfer)
  @RateLimit('money')
  @AddsMoney()
  async fundBusinessTreasury(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('units') units: string,
    @Args('clientId') clientId: string,
    @Args('note', { type: () => String, nullable: true }) note: string | null,
    @Args('sourceAccountId', { type: () => ID, nullable: true }) sourceAccountId: string | null,
    @Args('approvalJson', { type: () => String, nullable: true }) approvalJson: string | null,
  ): Promise<TreasuryTransfer> {
    await this.approvals.requirePayment(req, fundBinding(businessId, units, clientId, sourceAccountId), approvalJson ?? null, 'treasury.fund_approve');
    const out = await this.run(req, 'treasury_fund', (d, c) => d.fundBusinessTreasury(c, businessId, units, clientId, note, sourceAccountId));
    await this.notifyBusinessMembers(req, businessId, out.id, out.state);
    return out;
  }

  @Mutation(() => PaymentApproval)
  @RateLimit('passkey_approval', 'passkey_options_ip')
  async beginTreasuryFundApproval(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('units') units: string,
    @Args('clientId') clientId: string,
    @Args('sourceAccountId', { type: () => ID, nullable: true }) sourceAccountId: string | null,
  ): Promise<PaymentApproval> {
    await this.requireBusinessAction(req, businessId, ['treasury.manage']);
    return { optionsJson: await this.approvals.paymentOptions(req, fundBinding(businessId, units, clientId, sourceAccountId)) };
  }

  @Mutation(() => PaymentApproval)
  @RateLimit('passkey_approval', 'passkey_options_ip')
  async beginTreasuryTransferApproval(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('kind', { type: () => TreasuryTransferKind }) kind: TreasuryTransferKind,
    @Args('units') units: string,
    @Args('clientId') clientId: string,
    @Args('recipientTag', { type: () => String, nullable: true }) recipientTag: string | null,
    @Args('network', { type: () => String, nullable: true }) network?: string | null,
    @Args('destinationAddress', { type: () => String, nullable: true }) destinationAddress?: string | null,
  ): Promise<PaymentApproval> {
    await this.requireBusinessAction(req, businessId, ['treasury.manage']);
    return { optionsJson: await this.approvals.paymentOptions(req, transferBinding(businessId, kind, units, clientId, recipientTag, network, destinationAddress)) };
  }

  @Mutation(() => PaymentApproval)
  @RateLimit('passkey_approval', 'passkey_options_ip')
  async beginTreasuryDecisionApproval(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('transferId', { type: () => ID }) transferId: string,
    @Args('instructionHash') instructionHash: string,
  ): Promise<PaymentApproval> {
    await this.requireBusinessAction(req, businessId, ['treasury.manage', 'payroll.approve']);
    return { optionsJson: await this.approvals.paymentOptions(req, binding('treasury_decide', businessId, transferId, instructionHash)) };
  }

  @Mutation(() => PaymentApproval)
  @RateLimit('passkey_approval', 'passkey_options_ip')
  async beginPayrollApproval(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('runId', { type: () => ID }) runId: string,
    @Args('instructionHash') instructionHash: string,
  ): Promise<PaymentApproval> {
    await this.requireBusinessAction(req, businessId, ['payroll.approve']);
    const bound = binding('payroll_decide', businessId, runId, instructionHash);
    if (this.config?.TREASURY_CONTRACT) {
      await this.run(req, 'approve_begin', (d, c) => d.draftNearOrder(c, businessId, runId, instructionHash));
      const order = await this.nearOrder(req, runId, instructionHash);
      if (order) return { optionsJson: await this.approvals.signingOptions(identityOf(req).uid, bound, order.digest, order.founder_key) };
    }
    return { optionsJson: await this.approvals.paymentOptions(req, bound) };
  }

  @Mutation(() => PaymentApproval)
  @RateLimit('passkey_approval', 'passkey_options_ip')
  async beginPayrollScheduleApproval(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('scheduleHash') scheduleHash: string,
  ): Promise<PaymentApproval> {
    await this.requireBusinessAction(req, businessId, ['payroll.approve']);
    return { optionsJson: await this.approvals.paymentOptions(req, binding('schedule_approve', businessId, scheduleHash)) };
  }

  @Mutation(() => TreasuryTransfer)
  @RateLimit('money')
  async createTreasuryTransfer(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('kind', { type: () => TreasuryTransferKind }) kind: TreasuryTransferKind,
    @Args('units') units: string,
    @Args('clientId') clientId: string,
    @Args('recipientTag', { type: () => String, nullable: true }) recipientTag: string | null,
    @Args('note', { type: () => String, nullable: true }) note: string | null,
    @Args('approvalJson', { type: () => String, nullable: true }) approvalJson: string | null,
    @Args('network', { type: () => String, nullable: true }) network?: string | null,
    @Args('destinationAddress', { type: () => String, nullable: true }) destinationAddress?: string | null,
  ): Promise<TreasuryTransfer> {
    await this.approvals.requirePayment(req, transferBinding(businessId, kind, units, clientId, recipientTag, network, destinationAddress), approvalJson ?? null, 'treasury.transfer_approve');
    const internalKind =
      kind === TreasuryTransferKind.BUSINESS_TO_PERSONAL
        ? 'business_to_personal'
        : kind === TreasuryTransferKind.BUSINESS_TO_EXTERNAL
          ? 'business_to_external'
          : 'business_to_recipient';
    const out = await this.run(req, 'treasury_transfer', (d, c) =>
      d.createTreasuryTransfer(c, businessId, internalKind, units, clientId, recipientTag, note, network, destinationAddress),
    );
    await this.notifyBusinessMembers(req, businessId, out.id, out.state);
    return out;
  }

  @Mutation(() => TreasuryTransfer)
  @RateLimit('money')
  async decideTreasuryTransfer(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('transferId', { type: () => ID }) transferId: string,
    @Args('decision', { type: () => Decision }) decision: Decision,
    @Args('instructionHash') instructionHash: string,
    @Args('approvalJson', { type: () => String, nullable: true }) approvalJson: string | null,
  ): Promise<TreasuryTransfer> {
    if (decision === Decision.APPROVED) {
      await this.approvals.requirePayment(req, binding('treasury_decide', businessId, transferId, instructionHash), approvalJson ?? null, 'treasury.decide_approve');
    }
    const out = await this.run(req, 'treasury_decide', (d, c) => d.decideTreasuryTransfer(c, businessId, transferId, decision, instructionHash));
    await this.notifyBusinessMembers(req, businessId, out.id, out.state);
    return out;
  }

  @Mutation(() => ID)
  @RateLimit('money')
  async savePayrollDraft(@Context('req') req: ObibaRequest, @Args('businessId', { type: () => ID }) businessId: string,
    @Args('payDate') payDate: string, @Args('lines', { type: () => [PayrollDraftLine] }) lines: PayrollDraftLine[],
    @Args('draft', { type: () => PayrollDraftRevision, nullable: true }) draft: PayrollDraftRevision | null) {
    return this.run(req, 'draft_save', (d, c) => d.saveDraft(c, businessId, payDate, lines, draft?.id, draft?.version));
  }

  @Mutation(() => Boolean)
  @RateLimit('money')
  async discardPayrollDraft(@Context('req') req: ObibaRequest, @Args('businessId', { type: () => ID }) businessId: string,
    @Args('draft') draft: PayrollDraftRevision) {
    return this.run(req, 'draft_discard', (d, c) => d.discardDraft(c, businessId, draft.id, draft.version));
  }

  @Mutation(() => Boolean)
  @RateLimit('money')
  async editEmployeeDetails(@Context('req') req: ObibaRequest, @Args('businessId', { type: () => ID }) businessId: string,
    @Args('employeeId', { type: () => ID }) employeeId: string, @Args('department') department: string, @Args('payrollId') payrollId: string) {
    return this.run(req, 'employee_details', (d, c) => d.editEmployee(c, businessId, employeeId, department, payrollId));
  }

  @Mutation(() => [RecipientPreview])
  @RateLimit('lookup')
  async previewRecipients(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('rows', { type: () => [RecipientInput] }) rows: RecipientInput[],
  ): Promise<RecipientPreview[]> {
    return this.run(req, 'recipients_preview', (d, c) => d.recipientPreview(c, businessId, rows) as Promise<RecipientPreview[]>);
  }

  @Mutation(() => [ID])
  @RateLimit('money')
  async saveRecipients(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('rows', { type: () => [RecipientInput] }) rows: RecipientInput[],
    @Args('externalApproved', { defaultValue: false }) externalApproved: boolean,
  ): Promise<string[]> {
    return this.run(req, 'recipients_save', (d, c) => d.saveRecipients(c, businessId, rows, externalApproved));
  }

  @Query(() => [Employee])
  async team(@Context('req') req: ObibaRequest, @Args('businessId', { type: () => ID }) businessId: string): Promise<Employee[]> {
    return this.run(req, 'team', (d, c) => d.members(c, businessId));
  }

  @Query(() => PayrollTerms)
  async payrollTerms(@Context('req') req: ObibaRequest, @Args('businessId', { type: () => ID }) businessId: string): Promise<PayrollTerms> {
    return this.run(req, 'terms', async (d, c) => {
      const current = await d.terms(c, businessId);
      if (current.treasuryReady) return current;
      await d.ensureTreasury(c, businessId);
      return d.terms(c, businessId);
    });
  }

  @Query(() => [PayrollRun])
  async payrollRuns(@Context('req') req: ObibaRequest, @Args('businessId', { type: () => ID }) businessId: string): Promise<PayrollRun[]> {
    return this.run(req, 'runs', (d, c) => d.runs(c, businessId) as Promise<PayrollRun[]>);
  }

  @Query(() => PayrollRun, { nullable: true })
  async payrollRun(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('runId', { type: () => ID }) runId: string,
  ): Promise<PayrollRun | null> {
    return this.run(req, 'run', (d, c) => d.run(c, businessId, runId) as Promise<PayrollRun | null>);
  }

  @Query(() => MyPayroll)
  async myPayroll(@Context('req') req: ObibaRequest): Promise<MyPayroll> {
    if (!this.balances.desk) {
      return {
        involved: false,
        today: new Date().toISOString().slice(0, 10),
        asset: 'USDC',
        decimals: 7,
        totalReceivedUnits: '0',
        needsSetup: false,
        employers: [],
        payments: [],
      };
    }
    return this.run(req, 'my_payroll', (d, c) => d.myPayroll(c) as Promise<MyPayroll>);
  }

  @Query(() => PayrollSchedule, { nullable: true })
  async payrollSchedule(@Context('req') req: ObibaRequest, @Args('businessId', { type: () => ID }) businessId: string): Promise<PayrollSchedule | null> {
    return this.run(req, 'schedule', (d, c) => d.schedule(c, businessId) as Promise<PayrollSchedule | null>);
  }

  @Query(() => [AuditEntry])
  async auditLog(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('before', { type: () => ID, nullable: true }) before: string | null,
  ): Promise<AuditEntry[]> {
    return this.run(req, 'audit', (d, c) => d.auditLog(c, businessId, before ?? null));
  }

  @Mutation(() => Boolean)
  @RateLimit('quote')
  async provisionBusiness(@Context('req') req: ObibaRequest, @Args('businessId', { type: () => ID }) businessId: string): Promise<boolean> {
    const { uid } = identityOf(req);
    let preferred: 'confidential' | 'public' = 'confidential';
    if (/^[0-9a-f]{24}$/.test(businessId)) {
      const mode = await withUserTx(this.pool, uid, async (c) => {
        try {
          const r = await c.query<{ privacy_mode: string }>(
            'select privacy_mode from ops.business_privacy_context($1, false, false)',
            [businessId],
          );
          return r.rows[0]?.privacy_mode ?? null;
        } catch {
          return null;
        }
      });
      if (mode === 'PUBLIC') preferred = 'public';
    }
    return this.run(req, 'provision', (d, c) => d.provision(c, businessId, preferred, { autoTreasury: true }));
  }

  @Mutation(() => InvitationIssued)
  @RateLimit('quote')
  async inviteEmployee(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('name') name: string,
    @Args('email') email: string,
  ): Promise<InvitationIssued> {
    return this.run(req, 'invite', (d, c) => d.invite(c, { businessId, name, email }));
  }

  @Mutation(() => InvitationIssued)
  @RateLimit('quote')
  async resendInvitation(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('employeeId', { type: () => ID }) employeeId: string,
  ): Promise<InvitationIssued> {
    return this.run(req, 'resend', (d, c) => d.resend(c, businessId, employeeId));
  }

  @Mutation(() => Boolean)
  @RateLimit('quote')
  async withdrawInvitation(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('employeeId', { type: () => ID }) employeeId: string,
    @Args('reason', { type: () => WithdrawReason }) reason: WithdrawReason,
  ): Promise<boolean> {
    return this.run(req, 'withdraw', (d, c) => d.withdraw(c, businessId, employeeId, reason));
  }

  @Mutation(() => AcceptResult)
  @RateLimit('quote')
  async acceptInvitation(@Context('req') req: ObibaRequest, @Args('token') token: string): Promise<AcceptResult> {
    const result = await this.run(req, 'accept', (d, c) => d.accept(c, token));
    if (result.status === 'LINKED') {
      const { uid } = identityOf(req);
      await publishUserEvents(this.redis, [{ uid, kind: 'account', id: result.businessId ?? 'payroll', status: 'LINKED' }]);
    }
    return result;
  }

  @Mutation(() => Boolean)
  @RateLimit('quote')
  async removeEmployee(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('employeeId', { type: () => ID }) employeeId: string,
  ): Promise<boolean> {
    return this.run(req, 'remove', (d, c) => d.remove(c, businessId, employeeId));
  }

  @Mutation(() => Boolean)
  @RequireFreshSession()
  @RateLimit('quote')
  async setTreasury(@Context('req') req: ObibaRequest, @Args('businessId', { type: () => ID }) businessId: string, @Args('account') account: string): Promise<boolean> {
    return this.run(req, 'treasury', (d, c) => d.setTreasury(c, businessId, account));
  }

  @Mutation(() => Boolean)
  @RateLimit('quote')
  async setCompensation(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('employeeId', { type: () => ID }) employeeId: string,
    @Args('units') units: string,
  ): Promise<boolean> {
    return this.run(req, 'compensation', (d, c) => d.setCompensation(c, businessId, employeeId, units));
  }

  @Mutation(() => PreparedPayroll)
  @RateLimit('money')
  async preparePayroll(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('period') period: string,
    @Args('lines', { type: () => [PayrollLineInput], nullable: true }) lines: PayrollLineInput[] | null,
    @Args('externalApproved', { defaultValue: false }) externalApproved: boolean,
    @Args('draft', { type: () => PayrollDraftRevision, nullable: true }) draft?: PayrollDraftRevision,
    @Args('privacy', { type: () => PrivacyMode, nullable: true }) privacy?: PrivacyMode | null,
    @Args('requiredApprovals', { type: () => Int, nullable: true }) requiredApprovals?: number | null,
    @Args('approverUids', { type: () => [ID], nullable: true }) approverUids?: string[] | null,
    @Args('prepareDays', { type: () => Int, nullable: true }) prepareDays?: number | null,
    @Args('approveDays', { type: () => Int, nullable: true }) approveDays?: number | null,
  ): Promise<PreparedPayroll> {
    return this.run(req, 'prepare', (d, c) =>
      d.prepare(
        c,
        businessId,
        period,
        lines ? lines.map((l) => ({ employeeId: l.employeeId, units: l.units, expectedAccount: l.expectedAccount })) : null,
        externalApproved,
        draft,
        privacy ?? null,
        { requiredApprovals, approverUids, prepareDays, approveDays },
      ) as Promise<PreparedPayroll>,
    );
  }

  @Mutation(() => Int)
  @RateLimit('money')
  async cancelPayroll(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('runId', { type: () => ID }) runId: string,
  ): Promise<number> {
    const out = await this.run(req, 'cancel', (d, c) => d.cancel(c, businessId, runId));
    await this.notifyBusinessMembers(req, businessId, runId, 'cancelled');
    return out;
  }

  @Mutation(() => PayrollSchedule)
  @RateLimit('quote')
  async savePayrollSchedule(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('input') input: PayrollScheduleInput,
    @Args('version', { type: () => Int, nullable: true }) version: number | null,
  ): Promise<PayrollSchedule> {
    return this.run(req, 'schedule_save', (d, c) => d.saveSchedule(c, businessId, { ...input, endsOn: input.endsOn ?? null, maxPayments: input.maxPayments ?? null, intervalCount: input.intervalCount ?? null, intervalUnit: input.intervalUnit ?? null }, version ?? null) as Promise<PayrollSchedule>);
  }

  @Mutation(() => PayrollSchedule)
  @RateLimit('money', 'money_daily')
  async approvePayrollSchedule(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('version', { type: () => Int }) version: number,
    @Args('scheduleHash') scheduleHash: string,
    @Args('externalApproved', { defaultValue: false }) externalApproved: boolean,
    @Args('approvalJson', { type: () => String, nullable: true }) approvalJson: string | null,
  ): Promise<PayrollSchedule> {
    await this.approvals.requirePayment(req, binding('schedule_approve', businessId, scheduleHash), approvalJson ?? null, 'payroll.schedule_approve');
    return this.run(req, 'schedule_approve', (d, c) => d.approveSchedule(c, businessId, version, scheduleHash, externalApproved) as Promise<PayrollSchedule>);
  }

  @Mutation(() => PayrollSchedule)
  @RateLimit('quote')
  async setPayrollScheduleState(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('state', { type: () => ScheduleState }) state: ScheduleState,
    @Args('version', { type: () => Int }) version: number,
  ): Promise<PayrollSchedule> {
    return this.run(req, 'schedule_state', (d, c) => d.setScheduleState(c, businessId, state, version) as Promise<PayrollSchedule>);
  }

  @Mutation(() => PayrollTerms)
  @RequireFreshSession()
  @RateLimit('quote')
  async setPayrollApprovals(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('approvals', { type: () => Int }) approvals: number,
  ): Promise<PayrollTerms> {
    return this.run(req, 'approvals', (d, c) => d.setPayrollApprovals(c, businessId, approvals));
  }

  @Mutation(() => Boolean)
  @RateLimit('quote')
  async removePayrollSchedule(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('version', { type: () => Int }) version: number,
  ): Promise<boolean> {
    return this.run(req, 'schedule_remove', (d, c) => d.removeSchedule(c, businessId, version));
  }

  @Mutation(() => Boolean)
  @RateLimit('money', 'money_daily')
  async decidePayroll(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('runId', { type: () => ID }) runId: string,
    @Args('decision', { type: () => Decision }) decision: Decision,
    @Args('instructionHash') instructionHash: string,
    @Args('externalApproved', { defaultValue: false }) externalApproved: boolean,
    @Args('approvalJson', { type: () => String, nullable: true }) approvalJson: string | null,
  ): Promise<boolean> {
    if (decision === Decision.APPROVED) {
      const bound = binding('payroll_decide', businessId, runId, instructionHash);
      const order = this.config?.TREASURY_CONTRACT ? await this.nearOrder(req, runId, instructionHash) : null;
      if (order) {
        const { uid } = identityOf(req);
        const approval = await this.approvals.requireSignature(req, bound, order.digest, order.founder_key, approvalJson ?? null, 'payroll.decide_approve');
        const { rows } = await withUserTx(this.pool, uid, (c) =>
          c.query<{ s: string }>('select ops.approve_treasury_order($1, $2, $3, $4, $5) as s', [runId, uid, order.digest, order.founder_key, JSON.stringify(approval)]));
        if (rows[0]?.s !== 'OK') throw appError('CONFLICT');
        await this.cosignOrder(req, runId, order);
      } else {
        await this.approvals.requirePayment(req, bound, approvalJson ?? null, 'payroll.decide_approve');
      }
    }
    const out = await this.run(req, 'decide', (d, c) => d.decide(c, businessId, runId, decision, instructionHash, externalApproved));
    await this.notifyBusinessMembers(req, businessId, runId, decision);
    return out;
  }

  private async cosignOrder(req: ObibaRequest, runId: string, order: { order_id: string; digest: string }): Promise<void> {
    const { uid } = identityOf(req);
    const idToken = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (!idToken) throw appError('UNAUTHENTICATED');
    let answer;
    try {
      answer = await this.guardian!.approveOrder(order.order_id, idToken);
    } catch {
      throw appError('SERVICE_PAUSED');
    }
    if (!answer.ok) {
      await this.audit.record({ actor: uid, action: 'payroll.guardian', target: runId, outcome: 'DENIED', requestId: req.requestId, details: { reason: answer.reason } });
      if (/(^|,)(daily_cap|within_order_cap)(,|$)/.test(answer.reason)) throw new GraphQLError('This payroll is above your daily limit', { extensions: { code: 'PAYROLL_LIMIT' } });
      throw appError('FORBIDDEN');
    }
    if (!/^[A-Za-z0-9+/]{86}==$/.test(answer.signature)) throw appError('SERVICE_PAUSED');
    const { rows } = await withUserTx(this.pool, uid, (c) => c.query<{ s: string }>('select ops.cosign_treasury_order($1, $2, $3, $4) as s', [runId, uid, order.digest, answer.signature]));
    if (rows[0]?.s !== 'OK') throw appError('CONFLICT');
  }

  private async nearOrder(req: ObibaRequest, runId: string, instructionHash: string): Promise<{ order_id: string; digest: string; founder_key: string } | null> {
    if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(runId)) throw appError('BAD_INPUT', 'runId');
    const { uid } = identityOf(req);
    const { rows } = await withUserTx(this.pool, uid, (c) =>
      c.query<{ order_id: string; digest: string; instruction_hash: string; founder_key: string }>('select * from ops.treasury_order_challenge($1, $2)', [runId, uid]));
    return rows[0]?.instruction_hash === instructionHash ? rows[0] : null;
  }

  @Mutation(() => BusinessTreasuryAccount, { nullable: true })
  @RateLimit('money')
  async openBusinessTreasury(@Context('req') req: ObibaRequest, @Args('businessId', { type: () => ID }) businessId: string): Promise<BusinessTreasuryAccount | null> {
    const contract = this.config?.TREASURY_CONTRACT;
    if (!contract) return null;
    const { uid } = identityOf(req);
    const view = async () => (await withUserTx(this.pool, uid, (c) => c.query<{ chain_id: string; state: string }>('select chain_id, state from ops.near_treasury_view($1, $2)', [businessId, uid]))).rows[0];
    let found = await view();
    if (!found) {
      const key = (await this.approvals.passkeys(uid)).map(accountKey).find((k): k is string => k !== null);
      if (!key) throw appError('PASSKEY_REJECTED');
      const salt = randomBytes(16).toString('hex');
      await withUserTx(this.pool, uid, (c) => c.query('select ops.register_near_treasury($1, $2, $3, $4, $5)', [businessId, uid, treasuryBusinessId(this.config!.NEAR_NETWORK, contract, key, salt), key, salt]));
      found = await view();
      if (!found) throw appError('NOT_FOUND');
      await this.audit.record({ actor: uid, action: 'treasury.open', target: businessId, outcome: 'ALLOWED', requestId: req.requestId });
    }
    return { ready: found.state === 'ACTIVE', contract, depositMessage: `business:${found.chain_id}` };
  }

  private async run<T>(req: ObibaRequest, action: string, fn: (desk: PayrollDesk, caller: VerifiedCaller) => Promise<T>): Promise<T> {
    const identity = identityOf(req);
    const desk = this.balances.desk;
    if (!desk) throw new GraphQLError('Payroll is not available right now', { extensions: { code: 'UNAVAILABLE' } });
    const caller: VerifiedCaller = { uid: identity.uid, email: identity.email, emailVerified: identity.emailVerified, authTime: identity.authTime };
    try {
      return await fn(desk, caller);
    } catch (error) {
      if (error instanceof BusinessError) {
        if (error.code === 'SUSPICIOUS') {
          await this.audit.record({ actor: identity.uid, action: `payroll.${action}`, outcome: 'DENIED', requestId: req.requestId, details: { reason: error.message } });
        }
        const field = (error as BusinessError & { field?: string }).field;
        throw new GraphQLError(error.message, { extensions: field ? { code: error.code, field } : { code: error.code } });
      }
      if (error instanceof RelayRejected) {
        await this.audit.record({ actor: identity.uid, action: `payroll.${action}`, outcome: 'DENIED', requestId: req.requestId, details: { reason: 'relay rejected' } });
        throw new GraphQLError('This request cannot be sent', { extensions: { code: 'RELAY_REJECTED' } });
      }
      throw error;
    }
  }
}

function binding(kind: string, ...parts: Array<string | null | undefined>): string {
  const values = parts.map((p) => p ?? '');
  if (values.some((v) => typeof v !== 'string' || v.length > 256 || v.includes('|'))) throw appError('BAD_INPUT', 'approval');
  return `${kind}|${values.join('|')}`;
}

function fundBinding(businessId: string, units: string, clientId: string, sourceAccountId: string | null | undefined): string {
  return binding('treasury_fund', businessId, units, clientId, sourceAccountId);
}

function transferBinding(
  businessId: string,
  kind: TreasuryTransferKind,
  units: string,
  clientId: string,
  recipientTag: string | null | undefined,
  network?: string | null,
  destinationAddress?: string | null,
): string {
  if (kind === TreasuryTransferKind.BUSINESS_TO_EXTERNAL) {
    return binding('treasury_transfer', businessId, kind, units, clientId, network?.trim().toLowerCase(), destinationAddress?.trim());
  }
  return binding('treasury_transfer', businessId, kind, units, clientId, recipientTag?.trim().replace(/^@/, '').toLowerCase());
}
