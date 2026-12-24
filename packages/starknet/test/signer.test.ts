import { isOutOfGas, relayerFailureText } from '../src/signer';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AccountRelayerSubmitter,
  STARKNET_MAINNET_CHAIN_ID,
  STARKNET_SEPOLIA_CHAIN_ID,
  loadStarknetRelayerKey,
  parseStarknetPrivateKey,
  starknetNetworkForChainId,
} from '../src';

const SAMPLE_KEY = '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

describe('Starknet relayer signer loader and validation', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'obiba-sn-signer-'));

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('maps Starknet Sepolia and Mainnet chain IDs strictly', () => {
    expect(starknetNetworkForChainId(STARKNET_SEPOLIA_CHAIN_ID)).toBe('starknet-sepolia');
    expect(starknetNetworkForChainId(STARKNET_MAINNET_CHAIN_ID)).toBe('starknet');
    expect(() => starknetNetworkForChainId('0x1234')).toThrow('Unsupported Starknet chain ID');
  });

  test('validates private key format and Stark curve bounds', () => {
    expect(parseStarknetPrivateKey(`  ${SAMPLE_KEY}\n`)).toBe(
      '0x123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    );
    expect(() => parseStarknetPrivateKey('0x0')).toThrow('curve bounds');
    expect(() => parseStarknetPrivateKey('not-a-key')).toThrow('format');
    expect(() =>
      parseStarknetPrivateKey('0x0800000000000010ffffffffffffffffb781126dcae7b2321e66a241adc64d2f'),
    ).toThrow('curve bounds');
  });

  test('loads key from systemd credential directory with strict permissions', () => {
    const credFile = path.join(tmpDir, 'starknet_relayer_key');
    fs.writeFileSync(credFile, `${SAMPLE_KEY}\n`, { mode: 0o400 });
    const loaded = loadStarknetRelayerKey({ credentialsDir: tmpDir, nodeEnv: 'production' });
    expect(loaded).not.toBeNull();
    expect(loaded?.source).toBe('credential');
    expect(loaded?.privateKey).toBe(parseStarknetPrivateKey(SAMPLE_KEY));
  });

  test('rejects overly permissive key files', () => {
    const looseFile = path.join(tmpDir, 'loose.key');
    fs.writeFileSync(looseFile, `${SAMPLE_KEY}\n`, { mode: 0o644 });
    fs.chmodSync(looseFile, 0o644);
    expect(() => loadStarknetRelayerKey({ keyFile: looseFile, nodeEnv: 'production' })).toThrow(
      'permissions are too open',
    );
  });

  test('rejects env private key in production and allows in development', () => {
    expect(() =>
      loadStarknetRelayerKey({ privateKeyEnv: SAMPLE_KEY, nodeEnv: 'production', credentialsDir: path.join(tmpDir, 'empty') }),
    ).toThrow('credential or key file');
    const dev = loadStarknetRelayerKey({ privateKeyEnv: SAMPLE_KEY, nodeEnv: 'development', credentialsDir: path.join(tmpDir, 'empty') });
    expect(dev?.source).toBe('env');
  });

  test('derives deterministic Stark public key and rejects unsupported chain ID on construction', () => {
    const submitter = new AccountRelayerSubmitter({
      rpcUrl: 'https://starknet-sepolia.invalid',
      chainId: STARKNET_SEPOLIA_CHAIN_ID,
      relayerAddress: '0x034a3f65798063400a648f59773e7557c1c9ab99a5558b7d8dcb2193a15b5f07',
      privateKey: SAMPLE_KEY,
    });
    expect(submitter.chainId).toBe(STARKNET_SEPOLIA_CHAIN_ID);
    expect(submitter.publicKey).toMatch(/^0x[0-9a-f]{1,64}$/);
    expect(
      () =>
        new AccountRelayerSubmitter({
          rpcUrl: 'https://starknet-sepolia.invalid',
          chainId: '0xdeadbeef',
          relayerAddress: '0x034a3f65798063400a648f59773e7557c1c9ab99a5558b7d8dcb2193a15b5f07',
          privateKey: SAMPLE_KEY,
        }),
    ).toThrow('Unsupported Starknet chain ID');
  });
});

describe('relayer failure text', () => {
  test('recognises a relayer that cannot cover the gas bounds', () => {
    const request = 'RPC: starknet_addInvokeTransaction with params {\n  "nonce": "0x9"\n}\n\n      ';
    expect(isOutOfGas(new Error(request + '55: Account validation failed: "Resources bounds ({ l1_gas: { max_amount: 0, max_price_per_unit: 41200059165483 }, l2_gas: { max_amount: 822288960, max_price_per_unit: 23054316867 }, l1_data_gas: { max_amount: 1200, max_price_per_unit: 898540024 } }) exceed balance (1652673373661449792)."'))).toBe(true);
    expect(isOutOfGas(new Error(request + '54: Account balance is smaller than the transaction\'s maximal fee'))).toBe(true);
    expect(isOutOfGas(new Error(request + '52: Invalid transaction nonce'))).toBe(false);
    expect(isOutOfGas(new Error(request + '41: Transaction execution error: "ERC20: transfer amount exceeds balance"'))).toBe(false);
  });

  test('keeps the reason instead of the request that failed', () => {
    const raw = 'RPC: starknet_addInvokeTransaction with params {\n  "nonce": "0x9"\n}\n\n 54: Account balance is smaller than the transaction\'s maximal fee: undefined';
    expect(relayerFailureText(raw)).toBe("54: Account balance is smaller than the transaction's maximal fee: undefined");
    expect(relayerFailureText('Starknet relayer account contract is not deployed')).toBe('Starknet relayer account contract is not deployed');
  });
});
