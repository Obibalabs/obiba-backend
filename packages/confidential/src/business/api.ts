import { EnvelopArmorPlugin } from '@escape.tech/graphql-armor';
import { usePersistedOperations } from '@graphql-yoga/plugin-persisted-operations';
import { GraphQLError } from 'graphql';
import { createSchema, createYoga } from 'graphql-yoga';
import type { Relayer } from '../relayer';
import { RelayRejected } from '../relayer';
import type { InvocationRequest } from '../soroban';
import { BusinessError } from './errors';
import { InvalidToken, type IdentityVerifier, type VerifiedCaller } from './identity';
import { PayrollDesk } from './desk';
import type { Payroll, PayrollLine } from './payroll';
import { PayrollSchedules, type ScheduleInput } from './schedules';
import type { BusinessContactInput, PersonalContactInput } from './contacts';
import type { RecipientInput } from './recipients';
import type { Team } from './team';

export const TYPE_DEFS = `
  enum WithdrawReason { CANCELLED REVOKED }
  enum Decision { APPROVED REJECTED }
  enum TreasuryTransferKind { BUSINESS_TO_PERSONAL BUSINESS_TO_RECIPIENT }

  type TreasuryTransfer { id: ID! clientId: String! kind: String! direction: String! asset: String! units: String! state: String! instructionHash: String! sourceLabel: String! destinationLabel: String! recipientHandle: String recipientName: String note: String createdBy: ID! createdAt: Float! decidedBy: ID decidedAt: Float completedAt: Float failureReason: String }
  type BusinessTreasury { asset: String! decimals: Int! availableUnits: String! reservedUnits: String! pendingCount: Int! maxTransferUnits: String! requiresApproval: Boolean! canFund: Boolean! canTransfer: Boolean! canApprove: Boolean! transfers: [TreasuryTransfer!]! }
  input PersonalContactInput { id: ID kind: String! name: String! tag: String wallet: String network: String asset: String note: String }
  type PersonalContact { id: ID! kind: String! name: String! handle: String wallet: String network: String asset: String note: String payoutReady: Boolean! createdAt: Float! updatedAt: Float! }
  input BusinessContactInput { id: ID kind: String! category: String name: String! tag: String wallet: String network: String asset: String email: String department: String payrollId: String note: String }
  type BusinessContact { id: ID! kind: String! category: String! name: String! handle: String wallet: String network: String asset: String email: String department: String payrollId: String note: String payoutReady: Boolean! inPayroll: Boolean! sourcePersonalContactId: ID createdAt: Float! updatedAt: Float! }

  type Employee { paymentCount: Int! lastPaidAt: Float id: ID! name: String! contactKind: String! recipientKind: String! privacy: String! wallet: String network: String asset: String email: String payrollId: String department: String state: String! handle: String payoutReady: Boolean! pay: String }
  input PayrollDraftRevision { id: ID! version: Int! }
  input PayrollDraftLineInput { employeeId: ID! amount: String! }
  type PayrollDraftLine { employeeId: ID! amount: String! }
  type PayrollDraft { id: ID! version: Int! payDate: String! lines: [PayrollDraftLine!]! }
  input RecipientInput { name: String! tag: String wallet: String network: String asset: String email: String payrollId: String department: String }
  type RecipientPreview { row: Int! name: String! tag: String wallet: String network: String asset: String email: String payrollId: String department: String recipientKind: String! privacy: String! payoutReady: Boolean! accountStatus: String! duplicate: Boolean! error: String }
  type PayrollApprover { uid: ID! displayName: String! handle: String role: String! }
  type PayrollApprovalRecord { uid: ID! displayName: String handle: String approvedAt: Float! }
  type PayrollTerms { privacy: String! route: String asset: String! decimals: Int! maxUnits: String! treasuryReady: Boolean! timezone: String! today: String! approvalsRequired: Int! selfApprove: Boolean! eligibleApprovers: [PayrollApprover!]! feeRules: [PayoutFeeRule!]! }
  type PayoutFeeRule { network: String! feeBps: Int! minFeeUnits: String! required: Boolean! }
  type InvitationIssued { employeeId: ID! invitationId: ID! expiresAt: Float! }
  type AcceptResult { status: String! businessId: ID businessName: String payoutReady: Boolean reason: String }
  type PreparedPayroll { runId: ID! instructionHash: String! privacy: String! payees: Int! notReady: [ID!]! alreadyPaid: [ID!]! payDate: String scheduled: Boolean! }
  type UpcomingPayroll { payDate: String! prepareOn: String! approveBy: String! adjusted: Boolean! runId: ID runState: String outcome: String }
  type PayrollSchedule { frequency: String! firstPayDate: String! monthLast: Boolean! prepareDays: Int! approveDays: Int! endsOn: String maxPayments: Int intervalCount: Int intervalUnit: String timezone: String! state: String! version: Int! updatedBy: ID! updatedAt: Float! today: String! upcoming: [UpcomingPayroll!]! privacy: String publicConfirmed: Boolean! lines: [PayrollScheduleLine!]! total: String maxFees: String scheduleHash: String approved: Boolean! approvedBy: ID approvedByName: String approvedAt: Float requiredApprovals: Int! approverUids: [ID!]! approvals: [PayrollApprovalRecord!]! }
  type PayrollScheduleLine { employeeId: ID! name: String! handle: String recipientKind: String! units: String }
  input PayrollScheduleLineInput { employeeId: ID! units: String! expectedAccount: String }
  input PayrollLineInput { employeeId: ID! units: String! expectedAccount: String }
  input PayrollScheduleInput { frequency: String! firstPayDate: String! monthLast: Boolean! prepareDays: Int! approveDays: Int! endsOn: String maxPayments: Int intervalCount: Int intervalUnit: String lines: [PayrollScheduleLineInput!] privacy: String publicConfirmed: Boolean requiredApprovals: Int approverUids: [ID!] }
  enum ScheduleState { ACTIVE PAUSED }
  type PayrollItem { account: String! recipientKind: String! network: String! handle: String employeeId: ID! name: String! units: String! asset: String! state: String! privacy: String! route: String! txHash: String }
  type PayrollRun { id: ID! period: String! state: String! privacy: String! instructionHash: String! payees: Int! preparedBy: ID! preparedAt: Float! decidedBy: ID decidedAt: Float finishedAt: Float blockedReason: String payDate: String scheduled: Boolean! total: String maxFees: String items: [PayrollItem!] requiredApprovals: Int! approverUids: [ID!]! prepareOn: String approveBy: String approvals: [PayrollApprovalRecord!]! }
  type AuditEntry { id: ID! actor: ID action: String! subject: String at: Float! }
  type MyPayrollEmployer { businessId: ID! businessName: String! state: String! department: String payrollId: String usualPayUnits: String asset: String! decimals: Int! privacy: String scheduleFrequency: String scheduleApproved: Boolean! scheduleIntervalCount: Int scheduleIntervalUnit: String scheduleMonthLast: Boolean! scheduleFirstPayDate: String nextPayDate: String scheduledUnits: String payoutReady: Boolean! }
  type MyPayrollPayment { id: ID! runId: ID! businessName: String! period: String! payDate: String units: String! asset: String! decimals: Int! privacy: String! state: String! runState: String! stage: String txHash: String paidAt: Float createdAt: Float! }
  type MyPayroll { involved: Boolean! today: String! asset: String! decimals: Int! totalReceivedUnits: String! needsSetup: Boolean! employers: [MyPayrollEmployer!]! payments: [MyPayrollPayment!]! }
  type RelayAccepted { operationId: String! state: String! }

  type Query {
    myPayroll: MyPayroll!
    payrollDrafts(businessId: ID!): [PayrollDraft!]!
    team(businessId: ID!): [Employee!]!
    payrollTerms(businessId: ID!): PayrollTerms!
    payrollRuns(businessId: ID!): [PayrollRun!]!
    payrollRun(businessId: ID!, runId: ID!): PayrollRun
    payrollSchedule(businessId: ID!): PayrollSchedule
    auditLog(businessId: ID!, before: ID): [AuditEntry!]!
    businessTreasury(businessId: ID!): BusinessTreasury!
    personalContacts: [PersonalContact!]!
    businessContacts(businessId: ID!): [BusinessContact!]!
  }

  type Mutation {
    savePersonalContact(input: PersonalContactInput!): PersonalContact!
    deletePersonalContact(contactId: ID!): Boolean!
    saveBusinessContact(businessId: ID!, input: BusinessContactInput!): BusinessContact!
    deleteBusinessContact(businessId: ID!, contactId: ID!): Boolean!
    addPersonalContactToBusiness(businessId: ID!, personalContactId: ID!, category: String, department: String, payrollId: String): BusinessContact!
    fundBusinessTreasury(businessId: ID!, units: String!, clientId: String!, note: String, sourceAccountId: ID): TreasuryTransfer!
    createTreasuryTransfer(businessId: ID!, kind: TreasuryTransferKind!, units: String!, clientId: String!, recipientTag: String, note: String): TreasuryTransfer!
    decideTreasuryTransfer(businessId: ID!, transferId: ID!, decision: Decision!, instructionHash: String!): TreasuryTransfer!
    savePayrollDraft(businessId: ID!, payDate: String!, lines: [PayrollDraftLineInput!]!, draft: PayrollDraftRevision): ID!
    discardPayrollDraft(businessId: ID!, draft: PayrollDraftRevision!): Boolean!
    editEmployeeDetails(businessId: ID!, employeeId: ID!, department: String!, payrollId: String!): Boolean!
    previewRecipients(businessId: ID!, rows: [RecipientInput!]!): [RecipientPreview!]!
    saveRecipients(businessId: ID!, rows: [RecipientInput!]!, externalApproved: Boolean! = false): [ID!]!
    provisionBusiness(businessId: ID!): Boolean!
    inviteEmployee(businessId: ID!, name: String!, email: String!): InvitationIssued!
    resendInvitation(businessId: ID!, employeeId: ID!): InvitationIssued!
    withdrawInvitation(businessId: ID!, employeeId: ID!, reason: WithdrawReason!): Boolean!
    acceptInvitation(token: String!): AcceptResult!
    removeEmployee(businessId: ID!, employeeId: ID!): Boolean!
    setTreasury(businessId: ID!, account: String!): Boolean!
    setCompensation(businessId: ID!, employeeId: ID!, units: String!): Boolean!
    preparePayroll(businessId: ID!, period: String!, lines: [PayrollLineInput!], externalApproved: Boolean! = false, draft: PayrollDraftRevision, requiredApprovals: Int, approverUids: [ID!], prepareDays: Int, approveDays: Int): PreparedPayroll!
    savePayrollSchedule(businessId: ID!, input: PayrollScheduleInput!, version: Int): PayrollSchedule!
    approvePayrollSchedule(businessId: ID!, version: Int!, scheduleHash: String!, externalApproved: Boolean! = false): PayrollSchedule!
    setPayrollScheduleState(businessId: ID!, state: ScheduleState!, version: Int!): PayrollSchedule!
    setPayrollApprovals(businessId: ID!, approvals: Int!): PayrollTerms!
    removePayrollSchedule(businessId: ID!, version: Int!): Boolean!
    decidePayroll(businessId: ID!, runId: ID!, decision: Decision!, instructionHash: String!, externalApproved: Boolean! = false): Boolean!
    relay(operationId: String!, contract: String!, fn: String!, args: [String!]!, auth: [String!]!): RelayAccepted!
    recordDeviceReport(report: String!): Boolean!
  }
`;

export interface ApiDeps {
  verifier: IdentityVerifier;
  team: Team;
  payroll: Payroll;
  relayer: Relayer;
  operations: Map<string, string>;
  allowArbitraryOperations: boolean;
  appOrigin?: string;
  schedules?: PayrollSchedules;
  deviceReports?: boolean;
}

interface Ctx { caller: VerifiedCaller }

function asGraphQL(error: unknown): never {
  if (error instanceof BusinessError) throw new GraphQLError(error.message, { extensions: error.field ? { code: error.code, field: error.field } : { code: error.code } });
  if (error instanceof RelayRejected) throw new GraphQLError('This request cannot be sent', { extensions: { code: 'RELAY_REJECTED' } });
  throw error;
}

function guard<A, R>(fn: (args: A, ctx: Ctx) => Promise<R>) {
  return async (_parent: unknown, args: A, ctx: Ctx): Promise<R> => {
    try {
      return await fn(args, ctx);
    } catch (error) {
      return asGraphQL(error);
    }
  };
}

export function buildYoga(deps: ApiDeps) {
  const { team, payroll, relayer } = deps;
  const schedules = deps.schedules ?? new PayrollSchedules(team, () => Math.floor(Date.now() / 1000), { token: payroll.token, policy: payroll });

  const desk = new PayrollDesk(team, payroll, schedules, relayer);

  const resolvers = {
    Query: {
      myPayroll: guard(async (_a: Record<string, never>, { caller }) => desk.myPayroll(caller)),
      payrollDrafts: guard(async (a: { businessId: string }, { caller }) => desk.drafts(caller, a.businessId)),
      team: guard(async ({ businessId }: { businessId: string }, { caller }) => desk.members(caller, businessId)),
      payrollTerms: guard(async ({ businessId }: { businessId: string }, { caller }) => desk.terms(caller, businessId)),
      payrollRuns: guard(async ({ businessId }: { businessId: string }, { caller }) => desk.runs(caller, businessId)),
      payrollRun: guard(async ({ businessId, runId }: { businessId: string; runId: string }, { caller }) => desk.run(caller, businessId, runId)),
      payrollSchedule: guard(async ({ businessId }: { businessId: string }, { caller }) => desk.schedule(caller, businessId)),
      auditLog: guard(async ({ businessId, before }: { businessId: string; before?: string | null }, { caller }) => desk.auditLog(caller, businessId, before ?? null)),
      businessTreasury: guard(async ({ businessId }: { businessId: string }, { caller }) => desk.businessTreasury(caller, businessId)),
      personalContacts: guard(async (_a: Record<string, never>, { caller }) => desk.personalContacts(caller)),
      businessContacts: guard(async ({ businessId }: { businessId: string }, { caller }) => desk.businessContacts(caller, businessId)),
    },
    Mutation: {
      savePersonalContact: guard(async ({ input }: { input: PersonalContactInput }, { caller }) => desk.savePersonalContact(caller, input)),
      deletePersonalContact: guard(async ({ contactId }: { contactId: string }, { caller }) => desk.deletePersonalContact(caller, contactId)),
      saveBusinessContact: guard(async ({ businessId, input }: { businessId: string; input: BusinessContactInput }, { caller }) => desk.saveBusinessContact(caller, businessId, input)),
      deleteBusinessContact: guard(async ({ businessId, contactId }: { businessId: string; contactId: string }, { caller }) => desk.deleteBusinessContact(caller, businessId, contactId)),
      addPersonalContactToBusiness: guard(async (a: { businessId: string; personalContactId: string; category?: string | null; department?: string | null; payrollId?: string | null }, { caller }) =>
        desk.addPersonalContactToBusiness(caller, a.businessId, a.personalContactId, { category: a.category, department: a.department, payrollId: a.payrollId }),
      ),
      fundBusinessTreasury: guard(async (a: { businessId: string; units: string; clientId: string; note?: string | null; sourceAccountId?: string | null }, { caller }) => desk.fundBusinessTreasury(caller, a.businessId, a.units, a.clientId, a.note, a.sourceAccountId)),
      createTreasuryTransfer: guard(async (a: { businessId: string; kind: 'BUSINESS_TO_PERSONAL' | 'BUSINESS_TO_RECIPIENT'; units: string; clientId: string; recipientTag?: string | null; note?: string | null }, { caller }) =>
        desk.createTreasuryTransfer(caller, a.businessId, a.kind === 'BUSINESS_TO_PERSONAL' ? 'business_to_personal' : 'business_to_recipient', a.units, a.clientId, a.recipientTag, a.note),
      ),
      decideTreasuryTransfer: guard(async (a: { businessId: string; transferId: string; decision: 'APPROVED' | 'REJECTED'; instructionHash: string }, { caller }) =>
        desk.decideTreasuryTransfer(caller, a.businessId, a.transferId, a.decision, a.instructionHash),
      ),
      savePayrollDraft: guard(async (a: { businessId: string; payDate: string; lines: { employeeId: string; amount: string }[]; draft?: { id: string; version: number } }, { caller }) => desk.saveDraft(caller, a.businessId, a.payDate, a.lines, a.draft?.id, a.draft?.version)),
      discardPayrollDraft: guard(async (a: { businessId: string; draft: { id: string; version: number } }, { caller }) => desk.discardDraft(caller, a.businessId, a.draft.id, a.draft.version)),
      editEmployeeDetails: guard(async (a: { businessId: string; employeeId: string; department: string; payrollId: string }, { caller }) => desk.editEmployee(caller, a.businessId, a.employeeId, a.department, a.payrollId)),
      previewRecipients: guard(async (a: { businessId: string; rows: RecipientInput[] }, { caller }) => desk.recipientPreview(caller, a.businessId, a.rows)),
      saveRecipients: guard(async (a: { businessId: string; rows: RecipientInput[]; externalApproved: boolean }, { caller }) => desk.saveRecipients(caller, a.businessId, a.rows, a.externalApproved)),
      provisionBusiness: guard(async ({ businessId }: { businessId: string }, { caller }) => desk.provision(caller, businessId)),
      inviteEmployee: guard(async (a: { businessId: string; name: string; email: string }, { caller }) => desk.invite(caller, a)),
      resendInvitation: guard(async (a: { businessId: string; employeeId: string }, { caller }) => desk.resend(caller, a.businessId, a.employeeId)),
      withdrawInvitation: guard(async (a: { businessId: string; employeeId: string; reason: 'CANCELLED' | 'REVOKED' }, { caller }) => desk.withdraw(caller, a.businessId, a.employeeId, a.reason)),
      acceptInvitation: guard(async ({ token }: { token: string }, { caller }) => desk.accept(caller, token)),
      removeEmployee: guard(async (a: { businessId: string; employeeId: string }, { caller }) => desk.remove(caller, a.businessId, a.employeeId)),
      setTreasury: guard(async (a: { businessId: string; account: string }, { caller }) => desk.setTreasury(caller, a.businessId, a.account)),
      setCompensation: guard(async (a: { businessId: string; employeeId: string; units: string }, { caller }) => desk.setCompensation(caller, a.businessId, a.employeeId, a.units)),
      preparePayroll: guard(async (a: { businessId: string; period: string; lines?: PayrollLine[] | null; externalApproved?: boolean; draft?: { id: string; version: number }; requiredApprovals?: number | null; approverUids?: string[] | null; prepareDays?: number | null; approveDays?: number | null }, { caller }) => desk.prepare(caller, a.businessId, a.period, a.lines ?? null, a.externalApproved, a.draft, null, { requiredApprovals: a.requiredApprovals, approverUids: a.approverUids, prepareDays: a.prepareDays, approveDays: a.approveDays })),
      savePayrollSchedule: guard(async (a: { businessId: string; input: ScheduleInput; version?: number | null }, { caller }) => desk.saveSchedule(caller, a.businessId, a.input, a.version ?? null)),
      approvePayrollSchedule: guard(async (a: { businessId: string; version: number; scheduleHash: string; externalApproved?: boolean }, { caller }) => desk.approveSchedule(caller, a.businessId, a.version, a.scheduleHash, a.externalApproved === true)),
      setPayrollApprovals: guard(async (a: { businessId: string; approvals: number }, { caller }) => desk.setPayrollApprovals(caller, a.businessId, a.approvals)),
      setPayrollScheduleState: guard(async (a: { businessId: string; state: 'ACTIVE' | 'PAUSED'; version: number }, { caller }) => desk.setScheduleState(caller, a.businessId, a.state, a.version)),
      removePayrollSchedule: guard(async (a: { businessId: string; version: number }, { caller }) => desk.removeSchedule(caller, a.businessId, a.version)),
      decidePayroll: guard(async (a: { businessId: string; runId: string; decision: 'APPROVED' | 'REJECTED'; instructionHash: string }, { caller }) =>
        desk.decide(caller, a.businessId, a.runId, a.decision, a.instructionHash)),
      recordDeviceReport: guard(async ({ report }: { report: string }, { caller }) => {
        if (!deps.deviceReports) throw new BusinessError('FORBIDDEN', 'You do not have permission to do this');
        if (report.length > 65_536) throw new BusinessError('INVALID', 'Report too large');
        let parsed: unknown;
        try {
          parsed = JSON.parse(report);
        } catch {
          throw new BusinessError('INVALID', 'Report is not valid');
        }
        await team.db.query('INSERT INTO device_reports (uid, report) VALUES ($1, $2)', [caller.uid, JSON.stringify(parsed)]);
        return true;
      }),
      relay: guard(async (a: InvocationRequest & { operationId: string }, { caller }) => desk.relay(caller, a)),
    },
  };

  return createYoga<{ request: Request }, Ctx>({
    schema: createSchema({ typeDefs: TYPE_DEFS, resolvers }),
    graphqlEndpoint: '/graphql',
    graphiql: false,
    landingPage: false,
    maskedErrors: true,
    batching: false,
    multipart: false,
    cors: deps.appOrigin ? { origin: [deps.appOrigin], methods: ['POST'], allowedHeaders: ['content-type', 'authorization', 'x-obiba-client'], credentials: false, maxAge: 600 } : false,
    context: async ({ request }) => {
      const header = request.headers.get('authorization') ?? '';
      const token = header.startsWith('Bearer ') ? header.slice(7) : '';
      try {
        return { caller: await deps.verifier.verify(token) };
      } catch (error) {
        if (error instanceof InvalidToken) throw new GraphQLError('Sign in again', { extensions: { code: 'UNAUTHENTICATED', http: { status: 401 } } });
        throw error;
      }
    },
    plugins: [
      usePersistedOperations({
        getPersistedOperation: (hash: string) => deps.operations.get(hash) ?? null,
        allowArbitraryOperations: deps.allowArbitraryOperations,
        skipDocumentValidation: false,
      }),
      EnvelopArmorPlugin({
        maxDepth: { n: 8, ignoreIntrospection: false },
        costLimit: { maxCost: 5000, ignoreIntrospection: false },
        maxAliases: { n: 10 },
        maxDirectives: { n: 10 },
        maxTokens: { n: 2000 },
        blockFieldSuggestion: { enabled: true },
      }),
    ],
  });
}
