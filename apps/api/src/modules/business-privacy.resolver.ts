import { Args, Context, Field, ID, InputType, Int, Mutation, ObjectType, Query, Resolver } from '@nestjs/graphql';
import { RateLimit, RequireFreshSession } from '../security/decorators';
import { identityOf, type ObibaRequest } from '../security/request';
import {
  BusinessPrivacyService,
  type BusinessPrivacyFundHandling,
  type BusinessPrivacyMode,
} from './business-privacy.service';

@ObjectType()
export class BusinessPrivacyBlockerView {
  @Field() code!: string;
  @Field() message!: string;
}

@ObjectType()
export class BusinessPrivacyTransitionView {
  @Field(() => ID) transitionId!: string;
  @Field(() => ID) businessId!: string;
  @Field() requestedBy!: string;
  @Field() fromMode!: string;
  @Field() toMode!: string;
  @Field() status!: string;
  @Field() fundHandling!: string;
  @Field() disclosureAccepted!: boolean;
  @Field() existingPublicBalance!: string;
  @Field() existingConfidentialBalance!: string;
  @Field(() => String, { nullable: true }) confidentialAccountRef!: string | null;
  @Field(() => String, { nullable: true }) settlementTxHash!: string | null;
  @Field(() => String, { nullable: true }) shieldingTxHash!: string | null;
  @Field(() => String, { nullable: true }) verifiedAt!: string | null;
  @Field(() => String, { nullable: true }) failureCode!: string | null;
  @Field(() => String, { nullable: true }) failureReason!: string | null;
  @Field() createdAt!: string;
  @Field() updatedAt!: string;
  @Field(() => String, { nullable: true }) completedAt!: string | null;
}

@ObjectType()
export class BusinessPrivacyPreflightView {
  @Field() targetMode!: string;
  @Field() supported!: boolean;
  @Field() canProceed!: boolean;
  @Field() requiresDisclosure!: boolean;
  @Field(() => String, { nullable: true }) disclosureText!: string | null;
  @Field() requiresFundMigration!: boolean;
  @Field() supportsAutomaticMigration!: boolean;
  @Field() existingPublicBalance!: string;
  @Field() existingConfidentialBalance!: string;
  @Field(() => Int) pendingPayrollRuns!: number;
  @Field(() => Int) pendingTreasuryTransfers!: number;
  @Field(() => Int) openPaymentLinks!: number;
  @Field(() => [BusinessPrivacyBlockerView]) blockers!: BusinessPrivacyBlockerView[];
}

@ObjectType()
export class BusinessPrivacyStatusView {
  @Field(() => ID) businessId!: string;
  @Field() privacyMode!: string;
  @Field(() => String, { nullable: true }) confidentialAccountRef!: string | null;
  @Field() canSwitch!: boolean;
  @Field() confidentialRailReady!: boolean;
  @Field(() => BusinessPrivacyTransitionView, { nullable: true }) activeTransition!: BusinessPrivacyTransitionView | null;
  @Field(() => BusinessPrivacyPreflightView) preflight!: BusinessPrivacyPreflightView;
  @Field(() => [BusinessPrivacyTransitionView]) transitions!: BusinessPrivacyTransitionView[];
}

@InputType()
export class RequestBusinessPrivacyTransitionInput {
  @Field(() => ID) businessId!: string;
  @Field() targetMode!: string;
  @Field(() => String, { nullable: true }) fundHandling?: string | null;
  @Field({ defaultValue: false }) disclosureAccepted?: boolean;
  @Field(() => String, { nullable: true }) clientRequestId?: string | null;
}

@Resolver()
export class BusinessPrivacyResolver {
  constructor(private readonly service: BusinessPrivacyService) {}

  @Query(() => BusinessPrivacyStatusView)
  @RateLimit('business_privacy_read')
  async businessPrivacyStatus(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
  ): Promise<BusinessPrivacyStatusView> {
    const { uid } = identityOf(req);
    return this.service.getStatus(uid, businessId);
  }

  @Mutation(() => BusinessPrivacyTransitionView)
  @RequireFreshSession()
  @RateLimit('business_privacy_switch')
  async requestBusinessPrivacyTransition(
    @Context('req') req: ObibaRequest,
    @Args('input') input: RequestBusinessPrivacyTransitionInput,
  ): Promise<BusinessPrivacyTransitionView> {
    const id = identityOf(req);
    return this.service.requestTransition(
      { uid: id.uid, email: id.email ?? null, emailVerified: id.emailVerified, authTime: id.authTime },
      {
        businessId: input.businessId,
        targetMode: input.targetMode as BusinessPrivacyMode,
        fundHandling: (input.fundHandling ?? null) as BusinessPrivacyFundHandling | null,
        disclosureAccepted: Boolean(input.disclosureAccepted),
        clientRequestId: input.clientRequestId ?? null,
      },
      req.requestId,
    );
  }

  @Mutation(() => BusinessPrivacyTransitionView)
  @RequireFreshSession()
  @RateLimit('business_privacy_switch')
  async retryBusinessPrivacyTransition(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('transitionId', { type: () => ID }) transitionId: string,
  ): Promise<BusinessPrivacyTransitionView> {
    const id = identityOf(req);
    return this.service.retryTransition(
      { uid: id.uid, email: id.email ?? null, emailVerified: id.emailVerified, authTime: id.authTime },
      businessId,
      transitionId,
      req.requestId,
    );
  }

  @Mutation(() => BusinessPrivacyTransitionView)
  @RequireFreshSession()
  @RateLimit('business_privacy_switch')
  async cancelBusinessPrivacyTransition(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('transitionId', { type: () => ID }) transitionId: string,
  ): Promise<BusinessPrivacyTransitionView> {
    const id = identityOf(req);
    return this.service.cancelTransition(
      { uid: id.uid, email: id.email ?? null, emailVerified: id.emailVerified, authTime: id.authTime },
      businessId,
      transitionId,
      req.requestId,
    );
  }
}
