import 'reflect-metadata';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { GraphQLSchemaBuilderModule, GraphQLSchemaFactory } from '@nestjs/graphql';
import { lexicographicSortSchema, printSchema } from 'graphql';
import { AccountResolver } from '../src/modules/account.resolver';
import { CommerceResolver } from '../src/modules/commerce.resolver';
import { ActivityResolver } from '../src/modules/activity.resolver';
import { DepositsResolver } from '../src/modules/deposits.resolver';
import { EmailActionsResolver } from '../src/modules/email-actions.resolver';
import { EventsResolver } from '../src/modules/events.resolver';
import { InvoicesResolver } from '../src/modules/invoices.resolver';
import { LookupResolver } from '../src/modules/lookup.resolver';
import { MoneyRequestsResolver } from '../src/modules/money-requests.resolver';
import { PasskeysResolver } from '../src/modules/passkeys.resolver';
import { DeviceCancelResolver } from '../src/modules/device-cancel.resolver';
import { PaymentsResolver } from '../src/modules/payments.resolver';
import { PhoneCheckResolver } from '../src/modules/phone-check.resolver';
import { RecoveryResolver } from '../src/modules/recovery.resolver';
import { RecoveryVaultResolver } from '../src/modules/recovery-vault.resolver';
import { SignUpResolver } from '../src/modules/signup.resolver';
import { SupportResolver } from '../src/modules/support.resolver';
import { SandboxResolver } from '../src/modules/sandbox.resolver';
import { SigningResolver } from '../src/modules/signing.resolver';
import { WithdrawalsResolver } from '../src/modules/withdrawals.resolver';
import { BusinessPrivacyResolver } from '../src/modules/business-privacy.resolver';
import { NetworkDrawsResolver } from '../src/modules/network-draws.resolver';
import { OffRampSimulationResolver } from '../src/modules/offramp-simulation.resolver';
import { PayrollResolver } from '../src/modules/payroll.resolver';
import { PersonalAccountsResolver } from '../src/modules/personal-accounts.resolver';
import { PersonalMoneyResolver } from '../src/modules/personal-money.resolver';
import { PrivateBalanceResolver } from '../src/modules/private-balance.resolver';
import { ReceiveResolver } from '../src/modules/receive.resolver';
import { SavingsResolver } from '../src/modules/savings.resolver';
import { WithdrawalOrdersResolver } from '../src/modules/withdrawal-orders.resolver';
import { SavingsPasskeyResolver } from '../src/modules/savings-passkey.resolver';
import { FinancialProofsResolver } from '../src/modules/financial-proofs.resolver';
import { RecordAccessResolver } from '../src/modules/record-access.resolver';
import { StatementsResolver } from '../src/modules/statements.resolver';
import { StarknetResolver } from '../src/modules/starknet.resolver';

const SCHEMA_FILE = join(__dirname, '..', 'schema.graphql');

const RESOLVERS = [
  FinancialProofsResolver,
  RecoveryVaultResolver,
  StatementsResolver,
  RecordAccessResolver,
  AccountResolver,
  ActivityResolver,
  CommerceResolver,
  DepositsResolver,
  EmailActionsResolver,
  EventsResolver,
  InvoicesResolver,
  LookupResolver,
  MoneyRequestsResolver,
  PasskeysResolver,
  DeviceCancelResolver,
  PaymentsResolver,
  PhoneCheckResolver,
  RecoveryResolver,
  SupportResolver,
  SignUpResolver,
  SandboxResolver,
  SigningResolver,
  WithdrawalsResolver,
  BusinessPrivacyResolver,
  NetworkDrawsResolver,
  OffRampSimulationResolver,
  PayrollResolver,
  PersonalAccountsResolver,
  PersonalMoneyResolver,
  PrivateBalanceResolver,
  ReceiveResolver,
  SavingsResolver,
  WithdrawalOrdersResolver,
  SavingsPasskeyResolver,
  StarknetResolver,
];

async function buildSdl(): Promise<string> {
  const app = await NestFactory.create(GraphQLSchemaBuilderModule, { logger: false });
  await app.init();
  const schema = await app.get(GraphQLSchemaFactory).create(RESOLVERS);
  await app.close();
  return `${printSchema(lexicographicSortSchema(schema))}\n`;
}

it('keeps the published GraphQL schema in step with the resolvers', async () => {
  const sdl = await buildSdl();
  if (process.env.OBIBA_WRITE_SCHEMA === '1' || !existsSync(SCHEMA_FILE)) writeFileSync(SCHEMA_FILE, sdl);
  expect(readFileSync(SCHEMA_FILE, 'utf8')).toBe(sdl);
});

test('every service a resolver asks for can be injected', () => {
  const missing = RESOLVERS.flatMap((resolver) => {
    const types: unknown[] = Reflect.getMetadata('design:paramtypes', resolver) ?? [];
    const named: Array<{ index: number }> = Reflect.getMetadata('self:paramtypes', resolver) ?? [];
    return types.flatMap((type, index) => (type === Object && !named.some((n) => n.index === index) ? [`${resolver.name}:${index}`] : []));
  });
  expect(missing).toEqual([]);
});
