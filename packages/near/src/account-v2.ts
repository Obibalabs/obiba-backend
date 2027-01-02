import { deskSetHash, type AccountChange, type OpV2, type PasskeyApproval, type SignedInvoiceV2, type DeskProof } from '@obiba/domain';
import { actions, type Action } from 'near-api-js';
import type { ExpectedCode, ProvisionCheck } from './factory';
import type { NearRpc } from './rpc';

const TGAS = 1_000_000_000_000n;

export interface ProvisionV2Params {
  passkey: string;
  guardianPublicKey: string;
  deskPublicKeys: string[];
  payContract: string;
  intentsContract: string;
  governanceContract: string;
  networkId: string;
  rpId: string;
  tokens: Array<{ token: string; decimals: number }>;
  dailyLimitUsd: bigint;
  fundingYocto: bigint;
  code: { codeHash: Uint8Array } | { wasm: Uint8Array };
}

export interface AccountPolicyV2 {
  version: 2;
  tokens: Array<{ token: string; decimals: number }>;
  pay_contract: string;
  intents: string;
  governance: string;
  network_id: string;
  rp_id: string;
  guardian: string;
  desks: string;
  recovery_key: string | null;
  nonce: string;
  change_nonce?: string;
  passkeys: string[];
  daily_limit: string;
  max_op_amount: string | null;
  spent_24h: string;
  frozen_until_ns: string;
  limits_at_ns: string | null;
  recovery_at_ns: string | null;
  recovery_passkey: string | null;
  guardian_change_at_ns: string | null;
  upgrade_at_ns: string | null;
}

export function changeNonceOf(policy: Pick<AccountPolicyV2, 'nonce' | 'change_nonce'>): string {
  return policy.change_nonce ?? policy.nonce;
}

export interface AccountProofs {
  guardian?: string | null;
  desks?: DeskProof | null;
  recovery_key?: string | null;
}

export type AccountCallV2 =
  | { method: 'execute'; args: { op: OpV2; invoice?: SignedInvoiceV2; approval: PasskeyApproval; proofs?: AccountProofs } }
  | { method: 'change'; args: { change: AccountChange; approval: PasskeyApproval; proofs?: AccountProofs } }
  | { method: 'begin_recovery'; args: { recovery: { new_key: string; expires_at_ns: string }; proofs: AccountProofs } }
  | { method: 'cancel_recovery'; args: { approval?: PasskeyApproval; proofs?: AccountProofs } }
  | { method: 'freeze'; args: { until_ns: string; proofs: AccountProofs } }
  | { method: 'veto'; args: { proofs: AccountProofs } }
  | { method: 'complete_recovery' | 'apply_guardian_change' | 'apply_upgrade'; args: Record<string, never> };

export function provisionActionsV2(p: ProvisionV2Params): Action[] {
  if (p.deskPublicKeys.includes(p.guardianPublicKey)) throw new Error('each desk needs its own key');
  deskSetHash(p.deskPublicKeys);
  return [
    actions.createAccount(),
    actions.transfer(p.fundingYocto),
    'codeHash' in p.code ? actions.useGlobalContract({ codeHash: p.code.codeHash }) : actions.deployContract(p.code.wasm),
    actions.functionCall(
      'new',
      {
        tokens: p.tokens,
        pay_contract: p.payContract,
        intents: p.intentsContract,
        governance: p.governanceContract,
        network_id: p.networkId,
        rp_id: p.rpId,
        guardian: p.guardianPublicKey,
        desks: p.deskPublicKeys,
        passkey: p.passkey,
        daily_limit: p.dailyLimitUsd.toString(),
      },
      50n * TGAS,
      0n,
    ),
  ];
}

export async function verifyProvisionedV2(rpc: NearRpc, accountId: string, p: Omit<ProvisionV2Params, 'code' | 'fundingYocto'>, code: ExpectedCode): Promise<ProvisionCheck> {
  const account = await rpc.viewAccount(accountId);
  if ('globalCodeHash' in code) {
    if (account.global_contract_hash !== code.globalCodeHash) return { ok: false, reason: 'account does not use the expected global contract' };
  } else if (account.code_hash !== code.codeHash || account.global_contract_hash) {
    return { ok: false, reason: 'account code hash' };
  }
  if ((await rpc.viewAccessKeyList(accountId)).length !== 0) return { ok: false, reason: 'account has an access key' };
  const policy = await rpc.view<AccountPolicyV2>(accountId, 'get_policy', {});
  const expected: Array<[string, unknown, unknown]> = [
    ['version', policy.version, 2],
    ['passkey', policy.passkeys, [p.passkey]],
    ['guardian', policy.guardian, p.guardianPublicKey],
    ['desks', policy.desks, deskSetHash(p.deskPublicKeys)],
    ['recovery key', policy.recovery_key, null],
    ['payment contract', policy.pay_contract, p.payContract],
    ['intents contract', policy.intents, p.intentsContract],
    ['governance contract', policy.governance, p.governanceContract],
    ['network', policy.network_id, p.networkId],
    ['app address', policy.rp_id, p.rpId],
    ['daily limit', policy.daily_limit, p.dailyLimitUsd.toString()],
    ['tokens', policy.tokens.map((t) => [t.token, t.decimals]), p.tokens.map((t) => [t.token, t.decimals])],
  ];
  const wrong = expected.find(([, actual, wanted]) => JSON.stringify(actual) !== JSON.stringify(wanted));
  return wrong ? { ok: false, reason: `unexpected ${wrong[0]}` } : { ok: true };
}

function gasFor(call: AccountCallV2): bigint {
  if (call.method === 'execute') return (call.args.op.kind === 'Transfer' ? 60n : 200n) * TGAS;
  return (call.method === 'apply_upgrade' ? 150n : 30n) * TGAS;
}

export function accountCallAction(call: AccountCallV2): Action {
  return actions.functionCall(call.method, call.args, gasFor(call), 0n);
}
