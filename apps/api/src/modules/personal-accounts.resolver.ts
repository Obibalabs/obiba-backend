import { Args, Context, Field, ID, InputType, Int, Mutation, ObjectType, Query, Resolver } from '@nestjs/graphql';
import { parseInvocation } from '@obiba/confidential';
import { appError } from '../errors';
import { InvocationInput } from '../graphql/types';
import { RateLimit } from '../security/decorators';
import { identityOf, type ObibaRequest } from '../security/request';
import { PersonalAccountsService, type PersonalAccountType } from './personal-accounts.service';

@ObjectType()
export class PersonalAccountBalance {
  @Field(() => String) networkUnits!: string;
  @Field() posted!: string;
  @Field() held!: string;
  @Field() available!: string;
  @Field() currency!: string;
  @Field(() => Int) decimals!: number;
  @Field() source!: string;
}

@ObjectType()
export class PersonalAccount {
  @Field(() => ID) id!: string;
  @Field() accountType!: string;
  @Field(() => Int) slot!: number;
  @Field() label!: string;
  @Field() status!: string;
  @Field() network!: string;
  @Field() networkName!: string;
  @Field() asset!: string;
  @Field(() => Int) assetDecimals!: number;
  @Field(() => String, { nullable: true }) walletAddress!: string | null;
  @Field(() => [String]) capabilities!: string[];
  @Field(() => PersonalAccountBalance, { nullable: true }) balance!: PersonalAccountBalance | null;
  @Field(() => String, { nullable: true }) deactivatedAt!: string | null;
  @Field(() => String, { nullable: true }) suspendedAt!: string | null;
  @Field(() => String, { nullable: true }) deletionRequestedAt!: string | null;
  @Field(() => String, { nullable: true }) archivedAt!: string | null;
  @Field(() => String, { nullable: true }) statusReason!: string | null;
  @Field() createdAt!: string;
}

@ObjectType()
export class PersonalAccountEvent {
  @Field(() => ID) id!: string;
  @Field(() => ID) accountId!: string;
  @Field() eventType!: string;
  @Field(() => String, { nullable: true }) fromStatus!: string | null;
  @Field(() => String, { nullable: true }) toStatus!: string | null;
  @Field(() => String, { nullable: true }) fromLabel!: string | null;
  @Field(() => String, { nullable: true }) toLabel!: string | null;
  @Field(() => String, { nullable: true }) reason!: string | null;
  @Field() createdAt!: string;
}

@ObjectType()
export class PersonalAccountDeletionBlockerView {
  @Field() code!: string;
  @Field() message!: string;
}

@ObjectType()
export class PersonalAccountDeletionCheck {
  @Field(() => ID) accountId!: string;
  @Field() eligible!: boolean;
  @Field() accountStatus!: string;
  @Field(() => [PersonalAccountDeletionBlockerView]) blockers!: PersonalAccountDeletionBlockerView[];
  @Field() balanceAvailable!: string;
  @Field() balanceHeld!: string;
  @Field(() => Int) pendingTransferCount!: number;
  @Field(() => Int) pendingDepositCount!: number;
  @Field(() => Int) pendingWithdrawalCount!: number;
  @Field(() => Int) pendingOpCount!: number;
  @Field(() => Int) otherActiveCount!: number;
}

@ObjectType()
export class PersonalAccountLimits {
  @Field(() => Int) maxConfidential!: number;
  @Field(() => Int) maxPublic!: number;
  @Field(() => Int) confidentialCount!: number;
  @Field(() => Int) publicCount!: number;
  @Field() canCreateConfidential!: boolean;
  @Field() canCreatePublic!: boolean;
}

@ObjectType()
export class PersonalAccountsSummary {
  @Field(() => [PersonalAccount]) accounts!: PersonalAccount[];
  @Field(() => PersonalAccountLimits) limits!: PersonalAccountLimits;
}

@ObjectType()
export class PersonalAccountTransaction {
  @Field(() => ID) id!: string;
  @Field(() => ID) accountId!: string;
  @Field() kind!: string;
  @Field() direction!: string;
  @Field() status!: string;
  @Field() amount!: string;
  @Field() currency!: string;
  @Field(() => Int) decimals!: number;
  @Field(() => String, { nullable: true }) counterparty!: string | null;
  @Field(() => String, { nullable: true }) txHash!: string | null;
  @Field(() => String, { nullable: true }) explorerUrl!: string | null;
  @Field(() => String, { nullable: true }) transferId!: string | null;
  @Field() createdAt!: string;
}

@ObjectType()
export class PersonalAccountTransfer {
  @Field(() => ID) transferId!: string;
  @Field(() => ID) sourceAccountId!: string;
  @Field(() => String, { nullable: true }) sourceLabel!: string | null;
  @Field(() => ID) destinationAccountId!: string;
  @Field(() => String, { nullable: true }) destinationLabel!: string | null;
  @Field() asset!: string;
  @Field() amount!: string;
  @Field(() => Int) sourceDecimals!: number;
  @Field(() => String, { nullable: true }) destinationAmount!: string | null;
  @Field(() => Int) destinationDecimals!: number;
  @Field() feeAmount!: string;
  @Field() sourceNetwork!: string;
  @Field() destinationNetwork!: string;
  @Field() direction!: string;
  @Field() executionMethod!: string;
  @Field() status!: string;
  @Field(() => String, { nullable: true }) providerRef!: string | null;
  @Field(() => String, { nullable: true }) sourceTxHash!: string | null;
  @Field(() => String, { nullable: true }) destinationTxHash!: string | null;
  @Field(() => String, { nullable: true }) shieldingTxHash!: string | null;
  @Field(() => String, { nullable: true }) journalId!: string | null;
  @Field() disclosureAccepted!: boolean;
  @Field(() => String, { nullable: true }) errorCode!: string | null;
  @Field(() => String, { nullable: true }) errorMessage!: string | null;
  @Field() createdAt!: string;
  @Field() updatedAt!: string;
  @Field(() => String, { nullable: true }) completedAt!: string | null;
}

@ObjectType()
export class PersonalAccountDetail {
  @Field(() => PersonalAccount) account!: PersonalAccount;
  @Field(() => [PersonalAccountTransaction]) transactions!: PersonalAccountTransaction[];
  @Field(() => [PersonalAccountTransfer]) transfers!: PersonalAccountTransfer[];
}

@ObjectType()
export class PersonalTransferQuote {
  @Field(() => ID) sourceAccountId!: string;
  @Field(() => ID) destinationAccountId!: string;
  @Field() direction!: string;
  @Field() executionMethod!: string;
  @Field() supported!: boolean;
  @Field(() => String, { nullable: true }) unavailableReason!: string | null;
  @Field() asset!: string;
  @Field() amount!: string;
  @Field(() => Int) sourceDecimals!: number;
  @Field(() => String, { nullable: true }) estimatedDestinationAmount!: string | null;
  @Field(() => Int) destinationDecimals!: number;
  @Field() feeAmount!: string;
  @Field() sourceNetwork!: string;
  @Field() destinationNetwork!: string;
  @Field(() => String, { nullable: true }) availableBalance!: string | null;
  @Field() sufficientBalance!: boolean;
  @Field() requiresDisclosure!: boolean;
  @Field(() => String, { nullable: true }) disclosureText!: string | null;
  @Field(() => String, { nullable: true }) withdrawDestination!: string | null;
}

@ObjectType()
export class PersonalUnifiedTransaction {
  @Field(() => ID) id!: string;
  @Field(() => ID) accountId!: string;
  @Field() accountLabel!: string;
  @Field() accountType!: string;
  @Field(() => ID, { nullable: true }) counterpartyAccountId!: string | null;
  @Field(() => String, { nullable: true }) counterpartyAccountLabel!: string | null;
  @Field(() => String, { nullable: true }) counterpartyLabel!: string | null;
  @Field() kind!: string;
  @Field() direction!: string;
  @Field() status!: string;
  @Field() amount!: string;
  @Field() feeAmount!: string;
  @Field() asset!: string;
  @Field(() => Int) decimals!: number;
  @Field() network!: string;
  @Field(() => String, { nullable: true }) txHash!: string | null;
  @Field(() => String, { nullable: true }) explorerUrl!: string | null;
  @Field(() => ID, { nullable: true }) transferId!: string | null;
  @Field(() => String, { nullable: true }) errorMessage!: string | null;
  @Field() createdAt!: string;
  @Field(() => String, { nullable: true }) completedAt!: string | null;
}

@ObjectType()
export class PersonalUnifiedOverview {
  @Field(() => [PersonalAccount]) accounts!: PersonalAccount[];
  @Field(() => PersonalAccountLimits) limits!: PersonalAccountLimits;
  @Field(() => [PersonalUnifiedTransaction]) transactions!: PersonalUnifiedTransaction[];
  @Field() hasMore!: boolean;
  @Field(() => String, { nullable: true }) nextCursor!: string | null;
}

@InputType()
export class CreatePersonalAccountInput {
  @Field() accountType!: string;
  @Field(() => String, { nullable: true }) label?: string | null;
}

@InputType()
export class RenamePersonalAccountInput {
  @Field(() => ID) accountId!: string;
  @Field() label!: string;
}

@InputType()
export class DeactivatePersonalAccountInput {
  @Field(() => ID) accountId!: string;
  @Field(() => ID, { nullable: true }) activeAccountId?: string | null;
}

@InputType()
export class RequestPersonalAccountDeletionInput {
  @Field(() => ID) accountId!: string;
  @Field() confirmationText!: string;
  @Field(() => ID, { nullable: true }) activeAccountId?: string | null;
  @Field({ defaultValue: true }) finalizeImmediately?: boolean;
}

@InputType()
export class QuotePersonalTransferInput {
  @Field(() => ID) sourceAccountId!: string;
  @Field(() => ID) destinationAccountId!: string;
  @Field() amount!: string;
}

@InputType()
export class InitiatePersonalTransferInput {
  @Field(() => ID) sourceAccountId!: string;
  @Field(() => ID) destinationAccountId!: string;
  @Field() amount!: string;
  @Field({ defaultValue: false }) disclosureAccepted?: boolean;
  @Field(() => String, { nullable: true }) clientRequestId?: string | null;
  @Field(() => InvocationInput, { nullable: true }) withdrawInvocation?: InvocationInput | null;
}

@Resolver()
export class PersonalAccountsResolver {
  constructor(private readonly service: PersonalAccountsService) {}

  @Query(() => PersonalAccountsSummary)
  @RateLimit('personal_overview')
  async personalAccounts(
    @Context('req') req: ObibaRequest,
    @Args('includeArchived', { type: () => Boolean, defaultValue: false }) includeArchived: boolean,
  ): Promise<PersonalAccountsSummary> {
    const { uid } = identityOf(req);
    return this.service.listAccounts(uid, includeArchived);
  }

  @Query(() => PersonalUnifiedOverview)
  @RateLimit('personal_overview')
  async personalUnifiedOverview(
    @Context('req') req: ObibaRequest,
    @Args('first', { type: () => Int, defaultValue: 25 }) first: number,
    @Args('cursor', { type: () => String, nullable: true }) cursor: string | null,
  ): Promise<PersonalUnifiedOverview> {
    const { uid } = identityOf(req);
    return this.service.unifiedOverview(uid, first, cursor ?? null);
  }

  @Query(() => PersonalAccountDetail)
  @RateLimit('personal_overview')
  async personalAccount(
    @Context('req') req: ObibaRequest,
    @Args('accountId', { type: () => ID }) accountId: string,
    @Args('first', { type: () => Int, defaultValue: 20 }) first: number,
    @Args('before', { type: () => String, nullable: true }) before: string | null,
  ): Promise<PersonalAccountDetail> {
    const { uid } = identityOf(req);
    return this.service.accountDetails(uid, accountId, first, before ?? null);
  }

  @Query(() => PersonalAccountDeletionCheck)
  async personalAccountDeletionCheck(
    @Context('req') req: ObibaRequest,
    @Args('accountId', { type: () => ID }) accountId: string,
    @Args('activeAccountId', { type: () => ID, nullable: true }) activeAccountId: string | null,
  ): Promise<PersonalAccountDeletionCheck> {
    const { uid } = identityOf(req);
    return this.service.checkDeletionEligibility(uid, accountId, activeAccountId ?? null);
  }

  @Query(() => [PersonalAccountEvent])
  async personalAccountEvents(
    @Context('req') req: ObibaRequest,
    @Args('accountId', { type: () => ID }) accountId: string,
  ): Promise<PersonalAccountEvent[]> {
    const { uid } = identityOf(req);
    return this.service.accountEvents(uid, accountId);
  }

  @Query(() => [PersonalAccountTransfer])
  async personalAccountTransfers(
    @Context('req') req: ObibaRequest,
    @Args('accountId', { type: () => ID, nullable: true }) accountId: string | null,
    @Args('first', { type: () => Int, defaultValue: 25 }) first: number,
  ): Promise<PersonalAccountTransfer[]> {
    const { uid } = identityOf(req);
    return this.service.listTransfers(uid, accountId ?? null, first);
  }

  @Query(() => PersonalAccountTransfer, { nullable: true })
  async personalAccountTransfer(
    @Context('req') req: ObibaRequest,
    @Args('transferId', { type: () => ID }) transferId: string,
  ): Promise<PersonalAccountTransfer | null> {
    const { uid } = identityOf(req);
    return this.service.getTransfer(uid, transferId);
  }

  @Mutation(() => PersonalAccount)
  @RateLimit('profile')
  async createPersonalAccount(
    @Context('req') req: ObibaRequest,
    @Args('input') input: CreatePersonalAccountInput,
  ): Promise<PersonalAccount> {
    const { uid } = identityOf(req);
    return this.service.createAccount(uid, { accountType: input.accountType as PersonalAccountType, label: input.label }, req.requestId);
  }

  @Mutation(() => PersonalAccount)
  @RateLimit('profile')
  async renamePersonalAccount(
    @Context('req') req: ObibaRequest,
    @Args('input') input: RenamePersonalAccountInput,
  ): Promise<PersonalAccount> {
    const { uid } = identityOf(req);
    return this.service.renameAccount(uid, input.accountId, input.label, req.requestId);
  }

  @Mutation(() => PersonalAccount)
  @RateLimit('profile')
  async deactivatePersonalAccount(
    @Context('req') req: ObibaRequest,
    @Args('input') input: DeactivatePersonalAccountInput,
  ): Promise<PersonalAccount> {
    const { uid } = identityOf(req);
    return this.service.deactivateAccount(uid, input.accountId, input.activeAccountId ?? null, req.requestId);
  }

  @Mutation(() => PersonalAccount)
  @RateLimit('profile')
  async reactivatePersonalAccount(
    @Context('req') req: ObibaRequest,
    @Args('accountId', { type: () => ID }) accountId: string,
  ): Promise<PersonalAccount> {
    const { uid } = identityOf(req);
    return this.service.reactivateAccount(uid, accountId, req.requestId);
  }

  @Mutation(() => PersonalAccount)
  @RateLimit('profile')
  async requestPersonalAccountDeletion(
    @Context('req') req: ObibaRequest,
    @Args('input') input: RequestPersonalAccountDeletionInput,
  ): Promise<PersonalAccount> {
    const { uid } = identityOf(req);
    return this.service.requestAccountDeletion(uid, input, req.requestId);
  }

  @Mutation(() => PersonalAccount)
  @RateLimit('profile')
  async completePersonalAccountDeletion(
    @Context('req') req: ObibaRequest,
    @Args('accountId', { type: () => ID }) accountId: string,
  ): Promise<PersonalAccount> {
    const { uid } = identityOf(req);
    return this.service.completeAccountDeletion(uid, accountId, req.requestId);
  }

  @Mutation(() => PersonalAccount)
  @RateLimit('profile')
  async cancelPersonalAccountDeletion(
    @Context('req') req: ObibaRequest,
    @Args('accountId', { type: () => ID }) accountId: string,
  ): Promise<PersonalAccount> {
    const { uid } = identityOf(req);
    return this.service.cancelAccountDeletion(uid, accountId, req.requestId);
  }

  @Mutation(() => PersonalTransferQuote)
  @RateLimit('quote')
  async quotePersonalAccountTransfer(
    @Context('req') req: ObibaRequest,
    @Args('input') input: QuotePersonalTransferInput,
  ): Promise<PersonalTransferQuote> {
    const { uid } = identityOf(req);
    return this.service.quoteTransfer(uid, input);
  }

  @Mutation(() => PersonalAccountTransfer)
  @RateLimit('money', 'money_daily')
  async initiatePersonalAccountTransfer(
    @Context('req') req: ObibaRequest,
    @Args('input') input: InitiatePersonalTransferInput,
  ): Promise<PersonalAccountTransfer> {
    const id = identityOf(req);
    let withdrawInvocation = null;
    if (input.withdrawInvocation) {
      try {
        withdrawInvocation = parseInvocation({
          contract: input.withdrawInvocation.contract,
          fn: input.withdrawInvocation.fn,
          args: input.withdrawInvocation.args,
          auth: input.withdrawInvocation.auth,
        });
      } catch {
        throw appError('BAD_INPUT', 'withdrawInvocation');
      }
    }
    return this.service.initiateTransfer(
      id.uid,
      { ...input, withdrawInvocation },
      req.requestId,
      { uid: id.uid, email: id.email, emailVerified: id.emailVerified, authTime: id.authTime },
    );
  }

  @Mutation(() => PersonalAccountTransfer)
  @RateLimit('quote')
  async retryPersonalAccountTransfer(
    @Context('req') req: ObibaRequest,
    @Args('transferId', { type: () => ID }) transferId: string,
  ): Promise<PersonalAccountTransfer> {
    const { uid } = identityOf(req);
    return this.service.retryTransfer(uid, transferId);
  }
}
