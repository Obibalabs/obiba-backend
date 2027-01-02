import { type DynamicModule, Logger, Module, type Provider } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { GraphQLModule } from '@nestjs/graphql';
import { initializeApp } from 'firebase-admin/app';
import Redis from 'ioredis';
import { LoggerModule } from 'nestjs-pino';
import { createPool } from '@obiba/db';
import { APP_CONFIG, type AppConfig } from './config';
import { loadPersistedOperations, yogaConfig } from './graphql/yoga';
import { HealthController } from './health.controller';
import { AuditService } from './infra/audit';
import { FeeEngine } from './infra/fees';
import { GuardianClient, HttpGuardianClient } from './infra/guardian-client';
import { InfraLifecycle } from './infra/lifecycle';
import { InvoiceSigner, KmsInvoiceSigner, LocalInvoiceSigner } from './infra/invoice-signer';
import { NearChain, RpcNearChain } from './infra/near-chain';
import { PG_POOL, REDIS } from './infra/tokens';
import { loggerParams } from './logging';
import { RealtimeHub } from './infra/realtime';
import { FxRates, HttpFxRates } from './infra/fx';
import { AccountResolver } from './modules/account.resolver';
import { ActivityResolver } from './modules/activity.resolver';
import { EventsResolver } from './modules/events.resolver';
import { LookupResolver } from './modules/lookup.resolver';
import { PasskeysResolver } from './modules/passkeys.resolver';
import { DeviceCancelResolver } from './modules/device-cancel.resolver';
import { RecoveryResolver } from './modules/recovery.resolver';
import { SignUpResolver } from './modules/signup.resolver';
import { SupportResolver } from './modules/support.resolver';
import { HumanCheck } from './security/human-check';
import { SigningResolver } from './modules/signing.resolver';
import { WithdrawalsResolver } from './modules/withdrawals.resolver';
import { WithdrawalOrdersResolver } from './modules/withdrawal-orders.resolver';
import { WithdrawalOrders } from './modules/withdrawal-orders.service';
import { InvoicesResolver } from './modules/invoices.resolver';
import { CommerceResolver } from './modules/commerce.resolver';
import { PersonalMoneyResolver } from './modules/personal-money.resolver';
import { PaymentsResolver } from './modules/payments.resolver';
import { MoneyRequestsResolver } from './modules/money-requests.resolver';
import { SandboxResolver } from './modules/sandbox.resolver';
import { DepositsResolver, ONECLICK } from './modules/deposits.resolver';
import { OneClickClient } from '@obiba/intents';
import { EmailActionsResolver } from './modules/email-actions.resolver';
import { EmailWebhookController } from './modules/email-webhook.controller';
import { PhoneCheckResolver } from './modules/phone-check.resolver';
import { PhoneCheck } from './security/phone-check';
import { OtpProvider, SasuSyncOtp, otpMessage } from './security/sms-otp';
import { SmsWebhookController } from './modules/sms-webhook.controller';
import { KnownClients } from './security/known-clients';
import { AuthGuard } from './security/auth.guard';
import { IdempotencyService } from './security/idempotency';
import { FIREBASE_APP, FirebaseIdTokenVerifier, IdTokenVerifier } from './security/identity';
import { RateLimitGuard, RateLimitService } from './security/rate-limit';
import { KillSwitchGuard } from './security/kill-switch';
import { Approvals } from './security/approvals';
import { RecoveryPasskeys } from './security/recovery-passkey';
import { WebAuthnService } from './security/webauthn';
import { PASSPHRASES, openBusinessService, openPersonalService, signerAccounts } from '@obiba/confidential';
import { PRIVATE_BALANCES } from './infra/tokens';
import { PrivateBalanceResolver, PrivateBalances } from './modules/private-balance.resolver';
import { RecoveryVaultResolver } from './modules/recovery-vault.resolver';
import { FundingGuard } from './security/funding';
import { PayrollResolver } from './modules/payroll.resolver';
import { PersonalAccountsResolver } from './modules/personal-accounts.resolver';
import { PersonalAccountsService } from './modules/personal-accounts.service';
import { DEPOSIT_ROUTES, ReceiveResolver, buildDepositRoutes } from './modules/receive.resolver';
import { BusinessPrivacyResolver } from './modules/business-privacy.resolver';
import { BusinessPrivacyService } from './modules/business-privacy.service';
import { StarknetBackendService } from './modules/starknet.service';
import { SavingsPasskeyResolver } from './modules/savings-passkey.resolver';
import { StarknetResolver } from './modules/starknet.resolver';
import { NetworkDrawsResolver } from './modules/network-draws.resolver';
import { SavingsProviders, SavingsResolver } from './modules/savings.resolver';
import { ConfidentialPayoutRouting } from './modules/savings/routing';
import { FinancialProofsResolver } from './modules/financial-proofs.resolver';
import { StatementsResolver } from './modules/statements.resolver';
import { RecordAccessResolver } from './modules/record-access.resolver';
import { RecordAccess } from './modules/record-access/service';
import { CredentialIssuer } from './modules/financial-proofs/credential';
import { SalaryEvidence } from './modules/financial-proofs/evidence';
import { FinancialProofs } from './modules/financial-proofs/service';
import { OffRampSimulationResolver } from './modules/offramp-simulation.resolver';

export interface AppOptions {
  logDestination?: NodeJS.WritableStream;
}

@Module({})
export class AppModule {
  static create(config: AppConfig, options: AppOptions = {}): DynamicModule {
    const operations = loadPersistedOperations(config.PERSISTED_OPERATIONS_FILE);
    const confidentialRouting = new ConfidentialPayoutRouting();
    const providers: Provider[] = [
      { provide: APP_CONFIG, useValue: config },
      { provide: ConfidentialPayoutRouting, useValue: confidentialRouting },
      {
        provide: PG_POOL,
        useFactory: () =>
          createPool({ connectionString: config.DATABASE_URL }, () => new Logger('Database').warn('idle database connection dropped; the pool will reconnect')),
      },
      {
        provide: REDIS,
        useFactory: () => {
          const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 1, enableOfflineQueue: false, connectTimeout: 5_000, commandTimeout: 2_000 });
          redis.on('error', () => new Logger('Redis').warn('redis connection error; dependent operations fail closed'));
          return redis;
        },
      },
      { provide: FIREBASE_APP, useFactory: () => initializeApp({ projectId: config.IDP_PROJECT_ID }, `obiba-${process.pid}-${Date.now()}`) },
      { provide: IdTokenVerifier, useClass: FirebaseIdTokenVerifier },
      { provide: OtpProvider, useFactory: () => new SasuSyncOtp(config.SASUSYNC_BASE_URL, config.SASUSYNC_API_KEY, config.SASUSYNC_SENDER_ID, otpMessage(config.APP_ORIGIN ?? 'https://app.obibajk.com')) },
      PhoneCheck,
      PhoneCheckResolver,
      { provide: InvoiceSigner, useClass: config.INVOICE_SIGNER === 'kms' ? KmsInvoiceSigner : LocalInvoiceSigner },
      { provide: NearChain, useClass: RpcNearChain },
      { provide: GuardianClient, useClass: HttpGuardianClient },
      { provide: ONECLICK, useFactory: () => new OneClickClient(config.ONECLICK_BASE_URL, config.ONECLICK_API_KEY) },
      AuditService,
      FeeEngine,
      InfraLifecycle,
      IdempotencyService,
      RateLimitService,
      { provide: APP_GUARD, useClass: AuthGuard },
      { provide: APP_GUARD, useClass: RateLimitGuard },
      { provide: APP_GUARD, useClass: KillSwitchGuard },
      { provide: APP_GUARD, useClass: FundingGuard },
      RecoveryVaultResolver,
      AccountResolver,
      { provide: DEPOSIT_ROUTES, useFactory: () => buildDepositRoutes(config) },
      ReceiveResolver,
      PersonalAccountsService,
      PersonalAccountsResolver,
      BusinessPrivacyService,
      BusinessPrivacyResolver,
      OffRampSimulationResolver,
      PaymentsResolver,
      MoneyRequestsResolver,
      InvoicesResolver,
      CommerceResolver,
      PersonalMoneyResolver,
      SandboxResolver,
      DepositsResolver,
      ActivityResolver,
      LookupResolver,
      WithdrawalsResolver,
      RecoveryResolver,
      PasskeysResolver,
      DeviceCancelResolver,
      WebAuthnService,
      Approvals,
      RecoveryPasskeys,
      SupportResolver,
      SignUpResolver,
      EmailActionsResolver,
      KnownClients,
      HumanCheck,
      SigningResolver,
      RealtimeHub,
      { provide: FxRates, useClass: HttpFxRates },
      EventsResolver,
      {
        provide: PRIVATE_BALANCES,
        useFactory: () =>
          new PrivateBalances(
            config.PRIVATE_BALANCE_DATABASE_URL
              ? openPersonalService({
                  databaseUrl: config.PRIVATE_BALANCE_DATABASE_URL,
                  bridgeDatabaseUrl: config.PRIVATE_BALANCE_BRIDGE_DATABASE_URL!,
                  rpcUrl: config.PRIVATE_BALANCE_RPC_URL!,
                  passphrase: PASSPHRASES[config.PRIVATE_BALANCE_NETWORK!],
                  token: config.PRIVATE_BALANCE_TOKEN!,
                  auditor: config.PRIVATE_BALANCE_AUDITOR!,
                  groupId: config.PRIVATE_BALANCE_GROUP!,
                  viewAccount: config.PRIVATE_BALANCE_VIEW_ACCOUNT!,
                  appOrigin: config.APP_ORIGIN ?? 'https://app.obibajk.com',
                  confidentialRoutes: (request) => confidentialRouting.resolve(request),
                })
              : null,
            config.TREASURY_CONTRACT
              ? openBusinessService({
                  databaseUrl: config.BUSINESS_DATABASE_URL!,
                  bridgeDatabaseUrl: config.BUSINESS_BRIDGE_DATABASE_URL!,
                  appOrigin: config.APP_ORIGIN ?? 'https://app.obibajk.com',
                  near: {
                    networkId: config.NEAR_NETWORK,
                    treasury: config.TREASURY_CONTRACT,
                    token: config.TREASURY_TOKEN!,
                    accounts: signerAccounts(config.TREASURY_SIGNER_URL!, config.TREASURY_SIGNER_READ_TOKEN!),
                  },
                })
              : null,
          ),
      },
      PrivateBalanceResolver,
      PayrollResolver,
      SalaryEvidence,
      CredentialIssuer,
      FinancialProofs,
      FinancialProofsResolver,
      StatementsResolver,
      RecordAccess,
      RecordAccessResolver,
      StarknetBackendService,
      SavingsPasskeyResolver,
      StarknetResolver,
      NetworkDrawsResolver,
      SavingsProviders,
      SavingsResolver,
      WithdrawalOrders,
      WithdrawalOrdersResolver,
    ];
    return {
      module: AppModule,
      imports: [LoggerModule.forRoot(loggerParams(config, options.logDestination)), GraphQLModule.forRoot(yogaConfig(config, operations))],
      controllers: [HealthController, EmailWebhookController, SmsWebhookController],
      providers,
    };
  }
}
