import { Body, Controller, ForbiddenException, Get, Headers, HttpCode, Inject, Module, Post, type DynamicModule } from '@nestjs/common';
import type { PasskeyApproval, VaultRelease, VaultStatement } from '@obiba/domain';
import { Guardian } from './guardian';
import { CALLER_VERIFIER, SUPPORT_CALLERS } from './tokens';
import type { CallerVerifier } from './verifiers';

interface CosignBody {
  op_id?: unknown;
  device_signature?: unknown;
  id_token?: unknown;
}

async function verifyApiCaller(callers: CallerVerifier, supportCallers: Set<string>, auth: string | undefined): Promise<void> {
  let caller: string;
  try {
    caller = await callers.verify(auth);
  } catch {
    throw new ForbiddenException();
  }
  if (supportCallers.has(caller)) throw new ForbiddenException();
}

function passkeyApprovalOf(raw: Partial<Record<keyof PasskeyApproval, unknown>> | undefined): PasskeyApproval | null {
  const fields = [raw?.key, raw?.authenticator_data, raw?.client_data, raw?.signature];
  return fields.every((f) => typeof f === 'string' && f.length <= 1400) ? (raw as PasskeyApproval) : null;
}

@Controller()
class GuardianController {
  constructor(
    private readonly guardian: Guardian,
    @Inject(CALLER_VERIFIER) private readonly callers: CallerVerifier,
    @Inject(SUPPORT_CALLERS) private readonly supportCallers: Set<string>,
  ) {}

  private apiCaller(auth: string | undefined): Promise<void> {
    return verifyApiCaller(this.callers, this.supportCallers, auth);
  }

  @Get('healthz')
  health() {
    return { status: 'ok' };
  }

  @Post('v1/cosign')
  @HttpCode(200)
  async cosign(@Headers('authorization') auth: string | undefined, @Body() body: CosignBody) {
    await this.apiCaller(auth);
    const { op_id, device_signature, id_token } = body ?? {};
    if (typeof op_id !== 'string' || typeof device_signature !== 'string' || typeof id_token !== 'string') return { ok: false, reason: 'bad_request' };
    if (device_signature.length > 200 || id_token.length > 4096) return { ok: false, reason: 'bad_request' };
    return this.guardian.cosign(op_id, device_signature, id_token);
  }

  @Post('v1/approve-payment')
  @HttpCode(200)
  async approvePayment(@Headers('authorization') auth: string | undefined, @Body() body: { op_id?: unknown; approval?: Partial<Record<keyof PasskeyApproval, unknown>>; id_token?: unknown }) {
    await this.apiCaller(auth);
    const { op_id, id_token } = body ?? {};
    const approval = passkeyApprovalOf(body?.approval);
    if (typeof op_id !== 'string' || typeof id_token !== 'string' || id_token.length > 4096 || !approval) return { ok: false, reason: 'bad_request' };
    return this.guardian.approvePayment(op_id, approval, id_token);
  }

  @Post('v1/approve-change')
  @HttpCode(200)
  async approveChange(@Headers('authorization') auth: string | undefined, @Body() body: { call_id?: unknown; approval?: Partial<Record<keyof PasskeyApproval, unknown>>; id_token?: unknown }) {
    await this.apiCaller(auth);
    const { call_id, id_token } = body ?? {};
    const approval = passkeyApprovalOf(body?.approval);
    if (typeof call_id !== 'string' || typeof id_token !== 'string' || id_token.length > 4096 || !approval) return { ok: false, reason: 'bad_request' };
    return this.guardian.approveChange(call_id, approval, id_token);
  }
}

interface RecoveryBody {
  recovery_id?: unknown;
  id_token?: unknown;
  kit_signature?: unknown;
}

@Controller()
class RecoveryController {
  constructor(
    private readonly guardian: Guardian,
    @Inject(CALLER_VERIFIER) private readonly callers: CallerVerifier,
    @Inject(SUPPORT_CALLERS) private readonly supportCallers: Set<string>,
  ) {}

  private apiCaller(auth: string | undefined): Promise<void> {
    return verifyApiCaller(this.callers, this.supportCallers, auth);
  }

  @Post('v1/recovery')
  @HttpCode(200)
  async recovery(@Headers('authorization') auth: string | undefined, @Body() body: RecoveryBody) {
    await this.apiCaller(auth);
    const { recovery_id, id_token, kit_signature } = body ?? {};
    if (typeof recovery_id !== 'string' || typeof id_token !== 'string' || id_token.length > 4096) return { ok: false, reason: 'bad_request' };
    if (kit_signature !== undefined && kit_signature !== null && (typeof kit_signature !== 'string' || kit_signature.length > 100)) return { ok: false, reason: 'bad_request' };
    return this.guardian.recovery(recovery_id, id_token, typeof kit_signature === 'string' ? kit_signature : null);
  }

  @Post('v1/support-recovery')
  @HttpCode(200)
  async supportRecovery(@Headers('authorization') auth: string | undefined, @Body() body: { recovery_id?: unknown }) {
    await this.supportCaller(auth);
    if (typeof body?.recovery_id !== 'string') return { ok: false, reason: 'bad_request' };
    return this.guardian.supportRecovery(body.recovery_id);
  }

  @Post('v1/support-recovery-cancel')
  @HttpCode(200)
  async cancelSupportRecovery(@Headers('authorization') auth: string | undefined, @Body() body: { recovery_id?: unknown }) {
    await this.supportCaller(auth);
    if (typeof body?.recovery_id !== 'string') return { ok: false, reason: 'bad_request' };
    return this.guardian.cancelSupportRecovery(body.recovery_id);
  }

  private async supportCaller(auth: string | undefined): Promise<void> {
    let caller: string;
    try {
      caller = await this.callers.verify(auth);
    } catch {
      throw new ForbiddenException();
    }
    if (!this.supportCallers.has(caller)) throw new ForbiddenException();
  }

  @Post('v1/recovery-identity')
  @HttpCode(200)
  async recoveryIdentity(@Headers('authorization') auth: string | undefined) {
    await this.apiCaller(auth);
    return this.guardian.recoveryIdentity() ?? { ok: false };
  }

  @Post('v1/vault-check')
  @HttpCode(200)
  async vaultCheck(@Headers('authorization') auth: string | undefined, @Body() body: { statement?: unknown; box?: unknown }) {
    await this.apiCaller(auth);
    return this.guardian.checkVault((body?.statement ?? {}) as VaultStatement, body?.box);
  }

  @Post('v1/vault-open')
  @HttpCode(200)
  async vaultOpen(@Headers('authorization') auth: string | undefined, @Body() body: { release?: unknown; approval?: Partial<Record<keyof PasskeyApproval, unknown>> }) {
    await this.apiCaller(auth);
    const approval = passkeyApprovalOf(body?.approval);
    if (!approval || !body.release || typeof body.release !== 'object') return { ok: false, reason: 'bad_request' };
    return this.guardian.openVault(body.release as VaultRelease, approval);
  }

  @Post('v1/savings-recovery')
  @HttpCode(200)
  async savingsRecovery(@Headers('authorization') auth: string | undefined, @Body() body: { move_id?: unknown; action?: unknown }) {
    await this.apiCaller(auth);
    if (typeof body?.move_id !== 'string' || typeof body.action !== 'string') return { ok: false, reason: 'bad_request' };
    return this.guardian.savingsRecovery(body.move_id, body.action as 'BEGIN' | 'OBJECT');
  }

  @Post('v1/device-change')
  @HttpCode(200)
  async deviceChange(@Headers('authorization') auth: string | undefined, @Body() body: { call_id?: unknown; id_token?: unknown }) {
    await this.apiCaller(auth);
    const { call_id, id_token } = body ?? {};
    if (typeof call_id !== 'string' || typeof id_token !== 'string' || id_token.length > 4096) return { ok: false, reason: 'bad_request' };
    return this.guardian.deviceChange(call_id, id_token);
  }
}

@Module({})
export class GuardianModule {
  static create(guardian: Guardian, callers: CallerVerifier, supportCallers: Set<string> = new Set()): DynamicModule {
    return {
      module: GuardianModule,
      controllers: [GuardianController, RecoveryController],
      providers: [
        { provide: Guardian, useValue: guardian },
        { provide: CALLER_VERIFIER, useValue: callers },
        { provide: SUPPORT_CALLERS, useValue: supportCallers },
      ],
    };
  }
}
