import { hash } from 'starknet';
import { CIRCLE_SEPOLIA_USDC, STARKNET_SEPOLIA_CHAIN_ID, deriveOnchainOpId, networkDrawAuthorization, networkDrawKey, normalizeHex, networkDrawPayload, savingsKeyAuthorization, splitU256 } from '../src';

const ACCOUNT = '0x' + '1'.repeat(47) + '2';
const GATEWAY = '0x' + '2'.repeat(47) + '3';
const CUSTODY = '0x' + '3'.repeat(47) + '4';
const OP_ID = '0x' + '4'.repeat(47) + '5';
const NONCE = '0x' + 'ab'.repeat(16);
const AMOUNT = 250_000_000n;
const EXPIRES = 1_900_000_000;

const request = (over: Partial<Parameters<typeof networkDrawAuthorization>[0]> = {}) =>
  networkDrawAuthorization({
    chainId: STARKNET_SEPOLIA_CHAIN_ID,
    asset: CIRCLE_SEPOLIA_USDC,
    gatewayAddress: GATEWAY,
    accountAddress: ACCOUNT,
    custodyAddress: CUSTODY,
    opId: OP_ID,
    amountUnits: AMOUNT,
    nonce: NONCE,
    executeBefore: EXPIRES,
    ...over,
  });

test('builds an approve plus gateway transfer the account can run from outside', () => {
  const { calls, calldata, digest, nonce } = request();
  const [low, high] = splitU256(AMOUNT);
  expect(calls).toEqual([
    { to: normalizeHex(CIRCLE_SEPOLIA_USDC.address), selector: hash.getSelectorFromName('approve'), calldata: [GATEWAY, low, high] },
    {
      to: GATEWAY,
      selector: hash.getSelectorFromName('public_transfer_external_idempotent'),
      calldata: [OP_ID, CUSTODY, low, high],
    },
  ]);
  expect(nonce).toBe(NONCE);
  expect(digest).toMatch(/^0x[0-9a-f]{1,64}$/);
  expect(calldata.slice(0, 5)).toEqual([
    '0x' + Buffer.from('ANY_CALLER', 'ascii').toString('hex'),
    NONCE,
    '0x0',
    '0x' + EXPIRES.toString(16),
    '0x2',
  ]);
  expect(calldata.slice(5)).toEqual([
    normalizeHex(CIRCLE_SEPOLIA_USDC.address), hash.getSelectorFromName('approve'), '0x3', GATEWAY, low, high,
    GATEWAY, hash.getSelectorFromName('public_transfer_external_idempotent'), '0x4', OP_ID, CUSTODY, low, high,
  ]);
});

test('asks for the same signature whether or not the nonce kept its leading zeros', () => {
  const sign = (nonce: string) => request({ nonce, opId: deriveOnchainOpId(ACCOUNT, networkDrawKey(nonce)) });
  for (const nonce of ['0x0' + 'a'.repeat(31), '0x00' + 'b'.repeat(30), NONCE]) {
    const prepared = sign(nonce);
    expect(sign(prepared.nonce).digest).toBe(prepared.digest);
  }
  expect(() => networkDrawKey('not-a-nonce')).toThrow();
});

test('binds the signature to every part of the transfer', () => {
  const base = request().digest;
  expect(request({ amountUnits: AMOUNT + 1n }).digest).not.toBe(base);
  expect(request({ custodyAddress: GATEWAY.replace(/3$/, '9') }).digest).not.toBe(base);
  expect(request({ opId: '0x' + '5'.repeat(47) + '6' }).digest).not.toBe(base);
  expect(request({ nonce: '0x' + 'cd'.repeat(16) }).digest).not.toBe(base);
  expect(request({ executeBefore: EXPIRES + 1 }).digest).not.toBe(base);
  expect(request({ accountAddress: ACCOUNT.replace(/2$/, '7') }).digest).not.toBe(base);
  expect(request({ chainId: '0x534e5f4d41494e' }).digest).not.toBe(base);
});

test('refuses to send the money anywhere that is not external custody', () => {
  expect(() => request({ custodyAddress: ACCOUNT })).toThrow();
  expect(() => request({ custodyAddress: GATEWAY })).toThrow();
  expect(() => request({ custodyAddress: CIRCLE_SEPOLIA_USDC.address })).toThrow();
  expect(() => request({ custodyAddress: '0x0' })).toThrow();
  expect(() => request({ amountUnits: 0n })).toThrow();
  expect(() => request({ executeBefore: 0 })).toThrow();
});

test('appends the signature to the outside execution payload', () => {
  const { calldata } = request();
  const payload = networkDrawPayload({ accountAddress: ACCOUNT, calldata, signature: ['0x2', '0x9'] });
  expect(payload.entrypoint).toBe('execute_from_outside');
  expect(payload.contractAddress).toBe(ACCOUNT);
  expect(payload.calldata.slice(-3)).toEqual(['0x2', '0x2', '0x9']);
});

test('keeps the savings key authorization on the same outside execution format', () => {
  const proof = ['0x1', '0x2', '0x3', '0x4', '0x5'];
  const signed = savingsKeyAuthorization({ account: ACCOUNT, gateway: GATEWAY, proof, nonce: NONCE, expires: EXPIRES });
  expect(signed.calldata).toEqual([
    '0x' + Buffer.from('ANY_CALLER', 'ascii').toString('hex'),
    NONCE, '0x0', '0x' + EXPIRES.toString(16), '0x1',
    GATEWAY, hash.getSelectorFromName('register_confidential_key'), '0x5', ...proof,
  ]);
  expect(signed.digest).toBe(
    hash.computePoseidonHashOnElements([
      '0x' + Buffer.from('OBIBA_OUTSIDE_V1', 'ascii').toString('hex'),
      STARKNET_SEPOLIA_CHAIN_ID,
      ACCOUNT,
      '0x' + Buffer.from('ANY_CALLER', 'ascii').toString('hex'),
      NONCE,
      '0x0',
      '0x' + EXPIRES.toString(16),
      hash.computePoseidonHashOnElements([
        '0x' + Buffer.from('OBIBA_CALLS_V1', 'ascii').toString('hex'),
        '0x1',
        GATEWAY,
        hash.getSelectorFromName('register_confidential_key'),
        hash.computePoseidonHashOnElements(proof),
      ]),
    ]),
  );
});
