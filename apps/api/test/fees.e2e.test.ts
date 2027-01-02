import { generateKeyPairSync, sign } from 'node:crypto';
import request from 'supertest';
import { quoteHash, type QuoteRequest } from '@obiba/intents';
import { PROVIDER_FEE_RECIPIENT, ed25519KeyString } from '@obiba/domain';
import type { StartedTestContainer } from 'testcontainers';
import type { Harness } from '../../../packages/db/test/harness';
import { ONECLICK } from '../src/modules/deposits.resolver';
import { seedKit, seedUser, startApp, startInfra, token, type TestEnv } from './setup';

const keys = generateKeyPairSync('ed25519');
const QUOTE_KEY = ed25519KeyString(keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32));
const PAYER = 'uid-fee-payer-1';
const FRIEND = 'uid-fee-friend1';
const ACCOUNT = 'u-feepayer01.obibajk.near';
const FRIEND_ACCOUNT = 'u-feefriend1.obibajk.near';
const DEPOSIT = 'd'.repeat(64);
const BASE_ADDRESS = '0x52908400098527886E0F7030069857D2E4169EE7';
const FEE = [{ recipient: 'fees.test.near', fee: 100 }];
const QUOTE = 'mutation($input: PrepareWithdrawalInput!) { quoteWithdrawal(input: $input) { amountIn amountOut minAmountOut totalDebit fees { appFeeBps obibaFee providerSpreadUsd amountInUsd amountOutUsd } } }';
const PREPARE = 'mutation($input: PrepareWithdrawalInput!) { prepareWithdrawal(input: $input) { withdrawal { withdrawalId amountOut fees { appFeeBps obibaFee } } op { receiver amount } } }';
const TRANSFER = 'mutation($input: PrepareTransferInput!) { prepareTransfer(input: $input) { receiver amount } }';
const INVOICE = 'mutation($input: CreateInvoiceInput!) { createInvoice(input: $input) { invoiceId amount feeBps } }';
const START = 'mutation($input: StartInvoicePaymentInput!) { startInvoicePayment(input: $input) { paymentId } }';

let db: Harness;
let redis: StartedTestContainer;
let env: TestEnv;
let asked: QuoteRequest[] = [];
let tamper: unknown = null;
let deposit = 0;

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const b58 = (bytes: Buffer) => {
  let out = '';
  for (let v = BigInt(`0x${bytes.toString('hex')}`); v > 0n; v /= 58n) out = B58[Number(v % 58n)] + out;
  return '1'.repeat(bytes.findIndex((b) => b !== 0)) + out;
};

beforeAll(async () => {
  ({ db, redis } = await startInfra());
  env = await startApp(db, redis, {
    ONECLICK_QUOTE_PUBLIC_KEY: QUOTE_KEY,
    ONECLICK_FEE_RECIPIENT: 'fees.test.near',
    INVOICE_CROSSCHAIN: 'true',
    WITHDRAW_DESTINATIONS: JSON.stringify([{ key: 'USDC_BASE', label: 'USDC on Base', chain: 'evm', network: 'base', assetId: 'nep141:base-usdc', tokenAddress: BASE_ADDRESS.toLowerCase(), decimals: 6, confirmations: 3 }]),
    DEPOSIT_ORIGINS: JSON.stringify([{ key: 'USDC_BASE', label: 'USDC on Base', chain: 'evm', network: 'base', assetId: 'nep141:base-usdc', signedAssetIds: ['nep141:base-usdc'], decimals: 6, minUsd: 2 }]),
  });
  const provider = env.app.get<{ quote(body: QuoteRequest): Promise<unknown> }>(ONECLICK, { strict: false });
  provider.quote = async (body) => {
    asked.push(body);
    const bps = BigInt(body.appFees?.[0]?.fee ?? 0);
    const given = BigInt(body.amount);
    const out = body.swapType === 'EXACT_OUTPUT' ? given : (given * (10_000n - bps)) / 10_000n;
    const min = (out * BigInt(10_000 - body.slippageTolerance)) / 10_000n;
    const address = body.originAsset === 'nep141:base-usdc' ? `0x${(++deposit).toString(16).padStart(40, '1')}` : `${DEPOSIT.slice(0, 60)}${(++deposit).toString(16).padStart(4, '0')}`;
    env.chain.registered.add(address);
    const quoteRequest = { ...body, appFees: body.appFees ?? [] };
    const quote = { depositAddress: body.dry ? undefined : address, amountIn: body.amount, minAmountIn: body.amount, amountOut: out.toString(), minAmountOut: min.toString(), amountInUsd: (Number(given) / 1e6).toString(), amountOutUsd: (Number(out) / 1e6 - 0.02).toFixed(4), deadline: body.deadline, timeEstimate: 20 };
    const unsigned = { quote, quoteRequest, signature: '', timestamp: new Date().toISOString() };
    const signature = `ed25519:${b58(sign(null, Buffer.from(quoteHash(unsigned as never)), keys.privateKey))}`;
    return { ...unsigned, signature, quoteRequest: tamper === null ? quoteRequest : { ...quoteRequest, appFees: tamper } };
  };
  await seedUser(db, PAYER, { account: ACCOUNT, handle: 'feepayer', merchant: true });
  await seedUser(db, FRIEND, { account: FRIEND_ACCOUNT, handle: 'feefriend' });
  await seedKit(db, PAYER);
  for (const a of [ACCOUNT, FRIEND_ACCOUNT, 'outside.near']) env.chain.registered.add(a);
  env.chain.balances.set(ACCOUNT, 100_000_000n);
});
afterAll(async () => {
  await env?.close();
  await redis?.stop();
  await db?.stop();
});
beforeEach(() => {
  asked = [];
  tamper = null;
});

const gql = (query: string, input: Record<string, unknown>) => request(env.app.getHttpServer()).post('/graphql').set('content-type', 'application/json').set('authorization', token(PAYER)).send({ query, variables: { input } });
const code = (res: request.Response) => res.body?.errors?.[0]?.extensions?.code;

it.each([['USDC_BASE', BASE_ADDRESS], ['USDC_NEAR', 'outside.near']])('shows and charges exactly 1%% on a withdrawal to %s', async (destination, recipientAddress) => {
  const input = { amount: '50', destination, recipientAddress };
  const q = (await gql(QUOTE, input)).body.data.quoteWithdrawal;
  expect(q).toMatchObject({ amountIn: '50000000', totalDebit: '50000000', amountOut: '49500000', fees: { appFeeBps: 100, obibaFee: '500000', amountInUsd: '50', providerSpreadUsd: '0.02' } });
  const p = (await gql(PREPARE, input)).body.data.prepareWithdrawal;
  expect(p.op.amount).toBe('50000000');
  expect(asked.map((b) => b.appFees)).toEqual([FEE, FEE]);
  const row = (await db.admin.query("select state, fee_units::text as fee, recipient from ops.fee_charges where source = 'withdrawal' and source_id = $1", [p.withdrawal.withdrawalId])).rows;
  expect(row).toEqual([{ state: 'PENDING', fee: '500000', recipient: 'fees.test.near' }]);
});

it('refuses a quote whose fee is missing, higher, doubled or paid to someone else', async () => {
  for (const bad of [[], [{ recipient: 'fees.test.near', fee: 300 }], [...FEE, ...FEE], [{ recipient: 'thief.near', fee: 100 }]]) {
    tamper = bad;
    expect(code(await gql(PREPARE, { amount: '5', destination: 'USDC_BASE', recipientAddress: BASE_ADDRESS }))).toBe('SERVICE_PAUSED');
    const why = await db.admin.query("select details->>'reason' as reason from audit.log where action = 'withdrawal.quote' order by id desc limit 1");
    expect(why.rows[0].reason).toBe('field:appFees');
  }
  expect((await db.admin.query("select count(*)::int as n from ops.withdrawals where amount_in = 5000000")).rows[0].n).toBe(0);
});

it('accepts the provider adding its own small fee, and never calls it an Obiba fee', async () => {
  tamper = [...FEE, { recipient: PROVIDER_FEE_RECIPIENT, fee: 20 }];
  const q = (await gql(QUOTE, { amount: '50', destination: 'USDC_BASE', recipientAddress: BASE_ADDRESS })).body.data.quoteWithdrawal;
  expect(q.fees).toMatchObject({ appFeeBps: 100, obibaFee: '500000' });
});

it('keeps sends between Obiba users free and will not let an outside transfer skip the fee', async () => {
  const sent = await gql(TRANSFER, { amount: '5', toAccount: FRIEND_ACCOUNT });
  expect(sent.body.data.prepareTransfer).toEqual({ receiver: FRIEND_ACCOUNT, amount: '5000000' });
  expect(asked).toEqual([]);
  expect(code(await gql(TRANSFER, { amount: '5', toAccount: 'outside.near' }))).toBe('BAD_INPUT');
  expect(code(await gql(PREPARE, { amount: '5', destination: 'USDC_NEAR', recipientAddress: FRIEND_ACCOUNT }))).toBe('BAD_INPUT');
});

it('charges a business payment once, in the payment contract and not again on the way in', async () => {
  const made = (await gql(INVOICE, { amount: '10', expiresInMinutes: 60 })).body.data.createInvoice;
  expect(made.feeBps).toBe(100);
  const paid = await gql(START, { invoiceId: made.invoiceId, origin: 'USDC_BASE', refundAddress: BASE_ADDRESS });
  expect(paid.body.errors).toBeUndefined();
  expect(asked).toHaveLength(1);
  expect(asked[0]!.appFees).toBeUndefined();
});

it('uses a newly approved fee straight away, for both kinds', async () => {
  for (const [kind, bps] of [['WITHDRAWAL', 50], ['BUSINESS_COLLECTION', 25]] as const) {
    const id = (await db.as.ops.query("select ops.propose_fee_change($1, $2, 'Test change', 'a@x.com') as id", [kind, bps])).rows[0].id;
    await db.as.ops.query("select ops.decide_fee_change($1, true, 'b@x.com')", [id]);
  }
  expect((await gql(QUOTE, { amount: '50', destination: 'USDC_BASE', recipientAddress: BASE_ADDRESS })).body.data.quoteWithdrawal.fees).toMatchObject({ appFeeBps: 50, obibaFee: '250000' });
  expect((await gql(INVOICE, { amount: '10', expiresInMinutes: 60 })).body.data.createInvoice.feeBps).toBe(25);
});

it('moves Public money into Confidential once, for the agreed amount, and never for someone else', async () => {
  const fund = (operationId: string, as = PAYER) => request(env.app.getHttpServer()).post('/graphql').set('content-type', 'application/json').set('authorization', token(as))
    .send({ query: 'mutation($o: ID!) { prepareSavingsFunding(operationId: $o) { opId receiver amount expiresAtNs } }', variables: { o: operationId } });
  const address = 'e'.repeat(64);
  const id = '11111111-1111-4111-8111-111111111111';
  env.chain.registered.add(address);
  await db.admin.query("insert into ops.savings_earn_signers(uid, public_key, signer_id) values ($1, 'ed25519:test', $2)", [PAYER, 'f'.repeat(64)]);
  await db.admin.query(
    `insert into ops.savings_earn_operations(id, uid, request_key, verb, state, origin_key, origin_asset_id, destination_asset_id, amount_units, quoted_out_units, min_out_units, decimals, recipient_address, refund_address, deposit_address, signed_quote_json, requested_deadline, quote_deadline)
     values ($1, $2, $1, 'ADD', 'PREPARED', 'PUBLIC_BALANCE', 'a', 'a', '15000000', '15000000', '15000000', 6, $3, $4, $5, '{}', now() + interval '8 minutes', now() + interval '8 minutes')`, [id, PAYER, 'f'.repeat(64), ACCOUNT, address]);
  expect(code(await fund(id, FRIEND))).toBe('EXPIRED');
  const res = await fund(id);
  expect(res.body.data.prepareSavingsFunding).toMatchObject({ receiver: address, amount: '15000000' });
  expect(Number(BigInt(res.body.data.prepareSavingsFunding.expiresAtNs) / 1_000_000n)).toBeLessThan(Date.now() + 8 * 60_000);
  const second = (await fund(id)).body.data.prepareSavingsFunding;
  const submit = (opId: string) => db.admin.query("update ops.prepared_ops set status = 'SUBMITTED' where op_id = $1", [opId]);
  await submit(res.body.data.prepareSavingsFunding.opId);
  await expect(submit(second.opId)).rejects.toThrow('SAVINGS_FUNDING_USED');
  expect(code(await fund(id))).toBe('CONFLICT');
  await db.admin.query("update ops.savings_earn_operations set state = 'EXPIRED' where id = $1", [id]);
  expect(code(await fund(id))).toBe('EXPIRED');
});
