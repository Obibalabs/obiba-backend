import { Inject } from '@nestjs/common';
import { Args, Context, Field, Mutation, ObjectType, Query, Resolver } from '@nestjs/graphql';
import type { Pool } from 'pg';
import { withTx } from '@obiba/db';
import { ed25519KeyBytes, isObibaUserAccount, newHexId } from '@obiba/domain';
import { buildUnsignedDelegate, checkSignedDelegate } from '@obiba/near';
import { APP_CONFIG, type AppConfig } from '../config';
import { appError } from '../errors';
import { NearChain, type AccountPolicy } from '../infra/near-chain';
import { PG_POOL } from '../infra/tokens';
import { Public, RateLimit } from '../security/decorators';
import { RateLimitService } from '../security/rate-limit';
import type { ObibaRequest } from '../security/request';
import { UnsignedDelegateView } from './signing.resolver';

const CANCEL_ARGS = Buffer.from('{}');
const CANCEL_GAS = 30_000_000_000_000n;
const CANCEL_MAX_GAS = 150_000_000_000_000n;
const DELEGATE_TTL_BLOCKS = 200n;
const MAX_BLOCK_WINDOW = 600n;

@ObjectType()
export class RecoveryAlert {
  @Field() pending!: boolean;
  @Field(() => String, { nullable: true }) executableAt!: string | null;
  @Field() passkey!: boolean;
}

@Resolver()
export class DeviceCancelResolver {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly chain: NearChain,
    private readonly limits: RateLimitService,
  ) {}

  private account(accountId: string): string {
    if (typeof accountId !== 'string' || accountId.length > 64 || !isObibaUserAccount(accountId, this.config.ACCOUNT_SUFFIX.slice(1))) throw appError('BAD_INPUT', 'accountId');
    return accountId;
  }

  private async policy(accountId: string): Promise<AccountPolicy> {
    try {
      return await this.chain.policy(accountId);
    } catch {
      throw appError('SERVICE_PAUSED');
    }
  }

  private devices(policy: AccountPolicy): string[] {
    return (policy.devices ?? []).filter((d) => d !== policy.recovery?.new_key);
  }

  @Query(() => RecoveryAlert)
  @Public()
  @RateLimit('recovery_alert_ip')
  async recoveryAlert(@Args('accountId') raw: string): Promise<RecoveryAlert> {
    const policy = await this.policy(this.account(raw));
    const passkey = 'version' in policy && policy.version === 2;
    if (!policy.recovery) return { pending: false, executableAt: null, passkey };
    return { pending: true, executableAt: new Date(Number(BigInt(policy.recovery.executable_at_ns) / 1_000_000n)).toISOString(), passkey };
  }

  @Mutation(() => UnsignedDelegateView)
  @Public()
  @RateLimit('recovery_cancel_ip')
  async cancelRecoveryDelegate(@Args('accountId') raw: string, @Args('publicKey') publicKey: string): Promise<UnsignedDelegateView> {
    const accountId = this.account(raw);
    try {
      ed25519KeyBytes(publicKey);
    } catch {
      throw appError('BAD_INPUT', 'publicKey');
    }
    const policy = await this.policy(accountId);
    if (!policy.recovery) throw appError('NOT_FOUND', 'recovery');
    if (!this.devices(policy).includes(publicKey)) throw appError('FORBIDDEN', 'publicKey');
    let height: bigint;
    let nonce: bigint | null;
    try {
      [height, nonce] = await Promise.all([this.chain.finalBlockHeight(), this.chain.accessKeyNonce(accountId, publicKey)]);
    } catch {
      throw appError('SERVICE_PAUSED');
    }
    if (nonce === null) throw appError('FORBIDDEN', 'publicKey');
    const unsigned = buildUnsignedDelegate({ account: accountId, methodName: 'cancel_recovery', args: CANCEL_ARGS, gas: CANCEL_GAS, nonce: nonce + 1n, maxBlockHeight: height + DELEGATE_TTL_BLOCKS, publicKey });
    return {
      accountId,
      methodName: 'cancel_recovery',
      delegateBase64: unsigned.delegateBase64,
      signingHashHex: unsigned.signingHashHex,
      nonce: unsigned.nonce.toString(),
      maxBlockHeight: unsigned.maxBlockHeight.toString(),
    };
  }

  @Mutation(() => Boolean)
  @Public()
  @RateLimit('recovery_cancel_ip')
  async cancelRecoveryWithDevice(@Context('req') req: ObibaRequest, @Args('accountId') raw: string, @Args('signedDelegate') signedDelegate: string): Promise<boolean> {
    const accountId = this.account(raw);
    if (typeof signedDelegate !== 'string' || signedDelegate.length > 12_000) throw appError('BAD_INPUT', 'signedDelegate');
    await this.limits.consume('recovery_cancel_account', accountId);
    const policy = await this.policy(accountId);
    if (!policy.recovery) throw appError('NOT_FOUND', 'recovery');
    let height: bigint;
    try {
      height = await this.chain.finalBlockHeight();
    } catch {
      throw appError('SERVICE_PAUSED');
    }
    const check = checkSignedDelegate(signedDelegate, {
      account: accountId,
      methodName: 'cancel_recovery',
      args: CANCEL_ARGS,
      devicePublicKeys: this.devices(policy),
      maxGas: CANCEL_MAX_GAS,
      currentBlockHeight: height,
      maxBlockHeightWindow: MAX_BLOCK_WINDOW,
    });
    if (!check.ok) throw appError('SIGNED_OP_MISMATCH');
    let onChain: bigint | null;
    try {
      onChain = await this.chain.accessKeyNonce(accountId, check.publicKey);
    } catch {
      throw appError('SERVICE_PAUSED');
    }
    if (onChain === null || check.nonce <= onChain) throw appError('SIGNED_OP_MISMATCH');
    try {
      const r = await withTx(this.pool, (c) =>
        c.query<{ uid: string | null }>('select ops.submit_device_cancel($1, $2, $3, $4, $5) as uid', [newHexId(), accountId, signedDelegate, check.publicKey, req.requestId ?? null]),
      );
      if (!r.rows[0]?.uid) throw appError('FORBIDDEN');
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw appError('CONFLICT', 'busy');
      throw err;
    }
    return true;
  }
}
