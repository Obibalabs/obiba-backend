import type { VerifiedCaller } from '@obiba/confidential';
import type {
  ConfidentialSavingsProvider,
  SavingsAccountDescriptor,
  SavingsBalance,
  SavingsContext,
  SavingsHistoryEntry,
  SavingsOperationHandle,
  SavingsOperationRequest,
  SavingsPayoutRecipient,
  SavingsPayoutRoute,
  SavingsProviderCapabilities,
  SavingsRecipientResolution,
} from '@obiba/intents';
import type { AppConfig } from '../../config';
import type { PrivateBalances } from '../private-balance.resolver';

export const STELLAR_SAVINGS_PROVIDER_ID = 'stellar-confidential';
export const STELLAR_SAVINGS_DEVICE_FLOW = 'stellar-personal-v1';
export const STELLAR_SAVINGS_TREASURY_FLOW = 'stellar-custody-shield-v1';
export const STELLAR_CONFIDENTIAL_PAYOUT_RAIL = 'shield_desk';
const STELLAR_DECIMALS = 7;

const CAPABILITIES: SavingsProviderCapabilities = {
  supportsDeposits: true,
  supportsPrivateTransfers: true,
  supportsWithdrawals: true,
  supportsViewingKeyCustody: true,
  supportsViewingKeyRecovery: true,
  requiresDeviceAuthorization: true,
  serverObservableBalance: false,
  serverObservableHistory: false,
  supportsReconciliation: true,
};

export class StellarSavingsProvider implements ConfidentialSavingsProvider {
  readonly id = STELLAR_SAVINGS_PROVIDER_ID;
  readonly chain = 'stellar';
  readonly maturity = 'production_ready' as const;
  readonly capabilities = CAPABILITIES;

  constructor(
    private readonly balances: PrivateBalances,
    private readonly config: Pick<AppConfig, 'PRIVATE_BALANCE_NETWORK' | 'PRIVATE_BALANCE_TOKEN'>,
  ) {}

  private caller(ctx: SavingsContext): VerifiedCaller {
    return { uid: ctx.uid, email: ctx.email, emailVerified: ctx.emailVerified, authTime: ctx.authTime };
  }

  private descriptor(
    status: SavingsAccountDescriptor['status'],
    ctx: SavingsContext,
    account: string | null,
    unavailableReason: string | null = null,
  ): SavingsAccountDescriptor {
    const business = ctx.scope === 'BUSINESS';
    return {
      providerId: this.id,
      accountRef: account,
      accountAddress: business ? null : account,
      status,
      scope: ctx.scope,
      chain: this.chain,
      network: this.config.PRIVATE_BALANCE_NETWORK ?? 'testnet',
      privacyMode: 'confidential',
      asset: {
        symbol: 'USDC',
        decimals: STELLAR_DECIMALS,
        contract: this.config.PRIVATE_BALANCE_TOKEN ?? null,
        issuer: null,
      },
      balanceSource: business ? 'CUSTODY' : 'DEVICE',
      balanceRole: business ? 'LEDGER_BACKING' : 'PRODUCT_BALANCE',
      custody: business ? 'SERVER_CUSTODY' : 'DEVICE_KEYS',
      maturity: this.maturity,
      deviceFlow: business ? STELLAR_SAVINGS_TREASURY_FLOW : STELLAR_SAVINGS_DEVICE_FLOW,
      addableUnits: null,
      supportedVerbs: business || status !== 'ACTIVE' ? [] : ['ADD', 'SEND', 'WITHDRAW'],
      unavailableReason,
    };
  }

  private async describeBusinessAccount(ctx: SavingsContext): Promise<SavingsAccountDescriptor> {
    const service = this.balances.service;
    if (!service) return this.descriptor('ABSENT', ctx, null, 'not_configured');
    if (!ctx.businessId) return this.descriptor('ABSENT', ctx, null, 'business_unknown');
    const ref = `treasury:${ctx.businessId}`;
    const state = await service.desk.inspectBusinessPrivacy(ctx.businessId).catch(() => null);
    if (!state) return this.descriptor('FAILED', ctx, ref, 'unreachable');
    if (!state.exists) return this.descriptor('ABSENT', ctx, null, 'business_unknown');
    return this.descriptor('ACTIVE', ctx, ref, null);
  }

  async describeAccount(ctx: SavingsContext): Promise<SavingsAccountDescriptor> {
    if (ctx.scope === 'BUSINESS') return this.describeBusinessAccount(ctx);
    const service = this.balances.service;
    if (!service) return this.descriptor('ABSENT', ctx, null, 'not_configured');
    const view = await service.personal.view(this.caller(ctx)).catch(() => null);
    if (!view) return this.descriptor('ABSENT', ctx, null, null);
    const status =
      view.state === 'active'
        ? 'ACTIVE'
        : view.state === 'awaiting_registration'
          ? 'NEEDS_DEVICE_SETUP'
          : view.state === 'failed'
            ? 'FAILED'
            : 'PROVISIONING';
    return this.descriptor(status, ctx, view.account, status === 'ACTIVE' ? null : view.state);
  }

  async readBalance(ctx: SavingsContext, account: SavingsAccountDescriptor): Promise<SavingsBalance> {
    const business = ctx.scope === 'BUSINESS';
    return {
      providerId: this.id,
      accountRef: account.accountRef,
      decimals: STELLAR_DECIMALS,
      availableUnits: null,
      pendingUnits: null,
      confirmedUnits: null,
      unshieldedUnits: null,
      source: business ? 'CUSTODY' : 'DEVICE',
      role: account.balanceRole,
      verifiedAt: null,
      stale: true,
      unavailableReason: business ? 'omnibus_custody' : 'device_only',
    };
  }

  async resolvePayoutRoute(ctx: SavingsContext, recipient: SavingsPayoutRecipient): Promise<SavingsPayoutRoute> {
    const route = (ready: boolean, unavailableReason: string | null, requiresRecipientSetup = false): SavingsPayoutRoute => ({
      providerId: this.id,
      reference: recipient.reference,
      recipientRef: ready ? 'personal:confidential' : null,
      rail: STELLAR_CONFIDENTIAL_PAYOUT_RAIL,
      ready,
      requiresRecipientSetup,
      unavailableReason,
    });
    const service = this.balances.service;
    if (!service) return route(false, 'not_configured');
    if (!recipient.uid) return route(false, 'recipient_unknown');
    const view = await service.personal
      .view({ uid: recipient.uid, email: null, emailVerified: false, authTime: ctx.authTime })
      .catch(() => null);
    if (!view) return route(false, 'recipient_setup', true);
    if (view.state === 'failed') return route(false, 'recipient_setup', true);
    if (view.state !== 'active') return route(false, 'recipient_setup', true);
    return route(true, null);
  }

  async readHistory(): Promise<SavingsHistoryEntry[]> {
    return [];
  }

  async resolveRecipient(ctx: SavingsContext, query: string): Promise<SavingsRecipientResolution> {
    const service = this.balances.service;
    const empty: SavingsRecipientResolution = {
      providerId: this.id,
      accountRef: null,
      handle: null,
      displayName: null,
      ready: false,
      unavailableReason: service ? null : 'not_configured',
    };
    if (!service) return empty;
    const found = await service.personal.recipient(this.caller(ctx), query).catch(() => null);
    if (!found) return empty;
    return {
      providerId: this.id,
      accountRef: found.account,
      handle: found.handle,
      displayName: found.displayName,
      ready: found.ready,
      unavailableReason: null,
    };
  }

  async prepareOperation(
    ctx: SavingsContext,
    account: SavingsAccountDescriptor,
    request: SavingsOperationRequest,
  ): Promise<SavingsOperationHandle> {
    return {
      providerId: this.id,
      operationId: request.requestKey,
      state: 'PREPARED',
      verb: request.verb,
      amountUnits: request.amountUnits,
      decimals: account.asset.decimals,
      requiresDeviceAuthorization: true,
      deviceFlow: STELLAR_SAVINGS_DEVICE_FLOW,
      txRef: null,
      explorerUrl: null,
    };
  }
}
