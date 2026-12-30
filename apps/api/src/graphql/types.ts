import { Field, Float, ID, InputType, Int, ObjectType, registerEnumType } from '@nestjs/graphql';

export enum PrivacyMode { PUBLIC = 'public', CONFIDENTIAL = 'confidential' }
registerEnumType(PrivacyMode, { name: 'PrivacyMode' });

@ObjectType()
export class RegionalFeaturesView {
  @Field() everydayServices!: boolean;
  @Field() offRampSimulation!: boolean;
  @Field() deposits!: boolean;
  @Field() payroll!: boolean;
  @Field() transfers!: boolean;
  @Field() businessAccounts!: boolean;
}

@ObjectType()
export class CountryConfigView {
  @Field() countryCode!: string;
  @Field() countryName!: string;
  @Field() region!: string;
  @Field() currency!: string;
  @Field() currencySymbol!: string;
  @Field(() => Int) currencyDecimals!: number;
  @Field() usdcReferenceOneToOne!: boolean;
  @Field() callingCode!: string;
  @Field(() => Int) nationalDigitsMin!: number;
  @Field(() => Int) nationalDigitsMax!: number;
  @Field() phoneExample!: string;
  @Field() phoneVerificationRequired!: boolean;
  @Field(() => [String]) everydayServiceKinds!: string[];
  @Field(() => [String]) offRampMethods!: string[];
  @Field(() => RegionalFeaturesView) features!: RegionalFeaturesView;
}

@ObjectType()
export class Me {
  @Field(() => ID) uid!: string;
  @Field() displayName!: string;
  @Field(() => String, { nullable: true }) phone!: string | null;
  @Field() phoneVerified!: boolean;
  @Field() email!: string;
  @Field(() => String, { nullable: true }) handle!: string | null;
  @Field(() => String, { nullable: true }) accountName!: string | null;
  @Field() viewOnly!: boolean;
  @Field() needsPasskey!: boolean;
  @Field(() => Int) accountVersion!: number;
  @Field() pilotAllowed!: boolean;
  @Field() merchant!: boolean;
  @Field(() => String, { nullable: true }) accountId!: string | null;
  @Field(() => String, { nullable: true }) accountStatus!: string | null;
  @Field(() => PrivacyMode) privacy!: PrivacyMode;
  @Field() countryCode!: string;
  @Field(() => CountryConfigView) regionConfig!: CountryConfigView;
}

@InputType()
export class CreateAccountInput {
  @Field() email!: string;
  @Field() password!: string;
  @Field() displayName!: string;
  @Field() turnstileToken!: string;
}

@InputType()
export class RegisterProfileInput {
  @Field() displayName!: string;
  @Field(() => String, { nullable: true }) phone?: string | null;
  @Field(() => String, { nullable: true }) countryCode?: string | null;
  @Field(() => String, { nullable: true }) handle?: string | null;
  @Field(() => String, { nullable: true }) accountName?: string | null;
  @Field(() => PrivacyMode, { defaultValue: PrivacyMode.PUBLIC }) privacy?: PrivacyMode;
}

@InputType()
export class UpdateCountryInput {
  @Field() countryCode!: string;
  @Field(() => String, { nullable: true }) phone?: string | null;
}

@ObjectType()
export class PhoneCode {
  @Field() sentTo!: string;
  @Field(() => Float) expiresAt!: number;
  @Field(() => Float) resendAfter!: number;
}

@ObjectType()
export class HandleAvailability {
  @Field() handle!: string;
  @Field() available!: boolean;
  @Field(() => String, { nullable: true }) reason!: string | null;
  @Field(() => [String]) suggestions!: string[];
}

@ObjectType()
export class AccountNameAvailability {
  @Field() name!: string;
  @Field(() => String, { nullable: true }) accountId!: string | null;
  @Field() available!: boolean;
  @Field(() => String, { nullable: true }) reason!: string | null;
  @Field(() => [String]) suggestions!: string[];
}

@ObjectType()
export class Balance {
  @Field() domain!: string;
  @Field() currency!: string;
  @Field() posted!: string;
  @Field() held!: string;
  @Field() available!: string;
}

@ObjectType()
export class ActivityItem {
  @Field(() => ID) id!: string;
  @Field() domain!: string;
  @Field() kind!: string;
  @Field() direction!: string;
  @Field() status!: string;
  @Field() amount!: string;
  @Field() currency!: string;
  @Field() createdAt!: string;
  @Field(() => String, { nullable: true }) counterparty!: string | null;
  @Field(() => String, { nullable: true }) counterpartyName!: string | null;
  @Field(() => String, { nullable: true }) opId!: string | null;
  @Field(() => String, { nullable: true }) txHash!: string | null;
  @Field(() => String, { nullable: true }) explorerUrl!: string | null;
  @Field(() => String, { nullable: true }) sandboxId!: string | null;
}

@ObjectType()
export class PendingItem {
  @Field(() => ID) id!: string;
  @Field() kind!: string;
  @Field() status!: string;
  @Field() amount!: string;
  @Field() currency!: string;
  @Field(() => String, { nullable: true }) counterparty!: string | null;
  @Field() createdAt!: string;
}

@ObjectType()
export class OpView {
  @Field(() => ID) opId!: string;
  @Field() kind!: string;
  @Field() status!: string;
  @Field() receiver!: string;
  @Field() amount!: string;
  @Field(() => String, { nullable: true }) invoiceId!: string | null;
  @Field(() => [String]) txHashes!: string[];
  @Field(() => [String]) explorerUrls!: string[];
  @Field() createdAt!: string;
  @Field() updatedAt!: string;
}

@ObjectType()
export class Recipient {
  @Field() kind!: string;
  @Field() accountId!: string;
  @Field(() => String, { nullable: true }) displayName!: string | null;
  @Field(() => String, { nullable: true }) handle!: string | null;
  @Field() canReceive!: boolean;
  @Field(() => String, { nullable: true }) network!: string | null;
}

@ObjectType()
export class SpendingLimit {
  @Field() currency!: string;
  @Field() dailyLimit!: string;
  @Field() spent24h!: string;
  @Field() remaining!: string;
  @Field() maxOpAmount!: string;
  @Field(() => String, { nullable: true }) pendingLimit!: string | null;
  @Field(() => String, { nullable: true }) pendingLimitEffectiveAt!: string | null;
  @Field(() => String, { nullable: true }) frozenUntil!: string | null;
  @Field(() => String, { nullable: true }) recoveryExecutableAt!: string | null;
}

@ObjectType()
export class AccountEvent {
  @Field() kind!: string;
  @Field() id!: string;
  @Field() status!: string;
}

@ObjectType()
export class DeviceResult {
  @Field() publicKey!: string;
  @Field() status!: string;
  @Field() provisioningQueued!: boolean;
}

@InputType()
export class PrepareTransferInput {
  @Field(() => String, { nullable: true }) toHandle?: string | null;
  @Field(() => String, { nullable: true }) toPhone?: string | null;
  @Field(() => String, { nullable: true }) toAccount?: string | null;
  @Field() amount!: string;
  @Field(() => String, { nullable: true }) requestId?: string | null;
}

@InputType()
export class CreateMoneyRequestInput {
  @Field() toHandle!: string;
  @Field() amount!: string;
  @Field(() => String, { nullable: true }) note?: string | null;
  @Field(() => String, { nullable: true }) privacy?: string | null;
}

@ObjectType()
export class MoneyRequestView {
  @Field(() => ID) requestId!: string;
  @Field() direction!: string;
  @Field() counterpartyName!: string;
  @Field(() => String, { nullable: true }) counterpartyHandle!: string | null;
  @Field(() => String, { nullable: true }) counterpartyAccount!: string | null;
  @Field() amount!: string;
  @Field(() => String, { nullable: true }) note!: string | null;
  @Field() status!: string;
  @Field() paying!: boolean;
  @Field() createdAt!: string;
  @Field() updatedAt!: string;
  @Field() permission!: string;
  @Field(() => Int) earlierRequests!: number;
  @Field(() => String, { nullable: true }) privacy!: string | null;
}

@ObjectType()
export class RequestContactView {
  @Field(() => ID) id!: string;
  @Field() kind!: string;
  @Field() name!: string;
  @Field(() => String, { nullable: true }) handle!: string | null;
  @Field() since!: string;
}

@ObjectType()
export class PreparedOp {
  @Field(() => ID) opId!: string;
  @Field() accountId!: string;
  @Field() methodName!: string;
  @Field() argsBase64!: string;
  @Field() deviceOpHash!: string;
  @Field() receiver!: string;
  @Field() amount!: string;
  @Field() expiresAtNs!: string;
  @Field(() => Int) accountVersion!: number;
  @Field(() => [String]) approverIds!: string[];
}

@ObjectType()
export class SubmitResult {
  @Field(() => ID) opId!: string;
  @Field() status!: string;
  @Field() delegateHash!: string;
}

@InputType()
export class CreateInvoiceInput {
  @Field() amount!: string;
  @Field(() => Int) expiresInMinutes!: number;
  @Field(() => String, { nullable: true }) reference?: string | null;
  @Field(() => String, { nullable: true }) payerAccount?: string | null;
}

@ObjectType()
export class CreatedInvoice {
  @Field(() => String, { nullable: true }) payerAccount!: string | null;
  @Field(() => ID) invoiceId!: string;
  @Field() amount!: string;
  @Field(() => Int) feeBps!: number;
  @Field() expiresAtNs!: string;
  @Field() signature!: string;
  @Field() paymentUrl!: string;
}

@ObjectType()
export class MerchantInvoice {
  @Field(() => String, { nullable: true }) allowedPayerAccount!: string | null;
  @Field(() => ID) invoiceId!: string;
  @Field() amount!: string;
  @Field(() => Int) feeBps!: number;
  @Field() expiresAtNs!: string;
  @Field(() => String, { nullable: true }) reference!: string | null;
  @Field() status!: string;
  @Field() paymentUrl!: string;
  @Field() createdAt!: string;
  @Field(() => String, { nullable: true }) payer!: string | null;
  @Field(() => String, { nullable: true }) fee!: string | null;
  @Field(() => String, { nullable: true }) net!: string | null;
  @Field(() => String, { nullable: true }) paidTxHash!: string | null;
  @Field(() => String, { nullable: true }) paidExplorerUrl!: string | null;
  @Field(() => String, { nullable: true }) paidAt!: string | null;
}

@ObjectType()
export class InvoiceView {
  @Field() requiresObiba!: boolean;
  @Field() canPay!: boolean;
  @Field(() => ID) invoiceId!: string;
  @Field() merchantName!: string;
  @Field() merchantAccount!: string;
  @Field() token!: string;
  @Field() amount!: string;
  @Field(() => Int) feeBps!: number;
  @Field() expiresAtNs!: string;
  @Field() status!: string;
  @Field() paymentUrl!: string;
  @Field() crossChainEnabled!: boolean;
}

@ObjectType()
export class IndicativeRate {
  @Field() base!: string;
  @Field() quote!: string;
  @Field() rate!: string;
  @Field() source!: string;
  @Field() asOf!: string;
}

@ObjectType()
export class BusinessView {
  @Field(() => ID) businessId!: string;
  @Field() name!: string;
  @Field() legalName!: string;
  @Field() category!: string;
  @Field() city!: string;
  @Field() supportEmail!: string;
  @Field() prefix!: string;
  @Field() ownerAccount!: string;
  @Field() since!: string;
  @Field() privacyMode!: string;
  @Field(() => String, { nullable: true }) confidentialAccountRef!: string | null;
}

@ObjectType()
export class BusinessMembershipView {
  @Field(() => BusinessView) business!: BusinessView;
  @Field() role!: string;
  @Field() owner!: boolean;
  @Field(() => [String]) actions!: string[];
}

@ObjectType()
export class BusinessMemberView {
  @Field(() => ID) uid!: string;
  @Field() displayName!: string;
  @Field(() => String, { nullable: true }) handle!: string | null;
  @Field() role!: string;
  @Field() owner!: boolean;
  @Field() addedAt!: string;
}

@ObjectType()
export class CheckoutItemView {
  @Field() name!: string;
  @Field(() => Int) qty!: number;
  @Field() unit!: string;
}

@ObjectType()
export class CheckoutCustomerView {
  @Field() accountId!: string;
  @Field(() => String, { nullable: true }) displayName!: string | null;
  @Field(() => String, { nullable: true }) handle!: string | null;
}

@ObjectType()
export class CheckoutView {
  @Field(() => ID) checkoutId!: string;
  @Field() code!: string;
  @Field() businessId!: string;
  @Field() reference!: string;
  @Field(() => String, { nullable: true }) note!: string | null;
  @Field(() => [CheckoutItemView]) items!: CheckoutItemView[];
  @Field() amount!: string;
  @Field() rate!: string;
  @Field() usdc!: string;
  @Field() quotedAt!: string;
  @Field() createdAt!: string;
  @Field() expiresAt!: string;
  @Field() status!: string;
  @Field() requested!: boolean;
  @Field(() => String, { nullable: true }) paymentId!: string | null;
  @Field(() => CheckoutCustomerView, { nullable: true }) customer!: CheckoutCustomerView | null;
}

@ObjectType()
export class CheckoutRefundView {
  @Field(() => ID) refundId!: string;
  @Field() amount!: string;
  @Field() usdc!: string;
  @Field() reason!: string;
  @Field() createdAt!: string;
  @Field() completesAt!: string;
}

@ObjectType()
export class CheckoutReportView {
  @Field(() => ID) reportId!: string;
  @Field() reason!: string;
  @Field() detail!: string;
  @Field() createdAt!: string;
}

@ObjectType()
export class CheckoutPaymentView {
  @Field(() => ID) paymentId!: string;
  @Field() receipt!: string;
  @Field() checkoutId!: string;
  @Field() businessId!: string;
  @Field() reference!: string;
  @Field(() => [CheckoutItemView]) items!: CheckoutItemView[];
  @Field() amount!: string;
  @Field() rate!: string;
  @Field() usdc!: string;
  @Field() fee!: string;
  @Field() method!: string;
  @Field(() => String, { nullable: true }) wallet!: string | null;
  @Field() payerName!: string;
  @Field(() => String, { nullable: true }) payerAccount!: string | null;
  @Field() mine!: boolean;
  @Field() txRef!: string;
  @Field() createdAt!: string;
  @Field() settlesAt!: string;
  @Field(() => [CheckoutRefundView]) refunds!: CheckoutRefundView[];
  @Field(() => [CheckoutReportView]) reports!: CheckoutReportView[];
}

@ObjectType()
export class CommerceView {
  @Field(() => [CheckoutView]) requests!: CheckoutView[];
  @Field(() => [CheckoutPaymentView]) purchases!: CheckoutPaymentView[];
  @Field(() => [BusinessView]) merchants!: BusinessView[];
  @Field(() => String, { nullable: true }) rate!: string | null;
}

@ObjectType()
export class BusinessCommerceView {
  @Field(() => BusinessView) business!: BusinessView;
  @Field(() => [CheckoutView], { nullable: true }) links!: CheckoutView[] | null;
  @Field(() => [CheckoutPaymentView], { nullable: true }) payments!: CheckoutPaymentView[] | null;
  @Field(() => String, { nullable: true }) rate!: string | null;
}

@ObjectType()
export class PublicCheckoutView {
  @Field(() => CheckoutView) checkout!: CheckoutView;
  @Field(() => BusinessView) business!: BusinessView;
  @Field() own!: boolean;
  @Field() forMe!: boolean;
  @Field(() => CheckoutPaymentView, { nullable: true }) payment!: CheckoutPaymentView | null;
}

@ObjectType()
export class PaymentApproval {
  @Field(() => String, { nullable: true }) optionsJson!: string | null;
}

@ObjectType()
export class BusinessTreasuryAccount {
  @Field() ready!: boolean;
  @Field() contract!: string;
  @Field() depositMessage!: string;
}

@ObjectType()
export class CommercePayoutView {
  @Field() payoutId!: string;
  @Field() units!: string;
  @Field() state!: string;
  @Field(() => String, { nullable: true }) failure!: string | null;
  @Field() createdAt!: string;
  @Field(() => String, { nullable: true }) completedAt!: string | null;
  @Field() automatic!: boolean;
}

@ObjectType()
export class CommerceBalance {
  @Field() available!: string;
  @Field() inTransit!: string;
  @Field() transferred!: string;
  @Field() held!: string;
  @Field(() => String, { nullable: true }) nextReleaseAt!: string | null;
  @Field() released!: string;
  @Field() refunding!: string;
  @Field(() => [CommercePayoutView]) payouts!: CommercePayoutView[];
}

@ObjectType()
export class CommercePayoutResult {
  @Field() status!: string;
  @Field(() => String, { nullable: true }) payoutId!: string | null;
}

@ObjectType()
export class CheckoutPayResult {
  @Field() status!: string;
  @Field(() => CheckoutPaymentView, { nullable: true }) payment!: CheckoutPaymentView | null;
}

@InputType()
export class CreateBusinessInput {
  @Field() creationKey!: string;
  @Field() name!: string;
  @Field({ nullable: true }) legalName?: string;
  @Field() category!: string;
  @Field() city!: string;
  @Field() supportEmail!: string;
  @Field({ nullable: true }) privacyMode?: string;
}

@InputType()
export class CreatePaymentLinkInput {
  @Field() businessId!: string;
  @Field() amount!: string;
  @Field() reference!: string;
  @Field({ nullable: true }) note?: string;
  @Field(() => Int) expiresInMinutes!: number;
  @Field({ nullable: true }) customerAccount?: string;
}

@ObjectType()
export class PrivateAccount {
  @Field() state!: string;
  @Field() account!: string;
  @Field(() => Int) auditorId!: number;
}

@ObjectType()
export class TestMoney {
  @Field() state!: string;
  @Field() units!: string;
  @Field(() => String, { nullable: true }) txHash!: string | null;
}

@ObjectType()
export class StellarWalletStatus {
  @Field() state!: string;
  @Field(() => String, { nullable: true }) address!: string | null;
  @Field() assetCode!: string;
  @Field() assetIssuer!: string;
  @Field(() => String, { nullable: true }) failure!: string | null;
  @Field() needsSignature!: boolean;
}

@ObjectType()
export class StellarTrustlineDraft {
  @Field() envelope!: string;
  @Field() networkPassphrase!: string;
}

@ObjectType()
export class StellarDeposit {
  @Field() id!: string;
  @Field() kind!: string;
  @Field() asset!: string;
  @Field() units!: string;
  @Field() sender!: string;
  @Field() txHash!: string;
  @Field() state!: string;
  @Field(() => String, { nullable: true }) shieldTx!: string | null;
  @Field(() => Int) closedAt!: number;
  @Field() autoRoute!: boolean;
  @Field(() => String, { nullable: true }) routeState!: string | null;
  @Field(() => String, { nullable: true }) routeDepositId!: string | null;
  @Field(() => String, { nullable: true }) routeTx!: string | null;
}

@ObjectType()
export class StellarShieldDraft {
  @Field() id!: string;
  @Field() contract!: string;
  @Field(() => [String]) args!: string[];
  @Field() auth!: string;
  @Field() units!: string;
  @Field(() => Int) latestLedger!: number;
}

@ObjectType()
export class PrivateSetup extends PrivateAccount {
  @Field(() => Int) latestLedger!: number;
}

@ObjectType()
export class PrivateEvent {
  @Field(() => ID) id!: string;
  @Field(() => Int) ledger!: number;
  @Field(() => [String]) topics!: string[];
  @Field() value!: string;
  @Field() txHash!: string;
  @Field(() => Float) closedAt!: number;
  @Field(() => String, { nullable: true }) counterparty!: string | null;
}

@ObjectType()
export class PrivateWallet extends PrivateAccount {
  @Field(() => Int) latestLedger!: number;
  @Field(() => String, { nullable: true }) spendingKey!: string | null;
  @Field(() => String, { nullable: true }) viewingKey!: string | null;
  @Field(() => String, { nullable: true }) spendable!: string | null;
  @Field(() => String, { nullable: true }) receiving!: string | null;
  @Field(() => String, { nullable: true }) auditorKey!: string | null;
  @Field(() => [PrivateEvent]) events!: PrivateEvent[];
  @Field() hasMore!: boolean;
}

@ObjectType()
export class PrivateKeyBackup {
  @Field() credentialId!: string;
  @Field() account!: string;
  @Field() wrappedSecret!: string;
  @Field() iv!: string;
  @Field(() => Int) updatedAt!: number;
}

@ObjectType()
export class PrivateRecipient {
  @Field() handle!: string;
  @Field() displayName!: string;
  @Field() ready!: boolean;
  @Field(() => String, { nullable: true }) account!: string | null;
  @Field(() => String, { nullable: true }) viewingKey!: string | null;
  @Field(() => String, { nullable: true }) auditorKey!: string | null;
}

@ObjectType()
export class PrivatePayment {
  @Field() operationId!: string;
  @Field() kind!: string;
  @Field() state!: string;
  @Field(() => String, { nullable: true }) txHash!: string | null;
  @Field(() => String, { nullable: true }) requestId!: string | null;
}

@ObjectType()
export class PendingPrivatePayment {
  @Field() paymentId!: string;
  @Field() state!: string;
  @Field(() => Float) expiresAt!: number;
}

@ObjectType()
export class PendingPrivateClaim {
  @Field() status!: string;
  @Field() paymentId!: string;
  @Field() state!: string;
}

@ObjectType()
export class PendingPrivateRecipient {
  @Field() account!: string;
  @Field() viewingKey!: string;
  @Field() auditorKey!: string;
}

@ObjectType()
export class PendingPrivateTarget {
  @Field() paymentId!: string;
  @Field() state!: string;
  @Field() units!: string;
  @Field(() => Float) expiresAt!: number;
  @Field(() => PendingPrivateRecipient, { nullable: true }) recipient!: PendingPrivateRecipient | null;
}

@ObjectType()
export class PendingPrivateItem {
  @Field() paymentId!: string;
  @Field() direction!: string;
  @Field() state!: string;
  @Field() amount!: string;
  @Field(() => String, { nullable: true }) counterparty!: string | null;
  @Field() expiresAt!: string;
  @Field() createdAt!: string;
  @Field(() => String, { nullable: true }) txHash!: string | null;
  @Field() rail!: string;
  @Field(() => ID, { nullable: true }) recipientRef!: string | null;
}

@InputType()
export class InvocationInput {
  @Field() contract!: string;
  @Field() fn!: string;
  @Field(() => [String]) args!: string[];
  @Field(() => [String]) auth!: string[];
}

export enum WithdrawReason { CANCELLED = 'CANCELLED', REVOKED = 'REVOKED' }
export enum Decision { APPROVED = 'APPROVED', REJECTED = 'REJECTED' }
export enum ScheduleState { ACTIVE = 'ACTIVE', PAUSED = 'PAUSED' }
export enum TreasuryTransferKind { BUSINESS_TO_PERSONAL = 'BUSINESS_TO_PERSONAL', BUSINESS_TO_RECIPIENT = 'BUSINESS_TO_RECIPIENT', BUSINESS_TO_EXTERNAL = 'BUSINESS_TO_EXTERNAL' }
registerEnumType(WithdrawReason, { name: 'WithdrawReason' });
registerEnumType(Decision, { name: 'Decision' });
registerEnumType(ScheduleState, { name: 'ScheduleState' });
registerEnumType(TreasuryTransferKind, { name: 'TreasuryTransferKind' });

@ObjectType()
export class Employee {
  @Field(() => Int) paymentCount!: number;
  @Field(() => Float, { nullable: true }) lastPaidAt!: number | null;
  @Field(() => String) recipientKind!: string;
  @Field(() => String) privacy!: string;
  @Field(() => String, { nullable: true }) wallet!: string | null;
  @Field(() => String, { nullable: true }) network!: string | null;
  @Field(() => String, { nullable: true }) asset!: string | null;
  @Field(() => String, { nullable: true }) email!: string | null;
  @Field(() => String, { nullable: true }) payrollId!: string | null;
  @Field(() => String, { nullable: true }) department!: string | null;
  @Field(() => ID) id!: string;
  @Field() name!: string;
  @Field() contactKind!: string;
  @Field() state!: string;
  @Field(() => String, { nullable: true }) handle!: string | null;
  @Field() payoutReady!: boolean;
  @Field(() => String, { nullable: true }) pay!: string | null;
}

@ObjectType()
export class PayrollApprover {
  @Field(() => ID) uid!: string;
  @Field() displayName!: string;
  @Field(() => String, { nullable: true }) handle!: string | null;
  @Field() role!: string;
}

@ObjectType()
export class PayrollApprovalRecord {
  @Field(() => ID) uid!: string;
  @Field(() => String, { nullable: true }) displayName!: string | null;
  @Field(() => String, { nullable: true }) handle!: string | null;
  @Field(() => Float) approvedAt!: number;
}

@ObjectType()
export class PayoutFeeRule {
  @Field() network!: string;
  @Field(() => Int) feeBps!: number;
  @Field() minFeeUnits!: string;
  @Field() required!: boolean;
}

@ObjectType()
export class PayrollTerms {
  @Field() privacy!: string;
  @Field(() => String, { nullable: true }) route!: string | null;
  @Field() asset!: string;
  @Field(() => Int) decimals!: number;
  @Field() maxUnits!: string;
  @Field() treasuryReady!: boolean;
  @Field() timezone!: string;
  @Field() today!: string;
  @Field() choosePrivacy!: boolean;
  @Field(() => Int) approvalsRequired!: number;
  @Field() selfApprove!: boolean;
  @Field(() => [PayrollApprover]) eligibleApprovers!: PayrollApprover[];
  @Field(() => [PayoutFeeRule]) feeRules!: PayoutFeeRule[];
}

@ObjectType()
export class InvitationIssued {
  @Field(() => ID) employeeId!: string;
  @Field(() => ID) invitationId!: string;
  @Field(() => Float) expiresAt!: number;
}

@ObjectType()
export class AcceptResult {
  @Field() status!: string;
  @Field(() => ID, { nullable: true }) businessId?: string | null;
  @Field(() => String, { nullable: true }) businessName?: string | null;
  @Field(() => Boolean, { nullable: true }) payoutReady?: boolean | null;
  @Field(() => String, { nullable: true }) reason?: string | null;
}

@ObjectType()
export class PayrollSummary {
  @Field(() => Int) confidentialPayees!: number;
  @Field() confidentialUnits!: string;
  @Field(() => Int) publicPayees!: number;
  @Field() publicUnits!: string;
}

@ObjectType()
export class PreparedPayroll {
  @Field(() => ID) runId!: string;
  @Field() instructionHash!: string;
  @Field() privacy!: string;
  @Field(() => Int) payees!: number;
  @Field(() => [ID]) notReady!: string[];
  @Field(() => [ID]) alreadyPaid!: string[];
  @Field(() => String, { nullable: true }) payDate!: string | null;
  @Field() scheduled!: boolean;
  @Field(() => PayrollSummary, { nullable: true }) summary?: PayrollSummary | null;
}

@ObjectType()
export class UpcomingPayroll {
  @Field() payDate!: string;
  @Field() prepareOn!: string;
  @Field() approveBy!: string;
  @Field() adjusted!: boolean;
  @Field(() => ID, { nullable: true }) runId!: string | null;
  @Field(() => String, { nullable: true }) runState!: string | null;
  @Field(() => String, { nullable: true }) outcome!: string | null;
}

@ObjectType()
export class PayrollScheduleLine {
  @Field(() => ID) employeeId!: string;
  @Field() name!: string;
  @Field(() => String, { nullable: true }) handle!: string | null;
  @Field() recipientKind!: string;
  @Field(() => String, { nullable: true }) units!: string | null;
}

@ObjectType()
export class PayrollSchedule {
  @Field() frequency!: string;
  @Field() firstPayDate!: string;
  @Field() monthLast!: boolean;
  @Field(() => Int) prepareDays!: number;
  @Field(() => Int) approveDays!: number;
  @Field(() => String, { nullable: true }) endsOn!: string | null;
  @Field(() => Int, { nullable: true }) maxPayments!: number | null;
  @Field(() => Int, { nullable: true }) intervalCount!: number | null;
  @Field(() => String, { nullable: true }) intervalUnit!: string | null;
  @Field() timezone!: string;
  @Field() state!: string;
  @Field(() => Int) version!: number;
  @Field(() => ID) updatedBy!: string;
  @Field(() => Float) updatedAt!: number;
  @Field() today!: string;
  @Field(() => [UpcomingPayroll]) upcoming!: UpcomingPayroll[];
  @Field(() => String, { nullable: true }) privacy!: string | null;
  @Field() publicConfirmed!: boolean;
  @Field(() => [PayrollScheduleLine]) lines!: PayrollScheduleLine[];
  @Field(() => String, { nullable: true }) total!: string | null;
  @Field(() => String, { nullable: true }) maxFees!: string | null;
  @Field(() => String, { nullable: true }) scheduleHash!: string | null;
  @Field() approved!: boolean;
  @Field(() => ID, { nullable: true }) approvedBy!: string | null;
  @Field(() => String, { nullable: true }) approvedByName!: string | null;
  @Field(() => Float, { nullable: true }) approvedAt!: number | null;
  @Field(() => Int) requiredApprovals!: number;
  @Field(() => [ID]) approverUids!: string[];
  @Field(() => [PayrollApprovalRecord]) approvals!: PayrollApprovalRecord[];
}

@ObjectType()
export class MyPayrollEmployer {
  @Field(() => ID) businessId!: string;
  @Field() businessName!: string;
  @Field() state!: string;
  @Field(() => String, { nullable: true }) department!: string | null;
  @Field(() => String, { nullable: true }) payrollId!: string | null;
  @Field(() => String, { nullable: true }) usualPayUnits!: string | null;
  @Field() asset!: string;
  @Field(() => Int) decimals!: number;
  @Field(() => String, { nullable: true }) privacy!: string | null;
  @Field(() => String, { nullable: true }) scheduleFrequency!: string | null;
  @Field() scheduleApproved!: boolean;
  @Field(() => Int, { nullable: true }) scheduleIntervalCount!: number | null;
  @Field(() => String, { nullable: true }) scheduleIntervalUnit!: string | null;
  @Field() scheduleMonthLast!: boolean;
  @Field(() => String, { nullable: true }) scheduleFirstPayDate!: string | null;
  @Field(() => String, { nullable: true }) nextPayDate!: string | null;
  @Field(() => String, { nullable: true }) scheduledUnits!: string | null;
  @Field() payoutReady!: boolean;
}

@ObjectType()
export class MyPayrollPayment {
  @Field(() => ID) id!: string;
  @Field(() => ID) runId!: string;
  @Field() businessName!: string;
  @Field() period!: string;
  @Field(() => String, { nullable: true }) payDate!: string | null;
  @Field() units!: string;
  @Field() asset!: string;
  @Field(() => Int) decimals!: number;
  @Field() privacy!: string;
  @Field() state!: string;
  @Field() runState!: string;
  @Field(() => String, { nullable: true }) stage!: string | null;
  @Field(() => String, { nullable: true }) txHash!: string | null;
  @Field(() => Float, { nullable: true }) paidAt!: number | null;
  @Field(() => Float) createdAt!: number;
}

@ObjectType()
export class MyPayroll {
  @Field() involved!: boolean;
  @Field() today!: string;
  @Field() asset!: string;
  @Field(() => Int) decimals!: number;
  @Field() totalReceivedUnits!: string;
  @Field() needsSetup!: boolean;
  @Field(() => [MyPayrollEmployer]) employers!: MyPayrollEmployer[];
  @Field(() => [MyPayrollPayment]) payments!: MyPayrollPayment[];
}

@InputType()
export class PayrollLineInput {
  @Field(() => String, { nullable: true }) expectedAccount?: string | null;
  @Field(() => ID) employeeId!: string;
  @Field() units!: string;
}

@InputType()
export class PayrollScheduleInput {
  @Field() frequency!: string;
  @Field() firstPayDate!: string;
  @Field() monthLast!: boolean;
  @Field(() => Int) prepareDays!: number;
  @Field(() => Int) approveDays!: number;
  @Field(() => String, { nullable: true }) endsOn?: string | null;
  @Field(() => Int, { nullable: true }) maxPayments?: number | null;
  @Field(() => Int, { nullable: true }) intervalCount?: number | null;
  @Field(() => String, { nullable: true }) intervalUnit?: string | null;
  @Field(() => [PayrollLineInput], { nullable: true }) lines?: PayrollLineInput[] | null;
  @Field(() => String, { nullable: true }) privacy?: string | null;
  @Field(() => Boolean, { nullable: true }) publicConfirmed?: boolean | null;
  @Field(() => Int, { nullable: true }) requiredApprovals?: number | null;
  @Field(() => [ID], { nullable: true }) approverUids?: string[] | null;
}

@ObjectType()
export class PayrollItem {
  @Field(() => String) account!: string;
  @Field(() => String) recipientKind!: string;
  @Field(() => String) network!: string;
  @Field(() => String, { nullable: true }) handle!: string | null;
  @Field(() => ID) employeeId!: string;
  @Field() name!: string;
  @Field() units!: string;
  @Field() asset!: string;
  @Field() state!: string;
  @Field() privacy!: string;
  @Field() route!: string;
  @Field(() => String, { nullable: true }) txHash!: string | null;
  @Field(() => String, { nullable: true }) stage!: string | null;
  @Field(() => String, { nullable: true }) failure!: string | null;
}

@ObjectType()
export class PayrollRun {
  @Field(() => ID) id!: string;
  @Field() period!: string;
  @Field() state!: string;
  @Field() privacy!: string;
  @Field() instructionHash!: string;
  @Field(() => Int) payees!: number;
  @Field(() => ID) preparedBy!: string;
  @Field(() => Float) preparedAt!: number;
  @Field(() => ID, { nullable: true }) decidedBy!: string | null;
  @Field(() => Float, { nullable: true }) decidedAt!: number | null;
  @Field(() => Float, { nullable: true }) finishedAt!: number | null;
  @Field(() => String, { nullable: true }) blockedReason!: string | null;
  @Field(() => String, { nullable: true }) payDate!: string | null;
  @Field() scheduled!: boolean;
  @Field(() => String, { nullable: true }) total!: string | null;
  @Field(() => String, { nullable: true }) maxFees!: string | null;
  @Field(() => [PayrollItem], { nullable: true }) items!: PayrollItem[] | null;
  @Field() paymentPrivacy!: string;
  @Field() funding!: string;
  @Field(() => PayrollSummary, { nullable: true }) summary!: PayrollSummary | null;
  @Field(() => Int) requiredApprovals!: number;
  @Field(() => [ID]) approverUids!: string[];
  @Field(() => String, { nullable: true }) prepareOn!: string | null;
  @Field(() => String, { nullable: true }) approveBy!: string | null;
  @Field(() => [PayrollApprovalRecord]) approvals!: PayrollApprovalRecord[];
}

@ObjectType()
export class AuditEntry {
  @Field(() => ID) id!: string;
  @Field(() => ID, { nullable: true }) actor!: string | null;
  @Field() action!: string;
  @Field(() => String, { nullable: true }) subject!: string | null;
  @Field(() => Float) at!: number;
}

@ObjectType()
@InputType('PayrollDraftLineInput')
export class PayrollDraftLine {
  @Field(() => ID) employeeId!: string;
  @Field() amount!: string;
}

@InputType()
export class PayrollDraftRevision {
  @Field(() => ID) id!: string;
  @Field(() => Int) version!: number;
}

@ObjectType()
export class PayrollDraft {
  @Field(() => ID) id!: string;
  @Field() payDate!: string;
  @Field(() => [PayrollDraftLine]) lines!: PayrollDraftLine[];
  @Field(() => Int) version!: number;
}

@InputType()
export class RecipientInput {
  @Field() name!: string;
  @Field(() => String, { nullable: true }) tag?: string | null;
  @Field(() => String, { nullable: true }) wallet?: string | null;
  @Field(() => String, { nullable: true }) network?: string | null;
  @Field(() => String, { nullable: true }) asset?: string | null;
  @Field(() => String, { nullable: true }) email?: string | null;
  @Field(() => String, { nullable: true }) payrollId?: string | null;
  @Field(() => String, { nullable: true }) department?: string | null;
}

@ObjectType()
export class RecipientPreview {
  @Field(() => Int) row!: number;
  @Field() name!: string;
  @Field(() => String, { nullable: true }) tag!: string | null;
  @Field(() => String, { nullable: true }) wallet!: string | null;
  @Field(() => String, { nullable: true }) network!: string | null;
  @Field(() => String, { nullable: true }) asset!: string | null;
  @Field(() => String, { nullable: true }) email!: string | null;
  @Field(() => String, { nullable: true }) payrollId!: string | null;
  @Field(() => String, { nullable: true }) department!: string | null;
  @Field() recipientKind!: string;
  @Field() privacy!: string;
  @Field() payoutReady!: boolean;
  @Field() accountStatus!: string;
  @Field() duplicate!: boolean;
  @Field(() => String, { nullable: true }) error!: string | null;
}

@ObjectType()
export class TreasuryTransfer {
  @Field(() => ID) id!: string;
  @Field() clientId!: string;
  @Field() kind!: string;
  @Field() direction!: string;
  @Field() asset!: string;
  @Field() units!: string;
  @Field() state!: string;
  @Field() instructionHash!: string;
  @Field() sourceLabel!: string;
  @Field() destinationLabel!: string;
  @Field(() => String, { nullable: true }) recipientHandle!: string | null;
  @Field(() => String, { nullable: true }) recipientName!: string | null;
  @Field(() => String, { nullable: true }) network!: string | null;
  @Field(() => String, { nullable: true }) destinationAddress!: string | null;
  @Field(() => String, { nullable: true }) executionRoute!: string | null;
  @Field() maxFeeUnits!: string;
  @Field(() => String, { nullable: true }) feeUnits!: string | null;
  @Field(() => String, { nullable: true }) txHash!: string | null;
  @Field(() => String, { nullable: true }) note!: string | null;
  @Field(() => ID) createdBy!: string;
  @Field(() => Float) createdAt!: number;
  @Field(() => ID, { nullable: true }) decidedBy!: string | null;
  @Field(() => Float, { nullable: true }) decidedAt!: number | null;
  @Field(() => Float, { nullable: true }) completedAt!: number | null;
  @Field(() => String, { nullable: true }) failureReason!: string | null;
}

@ObjectType()
export class BusinessPayoutQuote {
  @Field() available!: boolean;
  @Field(() => String, { nullable: true }) unavailableReason!: string | null;
  @Field() network!: string;
  @Field() networkName!: string;
  @Field() asset!: string;
  @Field() destinationAddress!: string;
  @Field() routeType!: string;
  @Field() provider!: string;
  @Field() amountUnits!: string;
  @Field() feeUnits!: string;
  @Field() maxFeeUnits!: string;
  @Field() totalDebitUnits!: string;
  @Field() expectedOutUnits!: string;
  @Field(() => Int, { nullable: true }) estimatedSeconds!: number | null;
}

@ObjectType()
export class BusinessTreasury {
  @Field() asset!: string;
  @Field(() => Int) decimals!: number;
  @Field() availableUnits!: string;
  @Field() reservedUnits!: string;
  @Field(() => Int) pendingCount!: number;
  @Field() maxTransferUnits!: string;
  @Field() requiresApproval!: boolean;
  @Field() canFund!: boolean;
  @Field() canTransfer!: boolean;
  @Field() canApprove!: boolean;
  @Field(() => [TreasuryTransfer]) transfers!: TreasuryTransfer[];
}

@InputType()
export class PersonalContactInput {
  @Field(() => ID, { nullable: true }) id?: string | null;
  @Field() kind!: string;
  @Field() name!: string;
  @Field(() => String, { nullable: true }) tag?: string | null;
  @Field(() => String, { nullable: true }) wallet?: string | null;
  @Field(() => String, { nullable: true }) network?: string | null;
  @Field(() => String, { nullable: true }) asset?: string | null;
  @Field(() => String, { nullable: true }) note?: string | null;
}

@ObjectType()
export class PersonalContact {
  @Field(() => ID) id!: string;
  @Field() kind!: string;
  @Field() name!: string;
  @Field(() => String, { nullable: true }) handle!: string | null;
  @Field(() => String, { nullable: true }) wallet!: string | null;
  @Field(() => String, { nullable: true }) network!: string | null;
  @Field(() => String, { nullable: true }) asset!: string | null;
  @Field(() => String, { nullable: true }) note!: string | null;
  @Field() payoutReady!: boolean;
  @Field(() => Float) createdAt!: number;
  @Field(() => Float) updatedAt!: number;
}

@InputType()
export class BusinessContactInput {
  @Field(() => ID, { nullable: true }) id?: string | null;
  @Field() kind!: string;
  @Field(() => String, { nullable: true }) category?: string | null;
  @Field() name!: string;
  @Field(() => String, { nullable: true }) tag?: string | null;
  @Field(() => String, { nullable: true }) wallet?: string | null;
  @Field(() => String, { nullable: true }) network?: string | null;
  @Field(() => String, { nullable: true }) asset?: string | null;
  @Field(() => String, { nullable: true }) email?: string | null;
  @Field(() => String, { nullable: true }) department?: string | null;
  @Field(() => String, { nullable: true }) payrollId?: string | null;
  @Field(() => String, { nullable: true }) note?: string | null;
}

@ObjectType()
export class BusinessContact {
  @Field(() => ID) id!: string;
  @Field() kind!: string;
  @Field() category!: string;
  @Field() name!: string;
  @Field(() => String, { nullable: true }) handle!: string | null;
  @Field(() => String, { nullable: true }) wallet!: string | null;
  @Field(() => String, { nullable: true }) network!: string | null;
  @Field(() => String, { nullable: true }) asset!: string | null;
  @Field(() => String, { nullable: true }) email!: string | null;
  @Field(() => String, { nullable: true }) department!: string | null;
  @Field(() => String, { nullable: true }) payrollId!: string | null;
  @Field(() => String, { nullable: true }) note!: string | null;
  @Field() payoutReady!: boolean;
  @Field() inPayroll!: boolean;
  @Field(() => ID, { nullable: true }) sourcePersonalContactId!: string | null;
  @Field(() => Float) createdAt!: number;
  @Field(() => Float) updatedAt!: number;
}
