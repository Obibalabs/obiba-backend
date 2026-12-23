import { webcrypto } from 'node:crypto';
import { Strk20CompatibilityMonitor, STRK20_PINS, strk20ProofFactsConformant } from '../src/strk20-compat';
import { createStrk20Approvals, createStrk20Vault } from '../src/strk20-custody';
import { strk20Pool } from '../src/strk20-pool';

const KEY_INFO = new TextEncoder().encode('obiba-strk20-viewing-key');
const decodeBase64 = (value: string) => Uint8Array.from(Buffer.from(value, 'base64'));
const encodeBase64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');

async function seal(agentPublicKey: string, viewingKey: Uint8Array) {
  const agentRaw = decodeBase64(agentPublicKey);
  const agent = await webcrypto.subtle.importKey('raw', agentRaw, { name: 'X25519' }, false, []);
  const ephemeral = (await webcrypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
  const epk = new Uint8Array(await webcrypto.subtle.exportKey('raw', ephemeral.publicKey));
  const shared = new Uint8Array(await webcrypto.subtle.deriveBits({ name: 'X25519', public: agent }, ephemeral.privateKey, 256));
  const salt = new Uint8Array(epk.length + agentRaw.length);
  salt.set(epk, 0);
  salt.set(agentRaw, epk.length);
  const material = await webcrypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveBits']);
  const secret = new Uint8Array(await webcrypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info: KEY_INFO }, material, 256));
  const aes = await webcrypto.subtle.importKey('raw', secret, { name: 'AES-GCM' }, false, ['encrypt']);
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv }, aes, viewingKey));
  return { epk: encodeBase64(epk), iv: encodeBase64(iv), ct: encodeBase64(sealed) };
}

const pool = strk20Pool('0x15f6ee7675ebdcc3fec295d44497733dadd3b98f93b17a056d2d363c286f4dd',
  '0x6d163f2b27df0f53c5b0d019366261ba8034af1bef949dee920a60fe58bcf83');

describe('strk20 viewing key vault', () => {
  it('unseals a key the device sealed and never exposes it afterwards', async () => {
    const vault = createStrk20Vault();
    const viewingKey = webcrypto.getRandomValues(new Uint8Array(32));
    await vault.seal('0xabc', await seal(vault.publicKey, viewingKey), 60_000);
    expect(Buffer.from(vault.take('0xabc'))).toEqual(Buffer.from(viewingKey));
    await vault.release('0xabc');
    expect(() => vault.take('0xabc')).toThrow();
  });

  it('rejects a tampered envelope', async () => {
    const vault = createStrk20Vault();
    const envelope = await seal(vault.publicKey, webcrypto.getRandomValues(new Uint8Array(32)));
    await expect(vault.seal('0xabc', { ...envelope, ct: encodeBase64(new Uint8Array(48)) }, 60_000)).rejects.toThrow();
    expect(() => vault.take('0xabc')).toThrow();
  });

  it('rejects an envelope of the wrong size', async () => {
    const vault = createStrk20Vault();
    const envelope = await seal(vault.publicKey, webcrypto.getRandomValues(new Uint8Array(32)));
    await expect(vault.seal('0xabc', { ...envelope, epk: encodeBase64(new Uint8Array(16)) }, 60_000)).rejects.toThrow();
  });

  it('expires a key after its lifetime', async () => {
    const vault = createStrk20Vault();
    await vault.seal('0xabc', await seal(vault.publicKey, webcrypto.getRandomValues(new Uint8Array(32))), -1);
    expect(() => vault.take('0xabc')).toThrow();
  });

  it('clears every key on shutdown', async () => {
    const vault = createStrk20Vault();
    await vault.seal('0xabc', await seal(vault.publicKey, webcrypto.getRandomValues(new Uint8Array(32))), 60_000);
    vault.clear();
    expect(() => vault.take('0xabc')).toThrow();
  });
});

describe('strk20 approvals', () => {
  it('resolves only the challenge the device signed', async () => {
    const approvals = createStrk20Approvals(5_000);
    const pending = approvals.request('user-1', { digest: '0x1', stage: 'SUBMIT' });
    expect((await approvals.list('user-1'))?.digest).toBe('0x1');
    await expect(approvals.approve('user-1', '0x2', ['0x2'])).rejects.toThrow();
    await approvals.approve('user-1', '0x1', ['0x2']);
    await expect(pending).resolves.toEqual(['0x2']);
    expect(await approvals.list('user-1')).toBeNull();
  });

  it('rejects a superseded request and a decline', async () => {
    const approvals = createStrk20Approvals(5_000);
    const first = approvals.request('user-1', { digest: '0x1', stage: 'SUBMIT' });
    const second = approvals.request('user-1', { digest: '0x3', stage: 'SUBMIT' });
    await expect(first).rejects.toThrow();
    await approvals.deny('user-1');
    await expect(second).rejects.toThrow();
  });

  it('times out when the device never answers', async () => {
    const approvals = createStrk20Approvals(10);
    await expect(approvals.request('user-1', { digest: '0x1', stage: 'PROOF' })).rejects.toThrow();
  });

  it('keeps users apart', async () => {
    const approvals = createStrk20Approvals(5_000);
    void approvals.request('user-1', { digest: '0x1', stage: 'SUBMIT' }).catch(() => undefined);
    expect(await approvals.list('user-2')).toBeNull();
    await expect(approvals.approve('user-2', '0x1', ['0x2'])).rejects.toThrow();
    await approvals.deny('user-1');
  });
});

describe('strk20 compatibility monitor', () => {
  const node = {
    getSpecVersion: async () => '0.10.3',
    getBlockProtocolVersion: async () => ({ number: 19_973_451, starknetVersion: '0.14.4' }),
    getClassHashAt: async () => pool.classHash,
  };
  const identity: { release: string; gitSha: string; circuitRevision: string } = {
    release: STRK20_PINS.proverRelease,
    gitSha: STRK20_PINS.proverGitSha + 'abc',
    circuitRevision: STRK20_PINS.proverCircuitRevision,
  };
  const healthy = (async () => new Response(JSON.stringify({ status: 'ok' }), { status: 200 })) as unknown as typeof fetch;

  const monitor = (overrides: Partial<typeof node> = {}, proverIdentity = identity, fetchImpl = healthy) =>
    new Strk20CompatibilityMonitor(
      { ...node, ...overrides } as never, { ...node, ...overrides } as never,
      'http://127.0.0.1:13000', proverIdentity, pool, fetchImpl);

  it('passes when the node, chain, pool and prover all match the pins', async () => {
    const report = await monitor().report();
    expect(report.checks.filter((check) => !check.ok).map((check) => check.name)).toEqual(['node.runtime']);
    expect(report.blockNumber).toBe(19_973_451);
  });

  it('fails when the chain moves off the pinned protocol version', async () => {
    const report = await monitor({ getBlockProtocolVersion: async () => ({ number: 1, starknetVersion: '0.15.0' }) }).report();
    expect(report.compatible).toBe(false);
    expect(report.checks.find((check) => check.name === 'chain.protocolVersion')?.ok).toBe(false);
  });

  it('fails when the prover circuit revision moves', async () => {
    const report = await monitor({}, { ...identity, circuitRevision: 'e0035ffc8e08da270b8cb4a71f3708af70c2c775' }).report();
    expect(report.checks.find((check) => check.name === 'prover.circuitRevision')?.ok).toBe(false);
  });

  it('fails when the prover is unreachable', async () => {
    const down = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
    const report = await monitor({}, identity, down).report();
    expect(report.checks.find((check) => check.name === 'prover.health')?.ok).toBe(false);
  });

  it('fails when the pool class hash changes', async () => {
    const report = await monitor({ getClassHashAt: async () => '0x1' }).report();
    expect(report.checks.find((check) => check.name === 'pool.classHash')?.ok).toBe(false);
  });

  it('refuses to run when a pin does not match', async () => {
    await expect(monitor({ getSpecVersion: async () => '0.9.0' }).requireCompatible()).rejects.toThrow();
  });

  it('accepts only nine conformant proof facts', () => {
    const facts = [STRK20_PINS.proofVersion, '0x2', STRK20_PINS.virtualOsProgramHash, '0x4', '0x5', '0x6', '0x7', '0x8', '0x9'];
    expect(strk20ProofFactsConformant(facts)).toBe(true);
    expect(strk20ProofFactsConformant(facts.slice(0, 8))).toBe(false);
    expect(strk20ProofFactsConformant(['0x50524f4f4631', ...facts.slice(1)])).toBe(false);
  });
});
