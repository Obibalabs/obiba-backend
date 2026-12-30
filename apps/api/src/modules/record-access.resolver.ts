import { Args, Context, Field, ID, InputType, Int, Mutation, ObjectType, Query, Resolver } from '@nestjs/graphql';
import { PaymentApproval } from '../graphql/types';
import { RateLimit } from '../security/decorators';
import { identityOf, type ObibaRequest } from '../security/request';
import { RecordAccess, type AccessRequest } from './record-access/service';
import { AccountStatement } from './statements.resolver';

@InputType()
export class RecordAccessInput {
  @Field(() => ID, { nullable: true }) businessId?: string | null;
  @Field() auditor!: string;
  @Field() from!: string;
  @Field() to!: string;
  @Field(() => Int) validDays!: number;
}

@ObjectType()
export class GrantedRecordAccess {
  @Field(() => ID) accessId!: string;
  @Field() url!: string;
  @Field() expiresAt!: string;
}

@ObjectType()
export class RecordAccessSummary {
  @Field(() => ID) accessId!: string;
  @Field() auditor!: string;
  @Field() state!: string;
  @Field() recordsFrom!: string;
  @Field() recordsTo!: string;
  @Field() createdAt!: string;
  @Field() expiresAt!: string;
  @Field(() => Int) views!: number;
  @Field(() => [String]) lastViews!: string[];
}

@ObjectType()
export class SharedRecords {
  @Field() owner!: string;
  @Field() business!: boolean;
  @Field() recordsFrom!: string;
  @Field() recordsTo!: string;
  @Field() expiresAt!: string;
  @Field(() => [AccountStatement]) accounts!: AccountStatement[];
}

const requestOf = (i: RecordAccessInput): AccessRequest => ({ businessId: i.businessId ?? null, auditor: i.auditor, from: i.from, to: i.to, validDays: i.validDays });

@Resolver()
export class RecordAccessResolver {
  constructor(private readonly access: RecordAccess) {}

  @Mutation(() => PaymentApproval)
  @RateLimit('passkey_approval', 'passkey_options_ip')
  async beginRecordAccessApproval(@Context('req') req: ObibaRequest, @Args('input') input: RecordAccessInput): Promise<PaymentApproval> {
    return { optionsJson: await this.access.begin(req, requestOf(input)) };
  }

  @Mutation(() => GrantedRecordAccess)
  @RateLimit('record_access_change')
  grantRecordAccess(@Context('req') req: ObibaRequest, @Args('input') input: RecordAccessInput, @Args('approvalJson') approvalJson: string): Promise<GrantedRecordAccess> {
    return this.access.grant(req, requestOf(input), approvalJson);
  }

  @Mutation(() => Boolean)
  @RateLimit('record_access_change')
  cancelRecordAccess(@Context('req') req: ObibaRequest, @Args('accessId', { type: () => ID }) accessId: string): Promise<boolean> {
    return this.access.cancel(req, accessId);
  }

  @Query(() => [RecordAccessSummary])
  recordAccess(@Context('req') req: ObibaRequest, @Args('businessId', { type: () => ID, nullable: true }) businessId: string | null): Promise<RecordAccessSummary[]> {
    return this.access.list(identityOf(req).uid, businessId ?? null);
  }

  @Query(() => SharedRecords)
  @RateLimit('record_access_open')
  sharedRecords(
    @Context('req') req: ObibaRequest,
    @Args('key') key: string,
    @Args('from', { type: () => String, nullable: true }) from: string | null,
    @Args('to', { type: () => String, nullable: true }) to: string | null,
  ): Promise<SharedRecords> {
    return this.access.open(req, key, from ?? null, to ?? null);
  }
}
