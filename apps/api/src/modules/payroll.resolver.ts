import { Inject } from '@nestjs/common';
import { Args, Context, ID, Int, Mutation, Query, Resolver } from '@nestjs/graphql';
import { GraphQLError } from 'graphql';
import type Redis from 'ioredis';
import type { Pool } from 'pg';
import { withUserTx } from '@obiba/db';
import { publishUserEvents } from '@obiba/domain';
import { BusinessError, RelayRejected, type PayrollDesk, type VerifiedCaller } from '@obiba/confidential';
import {
  BusinessContact, BusinessContactInput, PaymentApproval, BusinessTreasury, MyPayroll, PayrollDraft, PayrollDraftLine, PayrollDraftRevision, PersonalContact, PersonalContactInput, RecipientInput, RecipientPreview, AcceptResult, AuditEntry, Decision, Employee, InvitationIssued, PayrollLineInput, PayrollRun, PayrollSchedule, PayrollScheduleInput, PayrollTerms,
  PreparedPayroll, PrivacyMode, ScheduleState, TreasuryTransfer, TreasuryTransferKind, WithdrawReason,
} from '../graphql/types';
import { appError } from '../errors';
import { AuditService } from '../infra/audit';
import { PG_POOL, PRIVATE_BALANCES, REDIS } from '../infra/tokens';
import { Approvals } from '../security/approvals';
import { RateLimit } from '../security/decorators';
import { identityOf, type ObibaRequest } from '../security/request';
import type { PrivateBalances } from './private-balance.resolver';

@Resolver()
export class PayrollResolver {
  constructor(
    @Inject(PRIVATE_BALANCES) private readonly balances: PrivateBalances,
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly audit: AuditService,
    private readonly approvals: Approvals,
  ) {}

  @Query(() => [PayrollDraft])
  async payrollDrafts(@Context('req') req: ObibaRequest, @Args('businessId', { type: () => ID }) businessId: string) {
    return this.run(req, 'drafts', (d, c) => d.drafts(c, businessId));
  }

  @Query(() => BusinessTreasury)
  async businessTreasury(@Context('req') req: ObibaRequest, @Args('businessId', { type: () => ID }) businessId: string): Promise<BusinessTreasury> {
    return this.run(req, 'treasury_summary', (d, c) => d.businessTreasury(c, businessId));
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
    return this.run(req, 'treasury_fund', (d, c) => d.fundBusinessTreasury(c, businessId, units, clientId, note, sourceAccountId));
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
  ): Promise<PaymentApproval> {
    return { optionsJson: await this.approvals.paymentOptions(req, transferBinding(businessId, kind, units, clientId, recipientTag)) };
  }

  @Mutation(() => PaymentApproval)
  @RateLimit('passkey_approval', 'passkey_options_ip')
  async beginTreasuryDecisionApproval(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('transferId', { type: () => ID }) transferId: string,
    @Args('instructionHash') instructionHash: string,
  ): Promise<PaymentApproval> {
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
    return { optionsJson: await this.approvals.paymentOptions(req, binding('payroll_decide', businessId, runId, instructionHash)) };
  }

  @Mutation(() => PaymentApproval)
  @RateLimit('passkey_approval', 'passkey_options_ip')
  async beginPayrollScheduleApproval(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('scheduleHash') scheduleHash: string,
  ): Promise<PaymentApproval> {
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
  ): Promise<TreasuryTransfer> {
    await this.approvals.requirePayment(req, transferBinding(businessId, kind, units, clientId, recipientTag), approvalJson ?? null, 'treasury.transfer_approve');
    return this.run(req, 'treasury_transfer', (d, c) =>
      d.createTreasuryTransfer(
        c,
        businessId,
        kind === TreasuryTransferKind.BUSINESS_TO_PERSONAL ? 'business_to_personal' : 'business_to_recipient',
        units,
        clientId,
        recipientTag,
        note,
      ),
    );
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
    return this.run(req, 'treasury_decide', (d, c) => d.decideTreasuryTransfer(c, businessId, transferId, decision, instructionHash));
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
    if (!this.balances.service) {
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
    return this.run(req, 'cancel', (d, c) => d.cancel(c, businessId, runId));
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
      await this.approvals.requirePayment(req, binding('payroll_decide', businessId, runId, instructionHash), approvalJson ?? null, 'payroll.decide_approve');
    }
    return this.run(req, 'decide', (d, c) => d.decide(c, businessId, runId, decision, instructionHash, externalApproved));
  }

  private async run<T>(req: ObibaRequest, action: string, fn: (desk: PayrollDesk, caller: VerifiedCaller) => Promise<T>): Promise<T> {
    const identity = identityOf(req);
    const service = this.balances.service;
    if (!service) throw new GraphQLError('Payroll is not available right now', { extensions: { code: 'UNAVAILABLE' } });
    const caller: VerifiedCaller = { uid: identity.uid, email: identity.email, emailVerified: identity.emailVerified, authTime: identity.authTime };
    try {
      return await fn(service.desk, caller);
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

function transferBinding(businessId: string, kind: TreasuryTransferKind, units: string, clientId: string, recipientTag: string | null | undefined): string {
  return binding('treasury_transfer', businessId, kind, units, clientId, recipientTag?.trim().replace(/^@/, '').toLowerCase());
}
