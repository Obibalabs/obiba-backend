import { Args, Context, Mutation, Resolver } from '@nestjs/graphql';
import { PhoneCode } from '../graphql/types';
import { AllowPendingSecondFactor, RateLimit, RequireFreshSession } from '../security/decorators';
import { PhoneCheck } from '../security/phone-check';
import { identityOf, type ObibaRequest } from '../security/request';

@Resolver()
export class PhoneCheckResolver {
  constructor(private readonly check: PhoneCheck) {}

  @Mutation(() => PhoneCode)
  @RequireFreshSession()
  @RateLimit('sms_send')
  async sendPhoneVerificationCode(@Context('req') req: ObibaRequest): Promise<PhoneCode> {
    const { uid, authTime } = identityOf(req);
    return this.check.send(uid, authTime, 'verify_number');
  }

  @Mutation(() => Boolean)
  @RateLimit('sms_verify')
  async verifyPhoneNumber(@Context('req') req: ObibaRequest, @Args('code') code: string): Promise<boolean> {
    const { uid, authTime } = identityOf(req);
    await this.check.confirm(uid, authTime, 'verify_number', code);
    return true;
  }

  @Mutation(() => PhoneCode)
  @AllowPendingSecondFactor()
  @RateLimit('sms_send')
  async sendSecurityCode(@Context('req') req: ObibaRequest): Promise<PhoneCode> {
    const { uid, authTime } = identityOf(req);
    return this.check.send(uid, authTime, 'confirm_identity');
  }

  @Mutation(() => Boolean)
  @AllowPendingSecondFactor()
  @RateLimit('sms_verify')
  async confirmSecurityCode(@Context('req') req: ObibaRequest, @Args('code') code: string): Promise<boolean> {
    const { uid, authTime } = identityOf(req);
    await this.check.confirm(uid, authTime, 'confirm_identity', code);
    return true;
  }
}
