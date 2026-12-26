import { randomUUID } from 'node:crypto';
import { PgLiveDirectory, type VerifiedCaller } from '../src/business/identity';
import { Recipients } from '../src/business/recipients';
import { Team, TEAM_DEFAULTS } from '../src/business/team';
import { BusinessTreasuryService, DepositTreasuryInbound } from '../src/business/treasury';
import { canonicalBusiness } from './canonical';
import { startTwoDatabases, type TwoDatabases } from './live-db';

let dbs: TwoDatabases;
let team: Team;
let treasury: BusinessTreasuryService;
let depositsInbound: DepositTreasuryInbound;
let recipients: Recipients;
let businessId: string;

const now = () => 1_900_000_000;
const caller = (uid: string): VerifiedCaller => ({ uid: `uid-${uid}-a`, email: null, emailVerified: true, authTime: now() });

const STARKNET_CUSTODY = '0x03b97f255e48756274c96955003829b9a4d57667b4c08cd13516aa573c40cb57';
const STARKNET_USDC = '0x0512feac6339ff7889822cb5aa2a86c848e9d392bb0e3e237c008674feed8343';
const STARKNET_SENDER = '0x57a46e4';
const STARKNET_RECIPIENT = '0x00b85642c0b83700000000000000000000000000000000000000000000001234';
const STELLAR_CUSTODY = 'GCT6DES6YATYWLLCICJHXACMWQE37Z6TXV3A3KCTJ6J7YYI5SSBOCCSN';
const STELLAR_ISSUER = 'GDXABUSRHP4YA5CELHLNJQ4M3TX2BSJ6PEMDFCG2RA4PQLAQLRMFFQAN';
const EVM_RECIPIENT = '0x1111111111111111111111111111111111111111';

beforeAll(async () => {
  dbs = await startTwoDatabases();
  const dir = new PgLiveDirectory(dbs.bridge);
  team = new Team(dbs.confidential, dir, { ...TEAM_DEFAULTS, now, appOrigin: 'https://app.example.com' });
  treasury = new BusinessTreasuryService(team, 50_000_000_000n);
  depositsInbound = new DepositTreasuryInbound(dbs.confidential, dbs.bridge, now);
  recipients = new Recipients(team, true);

  for (const [uid, handle, phone] of [
    ['owner', 'owner_a', '+233242000001'],
    ['maker', 'maker_a', '+233242000002'],
    ['checker', 'checker_a', '+233242000003'],
    ['viewer', 'viewer_a', '+233242000004'],
    ['outsider', 'outsider_a', '+233242000005'],
  ] as const) {
    await dbs.liveAdmin.query(
      "INSERT INTO identity.users (uid, display_name, handle, email, phone_e164, privacy_mode) VALUES ($1, $2, $3, $4, $5, 'public')",
      [`uid-${uid}-a`, handle, handle, `${handle}@example.com`, phone],
    );
  }

  businessId = await canonicalBusiness(dbs.liveAdmin, 'uid-owner-a', 'Chain Agnostic Ltd', [
    ['uid-maker-a', 'payroll_maker'],
    ['uid-checker-a', 'payroll_checker'],
    ['uid-viewer-a', 'viewer'],
  ]);

  await dbs.liveAdmin.query(
    `UPDATE ops.starknet_withdrawal_policy SET enabled = true, max_units = 10000000000, daily_units = 50000000000 WHERE id = 1`,
  );
  await dbs.liveAdmin.query(
    `SELECT ops.record_starknet_funder_status($1, $2, 'starknet-sepolia', 50000000000, 100000000000000000000)`,
    [STARKNET_CUSTODY, STARKNET_USDC],
  );
  await dbs.liveAdmin.query(
    `UPDATE ops.stellar_withdrawal_policy SET enabled = true, max_units = 10000000000, daily_units = 50000000000 WHERE id = 1`,
  );
  await dbs.liveAdmin.query(
    `SELECT ops.record_stellar_funder_status($1, $2, 50000000000, 1000000000, 'nep141:stellar.usdc', 50000000000)`,
    [STELLAR_CUSTODY, `USDC:${STELLAR_ISSUER}`],
  );
}, 240_000);

afterAll(async () => {
  await dbs?.stop();
});

it('credits both Stellar and Starknet USDC into one unified Business Treasury without double-counting or replay', async () => {
  const stellarDepId = randomUUID();
  const starknetDepId = randomUUID();
  const stellarTx = 'a'.repeat(64);
  const starknetTx = '0x' + 'b'.repeat(64);

  await dbs.liveAdmin.query(
    `INSERT INTO ops.deposits (id, uid, origin_asset, deposit_address, amount_in, min_amount_out, quote, status, provider, privacy_mode, destination_network, destination_asset, destination_address, destination_chain, requires_shielding, business_id)
     VALUES ($1, 'uid-owner-a', 'USDC_STELLAR', $2, '200000000', 200000000, '{}'::jsonb, 'VERIFYING_SETTLEMENT', 'stellar_memo', 'public', 'stellar-testnet', $3, $2, 'stellar', false, $4)`,
    [stellarDepId, STELLAR_CUSTODY, `USDC:${STELLAR_ISSUER}`, businessId],
  );
  await dbs.liveAdmin.query(
    'SELECT * FROM ops.credit_verified_stellar_business_deposit($1, $2, $3::numeric, 1001, $4, $5)',
    [stellarDepId, stellarTx, '200000000', STELLAR_CUSTODY, STELLAR_ISSUER],
  );

  await dbs.liveAdmin.query(
    `INSERT INTO ops.deposits (id, uid, origin_asset, deposit_address, amount_in, min_amount_out, quote, status, provider, privacy_mode, destination_network, destination_asset, destination_address, destination_chain, requires_shielding, business_id, source_address, opened_block_height, sender_claim_signature)
     VALUES ($1, 'uid-owner-a', 'USDC_STARKNET', $2, '15000000', 15000000, '{"direct":true}'::jsonb, 'VERIFYING_SETTLEMENT', 'starknet_direct', 'public', 'starknet-sepolia', $3, $2, 'starknet', false, $4, $5, 5001, '{0x1}')`,
    [starknetDepId, STARKNET_CUSTODY, `USDC:${STARKNET_USDC}`, businessId, STARKNET_SENDER],
  );
  const snCredit = await dbs.liveAdmin.query(
    'SELECT * FROM ops.credit_verified_starknet_business_deposit($1, $2, $3::numeric, 5002, $4, $5, $6)',
    [starknetDepId, starknetTx, '15000000', STARKNET_CUSTODY, STARKNET_USDC, STARKNET_SENDER],
  );
  expect(snCredit.rows[0]).toMatchObject({ credited: true, duplicate: false, credited_amount: '15000000' });

  const replaySame = await dbs.liveAdmin.query(
    'SELECT * FROM ops.credit_verified_starknet_business_deposit($1, $2, $3::numeric, 5002, $4, $5, $6)',
    [starknetDepId, starknetTx, '15000000', STARKNET_CUSTODY, STARKNET_USDC, STARKNET_SENDER],
  );
  expect(replaySame.rows[0]).toMatchObject({ credited: false, duplicate: true });

  const replayOtherDepId = randomUUID();
  await dbs.liveAdmin.query(
    `INSERT INTO ops.deposits (id, uid, origin_asset, deposit_address, amount_in, min_amount_out, quote, status, provider, privacy_mode, destination_network, destination_asset, destination_address, destination_chain, requires_shielding, business_id, source_address, opened_block_height, sender_claim_signature)
     VALUES ($1, 'uid-owner-a', 'USDC_STARKNET', $2, '15000000', 15000000, '{"direct":true}'::jsonb, 'VERIFYING_SETTLEMENT', 'starknet_direct', 'public', 'starknet-sepolia', $3, $2, 'starknet', false, $4, $5, 5001, '{0x1}')`,
    [replayOtherDepId, STARKNET_CUSTODY, `USDC:${STARKNET_USDC}`, businessId, STARKNET_SENDER],
  );
  await expect(
    dbs.liveAdmin.query('SELECT * FROM ops.credit_verified_starknet_business_deposit($1, $2, $3::numeric, 5002, $4, $5, $6)', [
      replayOtherDepId,
      starknetTx,
      '15000000',
      STARKNET_CUSTODY,
      STARKNET_USDC,
      STARKNET_SENDER,
    ]),
  ).rejects.toThrow('chain_tx_already_claimed');

  expect(await depositsInbound.run()).toBe(2);
  const summary = await treasury.summary(caller('owner'), businessId);
  expect(summary.availableUnits).toBe('35000000');

  const privCtx = await dbs.liveAdmin.query(
    "SELECT public_balance::text FROM ops.business_privacy_context($1, false, false)",
    [businessId],
  ).catch(() => null);
  expect(privCtx).toBeNull();
  const c = await dbs.liveAdmin.connect();
  try {
    await c.query('BEGIN');
    await c.query("SELECT set_config('obiba.uid', 'uid-owner-a', true)");
    const privCtxOwner = await c.query(
      'SELECT public_balance::text FROM ops.business_privacy_context($1, false, false)',
      [businessId],
    );
    expect(privCtxOwner.rows[0]?.public_balance).toBe('35000000');
    await c.query('COMMIT');
  } finally {
    c.release();
  }
});

it('executes direct Starknet and cross-chain EVM external Treasury payouts with maker-checker RBAC and exact fee/refund reconciliation', async () => {
  const snTransfer = await treasury.createTransfer(caller('owner'), businessId, {
    kind: 'business_to_external',
    units: '5000000',
    clientId: 'ext-sn-001',
    network: 'starknet-sepolia',
    destinationAddress: STARKNET_RECIPIENT,
    note: 'Vendor Starknet direct',
  });
  expect(snTransfer.state).toBe('pending_approval');
  expect(snTransfer.executionRoute).toBe('starknet_direct');
  expect(snTransfer.maxFeeUnits).toBe('0');

  await expect(
    treasury.createTransfer(caller('owner'), businessId, {
      kind: 'business_to_external',
      units: '6000000',
      clientId: 'ext-sn-001',
      network: 'starknet-sepolia',
      destinationAddress: STARKNET_RECIPIENT,
    }),
  ).rejects.toThrow('different details');

  await expect(
    treasury.decideTransfer(caller('maker'), businessId, snTransfer.id, 'APPROVED', snTransfer.instructionHash),
  ).rejects.toThrow('permission');

  const approvedSn = await treasury.decideTransfer(caller('checker'), businessId, snTransfer.id, 'APPROVED', snTransfer.instructionHash);
  expect(approvedSn.state).toBe('processing');

  const wdSn = await dbs.liveAdmin.query(
    'SELECT withdrawal_id, route, quote_pending, state FROM ops.personal_withdrawals WHERE treasury_transfer_id = $1',
    [snTransfer.id],
  );
  expect(wdSn.rows[0]).toMatchObject({ route: 'starknet_direct', quote_pending: false, state: 'QUEUED' });

  const snTxHash = '0x' + 'c'.repeat(64);
  await dbs.liveAdmin.query('SELECT ops.mark_starknet_withdrawal_submitted($1, $2)', [snTransfer.id, snTxHash]);
  await dbs.liveAdmin.query('SELECT ops.complete_starknet_withdrawal($1, $2, 777)', [snTransfer.id, snTxHash]);
  expect(await treasury.settleProcessingTransfers(20, 0)).toBe(1);

  const afterSn = await treasury.summary(caller('owner'), businessId);
  expect(afterSn.availableUnits).toBe('30000000');
  expect(afterSn.reservedUnits).toBe('0');
  expect(afterSn.transfers.find((t) => t.id === snTransfer.id)).toMatchObject({ state: 'completed', txHash: snTxHash, feeUnits: '0' });

  const evmTransfer = await treasury.createTransfer(caller('owner'), businessId, {
    kind: 'business_to_external',
    units: '10000000',
    clientId: 'ext-evm-001',
    network: 'base-sepolia',
    destinationAddress: EVM_RECIPIENT,
    note: 'Vendor Base Sepolia',
  });
  expect(evmTransfer.executionRoute).toBe('intents');
  expect(evmTransfer.maxFeeUnits).toBe('300000');
  await treasury.decideTransfer(caller('checker'), businessId, evmTransfer.id, 'APPROVED', evmTransfer.instructionHash);

  const dueQuotes = await dbs.liveAdmin.query('SELECT withdrawal_id FROM ops.payroll_intents_quotes_due(10)');
  expect(dueQuotes.rows.map((r) => r.withdrawal_id)).toContain(evmTransfer.id);

  await dbs.liveAdmin.query(
    'SELECT ops.attach_payroll_intents_quote($1, $2, $3, $4::numeric, $5::jsonb)',
    [evmTransfer.id, STELLAR_CUSTODY, '998877', '10100000', JSON.stringify({ network: 'base-sepolia', recipient: EVM_RECIPIENT, decimals: 6 })],
  );
  const stellarLegHash = 'd'.repeat(64);
  await dbs.liveAdmin.query("SELECT ops.sign_stellar_withdrawal($1, $2, 'env', now() + interval '10 minutes')", [evmTransfer.id, stellarLegHash]);
  await dbs.liveAdmin.query('SELECT ops.mark_stellar_withdrawal_submitted($1)', [evmTransfer.id]);
  await dbs.liveAdmin.query('SELECT ops.complete_stellar_withdrawal($1, $2, 1234, 100)', [evmTransfer.id, stellarLegHash]);
  await dbs.liveAdmin.query("SELECT ops.settle_route_withdrawal($1, 'REFUNDED', null, null, 9800000)", [evmTransfer.id]);
  expect(await treasury.settleProcessingTransfers(20, 0)).toBe(1);

  const afterRefund = await treasury.summary(caller('owner'), businessId);
  expect(afterRefund.availableUnits).toBe('29700000');
  expect(afterRefund.reservedUnits).toBe('0');
  expect(afterRefund.transfers.find((t) => t.id === evmTransfer.id)).toMatchObject({ state: 'failed' });
});

it('isolates Stellar payroll shields from non-Stellar providers and allows re-adding removed external recipients', async () => {
  const payoutSn = randomUUID();
  const payoutSt = randomUUID();
  const runId = randomUUID();
  const emp1 = randomUUID();
  const emp2 = randomUUID();

  await dbs.liveAdmin.query(
    `SELECT bridge.open_payroll_payout($1, $2, $3, $4, 'uid-viewer-a', 'CONFIDENTIAL', 1000000, null, null, 0)`,
    [payoutSn, businessId, runId, emp1],
  );
  await dbs.liveAdmin.query("SELECT bridge.set_payroll_payout_provider($1, 'starknet-strk20')", [payoutSn]);
  await dbs.liveAdmin.query(
    `SELECT bridge.open_payroll_payout($1, $2, $3, $4, 'uid-checker-a', 'CONFIDENTIAL', 1000000, null, null, 0)`,
    [payoutSt, businessId, runId, emp2],
  );
  await dbs.liveAdmin.query("SELECT bridge.set_payroll_payout_provider($1, 'stellar-confidential')", [payoutSt]);

  const due = await dbs.bridge.query<{ payout_id: string }>('SELECT payout_id FROM bridge.due_payroll_shields(20)');
  const ids = due.rows.map((r) => r.payout_id);
  expect(ids).toContain(payoutSt);
  expect(ids).not.toContain(payoutSn);

  const saved = await recipients.save(
    caller('owner'),
    businessId,
    [{ name: 'Starknet Contractor', wallet: STARKNET_RECIPIENT, network: 'starknet-sepolia', asset: 'USDC' }],
    true,
  );
  expect(saved).toHaveLength(1);
  await team.remove(caller('owner'), (await team.provision(caller('owner'), businessId)).id, saved[0]!);
  const readded = await recipients.save(
    caller('owner'),
    businessId,
    [{ name: 'Starknet Contractor Returned', wallet: STARKNET_RECIPIENT, network: 'starknet-sepolia', asset: 'USDC' }],
    true,
  );
  expect(readded).toEqual(saved);
});
