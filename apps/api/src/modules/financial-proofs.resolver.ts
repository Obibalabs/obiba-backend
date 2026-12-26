import { Args, Context, Field, ID, InputType, Int, Mutation, ObjectType, Query, Resolver } from '@nestjs/graphql';
import { PaymentApproval } from '../graphql/types';
import { AllowUnverified, Public, RateLimit } from '../security/decorators';
import { identityOf, type ObibaRequest } from '../security/request';
import { claimDefinitions } from './financial-proofs/claims';
import { FinancialProofs, VALID_DAYS, type ProofRequest } from './financial-proofs/service';

@ObjectType()
export class FinancialClaim {
  @Field() type!: string;
  @Field() title!: string;
  @Field() description!: string;
  @Field(() => [Int]) months!: number[];
  @Field() needsMinimum!: boolean;
  @Field() detailed!: boolean;
}

@ObjectType()
export class FinancialProofOptions {
  @Field() enabled!: boolean;
  @Field(() => [FinancialClaim]) claims!: FinancialClaim[];
  @Field(() => [Int]) validDays!: number[];
}

@InputType()
export class FinancialProofInput {
  @Field() claim!: string;
  @Field(() => Int, { nullable: true }) months?: number | null;
  @Field(() => Int, { nullable: true }) minimum?: number | null;
  @Field() preparedFor!: string;
  @Field(() => Int) validDays!: number;
  @Field(() => [ID], { nullable: true }) employers?: string[] | null;
}

@ObjectType()
export class SalaryEmployer {
  @Field(() => ID) id!: string;
  @Field() name!: string;
  @Field() legalName!: string;
}

@ObjectType()
export class IncomeEmployer {
  @Field() name!: string;
  @Field() legalName!: string;
}

@ObjectType()
export class IncomePayment {
  @Field() date!: string;
  @Field(() => Int) employer!: number;
  @Field() amount!: string;
}

@ObjectType()
export class IncomeStatementDetail {
  @Field() currency!: string;
  @Field() total!: string;
  @Field() average!: string;
  @Field(() => Int) months!: number;
  @Field(() => Int) monthsPaid!: number;
  @Field() partial!: boolean;
  @Field(() => [IncomeEmployer]) employers!: IncomeEmployer[];
  @Field(() => [IncomePayment]) payments!: IncomePayment[];
}

@ObjectType()
export class FinancialProofReview {
  @Field() verified!: boolean;
  @Field(() => String, { nullable: true }) reason!: string | null;
  @Field(() => String, { nullable: true }) statement!: string | null;
  @Field(() => String, { nullable: true }) basis!: string | null;
  @Field(() => String, { nullable: true }) period!: string | null;
  @Field() name!: string;
  @Field(() => String, { nullable: true }) tag!: string | null;
  @Field() preparedFor!: string;
  @Field(() => Int) validDays!: number;
  @Field(() => IncomeStatementDetail, { nullable: true }) detail!: IncomeStatementDetail | null;
  @Field(() => String, { nullable: true }) reviewHash!: string | null;
}

@ObjectType()
export class IssuedFinancialProof {
  @Field(() => ID) proofId!: string;
  @Field() url!: string;
  @Field() expiresAt!: string;
}

@ObjectType()
export class FinancialProofSummary {
  @Field(() => ID) proofId!: string;
  @Field() detailed!: boolean;
  @Field() state!: string;
  @Field() statement!: string;
  @Field() period!: string;
  @Field() preparedFor!: string;
  @Field() issuedAt!: string;
  @Field() expiresAt!: string;
  @Field(() => Int) views!: number;
  @Field(() => [String]) recentViews!: string[];
}

@ObjectType()
export class PublicFinancialProof {
  @Field() state!: string;
  @Field(() => String, { nullable: true }) payload!: string | null;
  @Field(() => String, { nullable: true }) signature!: string | null;
  @Field(() => String, { nullable: true }) publicKey!: string | null;
}

const requestOf = (input: FinancialProofInput): ProofRequest => ({
  claim: input.claim,
  months: input.months ?? null,
  minimum: input.minimum ?? null,
  preparedFor: input.preparedFor,
  validDays: input.validDays,
  employers: input.employers ?? null,
});

@Resolver()
export class FinancialProofsResolver {
  constructor(private readonly proofs: FinancialProofs) {}

  @Query(() => FinancialProofOptions)
  financialProofOptions(): FinancialProofOptions {
    const enabled = this.proofs.enabled;
    return {
      enabled,
      claims: enabled ? claimDefinitions().map((d) => ({ type: d.type, title: d.title, description: d.description, months: [...d.months], needsMinimum: d.needsMinimum, detailed: d.detailed })) : [],
      validDays: [...VALID_DAYS],
    };
  }

  @Query(() => [SalaryEmployer])
  @RateLimit('financial_proof_check')
  financialProofEmployers(@Context('req') req: ObibaRequest): Promise<SalaryEmployer[]> {
    return this.proofs.employers(req);
  }

  @Query(() => FinancialProofReview)
  @RateLimit('financial_proof_check')
  financialProofReview(@Context('req') req: ObibaRequest, @Args('input') input: FinancialProofInput): Promise<FinancialProofReview> {
    return this.proofs.review(req, requestOf(input));
  }

  @Query(() => [FinancialProofSummary])
  financialProofs(@Context('req') req: ObibaRequest): Promise<FinancialProofSummary[]> {
    return this.proofs.list(identityOf(req).uid);
  }

  @Mutation(() => PaymentApproval)
  @RateLimit('passkey_approval', 'passkey_options_ip')
  async beginFinancialProofApproval(@Context('req') req: ObibaRequest, @Args('reviewHash') reviewHash: string): Promise<PaymentApproval> {
    return { optionsJson: await this.proofs.approvalOptions(req, reviewHash) };
  }

  @Mutation(() => IssuedFinancialProof)
  @RateLimit('financial_proof_issue')
  issueFinancialProof(
    @Context('req') req: ObibaRequest,
    @Args('input') input: FinancialProofInput,
    @Args('reviewHash') reviewHash: string,
    @Args('approvalJson', { type: () => String, nullable: true }) approvalJson: string | null,
  ): Promise<IssuedFinancialProof> {
    return this.proofs.issue(req, requestOf(input), reviewHash, approvalJson ?? null);
  }

  @Mutation(() => Boolean)
  @RateLimit('financial_proof_check')
  revokeFinancialProof(@Context('req') req: ObibaRequest, @Args('proofId', { type: () => ID }) proofId: string): Promise<boolean> {
    return this.proofs.revoke(req, proofId);
  }

  @Query(() => PublicFinancialProof)
  @Public()
  @AllowUnverified()
  @RateLimit('financial_proof_view')
  verifyFinancialProof(@Args('key') key: string): Promise<PublicFinancialProof> {
    return this.proofs.open(key);
  }
}
