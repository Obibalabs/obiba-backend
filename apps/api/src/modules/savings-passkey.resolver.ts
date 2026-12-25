import { Inject } from '@nestjs/common';
import { Args, Context, Field, ID, InputType, Mutation, ObjectType, Query, Resolver } from '@nestjs/graphql';
import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import type { Pool } from 'pg';
import { withUserTx } from '@obiba/db';
import { hexEquals, passkeyPoint, preparePasskeyRotation, savingsWebAuthnSignature, STARKNET_SEPOLIA_CHAIN_ID } from '@obiba/starknet-service';
import { appError } from '../errors';
import { PG_POOL } from '../infra/tokens';
import { parseCeremonyResponse } from '../security/approvals';
import { RateLimit, RequireFreshSession } from '../security/decorators';
import { identityOf, type ObibaRequest } from '../security/request';
import { WebAuthnService } from '../security/webauthn';
import { StarknetBackendService } from './starknet.service';

const VALID = 0x56414c4944n;
const DIGEST = /^0x[1-9a-f][0-9a-f]{0,63}$/;
const WRAPPED = /^[A-Za-z0-9+/]{64}$/;
const IV = /^[A-Za-z0-9+/]{16}$/;

interface Source {
  account_id: string;
  account_address: string;
  credential_id: string;
  device_public_key: string;
  prf_salt: string;
  wrapped_key: string | null;
  wrap_iv: string | null;
  holds: boolean;
  in_flight: boolean;
  moving: boolean;
}

@ObjectType()
export class SavingsPasskeyView {
  @Field(() => ID)
  accountId!: string;
  @Field()
  accountAddress!: string;
  @Field()
  chainId!: string;
  @Field()
  credentialId!: string;
  @Field()
  devicePublicKey!: string;
  @Field()
  prfSalt!: string;
  @Field(() => String, { nullable: true })
  wrappedKey!: string | null;
  @Field(() => String, { nullable: true })
  wrapIv!: string | null;
  @Field()
  holds!: boolean;
  @Field()
  busy!: boolean;
}

@ObjectType()
export class SavingsPasskeyMoveView {
  @Field()
  digest!: string;
  @Field()
  credentialId!: string;
  @Field()
  prfSalt!: string;
}

@InputType()
export class AuthorizeSavingsPasskeyMoveInput {
  @Field()
  digest!: string;
  @Field(() => [String])
  signature!: string[];
  @Field()
  responseJson!: string;
  @Field(() => String, { nullable: true })
  wrappedKey?: string | null;
  @Field(() => String, { nullable: true })
  wrapIv?: string | null;
}

@Resolver()
export class SavingsPasskeyResolver {
  constructor(
    private readonly starknet: StarknetBackendService,
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly webauthn: WebAuthnService,
  ) {}

  private enabled() {
    const s = this.starknet.requireEnabled();
    if (!hexEquals(s.config.chainId, STARKNET_SEPOLIA_CHAIN_ID)) throw appError('NOT_FOUND', 'savings');
    return s;
  }

  private async source(uid: string): Promise<Source | null> {
    return withUserTx(this.pool, uid, async (c) => (await c.query<Source>('select * from starknet.savings_rotation_source()')).rows[0] ?? null);
  }

  @Query(() => SavingsPasskeyView, { nullable: true })
  @RateLimit('savings_step')
  async savingsPasskey(@Context('req') req: ObibaRequest): Promise<SavingsPasskeyView | null> {
    if (!this.starknet.enabled) return null;
    const s = this.enabled();
    const row = await this.source(identityOf(req).uid);
    return row && {
      accountId: row.account_id, accountAddress: row.account_address, chainId: s.config.chainId, credentialId: row.credential_id,
      devicePublicKey: row.device_public_key, prfSalt: row.prf_salt, wrappedKey: row.wrapped_key, wrapIv: row.wrap_iv,
      holds: row.holds, busy: row.in_flight || row.moving,
    };
  }

  @Mutation(() => SavingsPasskeyMoveView)
  @RequireFreshSession()
  @RateLimit('money')
  async prepareSavingsPasskeyMove(@Context('req') req: ObibaRequest, @Args('devicePublicKey') devicePublicKey: string): Promise<SavingsPasskeyMoveView> {
    const { uid } = identityOf(req);
    const s = this.enabled();
    const source = await this.source(uid);
    if (!source) throw appError('NOT_FOUND', 'savings');
    if (source.in_flight || source.moving) throw appError('CONFLICT', 'busy');
    const target = await withUserTx(this.pool, uid, async (c) =>
      (await c.query<{ credential_id: string; public_key: string; prf_salt: string }>(
        `select k.credential_id, k.public_key, k.prf_salt from identity.passkeys k
           join identity.devices d on d.public_key = k.device_public_key and d.uid = k.uid and d.status = 'active'
          where k.uid = $1 and k.device_public_key = $2 and k.status = 'active'`, [uid, devicePublicKey])).rows[0]);
    if (!target || target.credential_id === source.credential_id) throw appError('NOT_FOUND', 'passkey');
    const point = passkeyPoint(target.public_key);
    if (!point) throw appError('BAD_INPUT', 'passkey');
    const { transaction, digest } = await preparePasskeyRotation(s.chain, { account: source.account_address, ...point })
      .catch(() => { throw appError('SERVICE_PAUSED'); });
    const saved = await withUserTx(this.pool, uid, async (c) =>
      (await c.query<{ ok: boolean }>('select starknet.prepare_passkey_rotation($1, $2, $3, $4, $5, $6) as ok',
        [source.account_id, target.credential_id, point.x, point.y, digest, JSON.stringify(transaction)])).rows[0]?.ok);
    if (!saved) throw appError('CONFLICT', 'busy');
    return { digest, credentialId: target.credential_id, prfSalt: target.prf_salt };
  }

  @Mutation(() => Boolean)
  @RequireFreshSession()
  @RateLimit('money')
  async authorizeSavingsPasskeyMove(@Context('req') req: ObibaRequest, @Args('input') input: AuthorizeSavingsPasskeyMoveInput): Promise<boolean> {
    const { uid } = identityOf(req);
    const s = this.enabled();
    const wrapped = input.wrappedKey ?? null;
    const iv = input.wrapIv ?? null;
    if (!DIGEST.test(input.digest)) throw appError('BAD_INPUT', 'digest');
    if ((wrapped === null) !== (iv === null) || (wrapped !== null && (!WRAPPED.test(wrapped) || !IV.test(iv!)))) throw appError('BAD_INPUT', 'wrappedKey');
    const pending = await withUserTx(this.pool, uid, async (c) =>
      (await c.query<{ account_address: string; credential_id: string; public_key: string; counter: string; transports: string[]; has_backup: boolean }>(
        'select * from starknet.prepared_passkey_rotation($1)', [input.digest])).rows[0]);
    if (!pending) throw appError('EXPIRED');
    if (pending.has_backup !== (wrapped !== null)) throw appError('BAD_INPUT', 'wrappedKey');
    const response = parseCeremonyResponse<AuthenticationResponseJSON>(input.responseJson);
    if (response.id !== pending.credential_id) throw appError('PASSKEY_REJECTED');
    const challenge = Buffer.from(input.digest.slice(2).padStart(64, '0'), 'hex').toString('base64url');
    await this.webauthn.verifyAuthentication({ challenge, bound: null }, response,
      { credentialId: pending.credential_id, publicKey: pending.public_key, counter: Number(pending.counter), transports: pending.transports });
    let signature: string[];
    try {
      signature = savingsWebAuthnSignature(input.signature);
    } catch {
      throw appError('BAD_INPUT', 'signature');
    }
    const valid = await s.chain.callContract(pending.account_address, 'is_valid_signature',
      [input.digest, '0x' + signature.length.toString(16), ...signature]).catch(() => { throw appError('SERVICE_PAUSED'); });
    if (!valid[0] || BigInt(valid[0]) !== VALID) throw appError('PASSKEY_REJECTED');
    const ok = await withUserTx(this.pool, uid, async (c) =>
      (await c.query<{ ok: boolean }>('select starknet.authorize_passkey_rotation($1, $2, $3, $4) as ok',
        [input.digest, JSON.stringify(signature), wrapped, iv])).rows[0]?.ok);
    if (!ok) throw appError('CONFLICT', 'busy');
    return true;
  }

  @Query(() => String, { nullable: true })
  @RateLimit('savings_step')
  async savingsPasskeyMoveState(@Context('req') req: ObibaRequest, @Args('digest') digest: string): Promise<string | null> {
    if (!DIGEST.test(digest)) throw appError('BAD_INPUT', 'digest');
    return withUserTx(this.pool, identityOf(req).uid, async (c) =>
      (await c.query<{ state: string | null }>('select starknet.passkey_rotation_state($1) as state', [digest])).rows[0]?.state ?? null);
  }
}
