import { randomUUID } from 'node:crypto';
import { Keypair, StrKey, rpc as stellarRpc } from '@stellar/stellar-sdk';
import { Pool } from 'pg';
import { PayrollDesk } from './business/desk';
import { PgLiveDirectory } from './business/identity';
import { NO_PROVER, Payroll, payrollFunding, type PayrollConfidentialRoutes } from './business/payroll';
import { PayrollSchedules } from './business/schedules';
import { TEAM_DEFAULTS, Team } from './business/team';
import { SorobanPersonalChain } from './personal/chain';
import { PgPendingLedger } from './personal/pending';
import { PgRequestLedger } from './personal/requests';
import { PERSONAL_DEFAULTS, PersonalAccounts } from './personal/service';
import { PgWithdrawalLedger } from './personal/withdrawals';
import { StellarWallets, WALLET_DEFAULTS } from './personal/wallet';
import { SorobanWalletChain, resolveWalletAsset } from './personal/wallet-chain';
import { BOUND_FUNCTIONS, DEFAULT_OPTIONS, Relayer } from './relayer';
import { RpcPool } from './rpc';
import { SorobanRpcProvider, type TxFactory } from './soroban';

export { PayrollDesk, type SalaryRecord } from './business/desk';
export { CONTACTS_SCHEMA, ContactsService } from './business/contacts';
export type { BusinessContactCategory, BusinessContactInput, BusinessContactView, ContactKind, PersonalContactInput, PersonalContactView } from './business/contacts';
export { BusinessTreasuryService, TREASURY_SCHEMA } from './business/treasury';
export type { BusinessTreasuryView, TreasuryTransferKind, TreasuryTransferView } from './business/treasury';
export { activePayoutEnvironment, externalNetworkSpec, listExternalNetworks, maxFeeUnits6For, moveFeeCeilingUnits6, validateExternalPayout } from './business/payout-networks';
export type { ExternalNetworkSpec, PayoutEnvironment } from './business/payout-networks';
export { openBusinessService, signerAccounts, type BusinessService } from './business/near';
export { BusinessError } from './business/errors';
export type {
  PayrollApprovalConfig,
  PayrollConfidentialRoute,
  PayrollConfidentialRouteRequest,
  PayrollConfidentialRoutes,
  PayrollLine,
} from './business/payroll';
export type { ScheduleApprovalRecord, ScheduleInput, ScheduleView } from './business/schedules';
export type { VerifiedCaller } from './business/identity';
export { PersonalAccounts } from './personal/service';
export { StellarWallets } from './personal/wallet';
export type { IncomingView, RouteCandidate, RouteQuote, RouteState, ShieldDraft, TrustlineDraft, WalletStatusView } from './personal/wallet';
export type { KeyBackupView, PaymentView, PendingClaimView, PendingTargetView, PendingView, PrivateAccountView, RecipientView, WalletEvent, WalletView, WithdrawalReconcileOutcome } from './personal/service';
export type { PendingListItem, PendingState } from './personal/pending';
export { RelayRejected } from './relayer';
export type { InvocationRequest } from './soroban';
export { parseInvocation } from './submit';

export function isStellarAccount(value: string): boolean {
  return StrKey.isValidEd25519PublicKey(value);
}

export const PASSPHRASES = { testnet: 'Test SDF Network ; September 2015', local: 'Standalone Network ; February 2017' } as const;

export const PERSONAL_FUNCTIONS = ['register', 'confidential_transfer', 'merge', 'deposit', 'withdraw'];

export interface PersonalServiceOptions {
  databaseUrl: string;
  bridgeDatabaseUrl: string;
  rpcUrl: string;
  passphrase: string;
  token: string;
  auditor: string;
  groupId: number;
  viewAccount: string;
  appOrigin: string;
  feeFloor?: bigint;
  confidentialRoutes?: PayrollConfidentialRoutes | null;
}

export interface PersonalService {
  personal: PersonalAccounts;
  desk: PayrollDesk;
  wallets(): Promise<StellarWallets>;
  close(): Promise<void>;
}

export interface StellarShieldOptions {
  rpcUrl: string;
  passphrase: string;
  token: string;
  auditor: string;
  funderSecret: string;
}

export interface StellarShieldClient {
  funderPublicKey: string;
  isConfidentialAccountActive(account: string): Promise<boolean>;
  prepareDeposit(account: string, units: bigint): Promise<{ envelope: string; hash: string }>;
  settleDeposit(envelope: string): Promise<'sent' | 'failed' | 'sending'>;
  checkDepositHash(hash: string): Promise<'sent' | 'failed' | 'pending'>;
}

export function openStellarShieldClient(o: StellarShieldOptions): StellarShieldClient {
  const server = new stellarRpc.Server(o.rpcUrl, { allowHttp: o.rpcUrl.startsWith('http:') });
  const funder = Keypair.fromSecret(o.funderSecret);
  const chain = new SorobanPersonalChain(server, o.passphrase, o.token, o.auditor, {
    funder,
    registrar: funder,
    owner: funder,
  });
  return {
    funderPublicKey: funder.publicKey(),
    async isConfidentialAccountActive(account: string): Promise<boolean> {
      const info = await chain.confidentialAccount(account);
      return info !== null;
    },
    prepareDeposit(account: string, units: bigint) {
      return chain.prepareDeposit(funder, account, units);
    },
    settleDeposit(envelope: string) {
      return chain.settleDeposit(envelope);
    },
    async checkDepositHash(hash: string): Promise<'sent' | 'failed' | 'pending'> {
      const got = await server.getTransaction(hash);
      if (got.status === stellarRpc.Api.GetTransactionStatus.SUCCESS) return 'sent';
      if (got.status === stellarRpc.Api.GetTransactionStatus.FAILED) return 'failed';
      return 'pending';
    },
  };
}

const submitOnly: TxFactory = {
  build: () => {
    throw new Error('submit only');
  },
  sign: () => {
    throw new Error('submit only');
  },
};

export function openPersonalService(o: PersonalServiceOptions): PersonalService {
  const now = () => Math.floor(Date.now() / 1000);
  const db = new Pool({ connectionString: o.databaseUrl, connectionTimeoutMillis: 5_000, statement_timeout: 10_000, max: 10 });
  const bridge = new Pool({ connectionString: o.bridgeDatabaseUrl, connectionTimeoutMillis: 5_000, statement_timeout: 10_000, max: 5 });
  db.on('error', () => undefined);
  bridge.on('error', () => undefined);
  const view = Keypair.fromPublicKey(o.viewAccount);
  const server = new stellarRpc.Server(o.rpcUrl, { allowHttp: o.rpcUrl.startsWith('http:') });
  const chain = new SorobanPersonalChain(server, o.passphrase, o.token, o.auditor,
    { funder: view, registrar: view, owner: view });
  const relayer = new Relayer(db, new RpcPool([new SorobanRpcProvider('primary', o.rpcUrl, o.passphrase)]), submitOnly, { fire: async () => undefined }, {
    ...DEFAULT_OPTIONS, owner: randomUUID(), source: '', allow: { [o.token]: [...PERSONAL_FUNCTIONS, 'confidential_transfer_batch'] },
    bound: BOUND_FUNCTIONS, quotaPerHour: { user: 30, business: 2_000 }, feeFloor: o.feeFloor ?? 10_000_000n, now,
  });
  const directory = new PgLiveDirectory(bridge);
  const personal = new PersonalAccounts(db, directory, chain, relayer,
    {
      ...PERSONAL_DEFAULTS, token: o.token, passphrase: o.passphrase, groupId: o.groupId, now,
      onActivated: async (uid) => { await bridge.query('select bridge.wake_user_shields($1)', [uid]); },
    }, new PgRequestLedger(bridge), new PgPendingLedger(bridge), new PgWithdrawalLedger(bridge));
  const team = new Team(db, directory, { ...TEAM_DEFAULTS, now, appOrigin: o.appOrigin, anyAccount: payrollFunding() === 'treasury' });
  const payroll = new Payroll(team, relayer, NO_PROVER, { fire: async () => undefined }, { now, token: o.token, batchSize: 8, maxUnits: 10n ** 12n, funding: payrollFunding(), confidentialRoutes: o.confidentialRoutes ?? null });
  const desk = new PayrollDesk(team, payroll, new PayrollSchedules(team, now, { token: o.token, policy: payroll }), relayer);
  let wallets: Promise<StellarWallets> | null = null;
  const openWallets = () => {
    wallets ??= resolveWalletAsset(server, o.passphrase, o.token, o.viewAccount).then(
      (asset) => new StellarWallets(db, new SorobanWalletChain(server, o.passphrase, null, o.viewAccount), { ...WALLET_DEFAULTS, token: o.token, passphrase: o.passphrase, asset, now, system: [] }, relayer),
      (error: unknown) => {
        wallets = null;
        throw error;
      },
    );
    return wallets;
  };
  return {
    personal,
    desk,
    wallets: openWallets,
    async close() {
      await Promise.all([db.end(), bridge.end()]);
    },
  };
}
