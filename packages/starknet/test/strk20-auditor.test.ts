import { randomBytes } from 'node:crypto';
import { ec } from 'starknet';
import { auditStrk20ViewingKey, openStrk20SealedKey, strk20AuditorPublicKey } from '../src/strk20-auditor';
import { strk20Poseidon, strk20PublicKey } from '../src/strk20-shield-policy';

const PRIME = 2n ** 251n + 17n * 2n ** 192n + 1n;
const POOL = '0x111';
const ACCOUNT = '0x222';
const key = () => '0x' + (BigInt('0x' + randomBytes(31).toString('hex')) + 1n).toString(16);
const hex = (value: string) => BigInt(value).toString(16).padStart(64, '0');

function seal(viewingKey: string, auditorPublicKey: string) {
  const once = key();
  const point = '02' + hex(auditorPublicKey);
  const shared = BigInt('0x' + Buffer.from(ec.starkCurve.getSharedSecret(hex(once), point).slice(1, 33)).toString('hex'));
  return {
    auditorPublicKey,
    ephemeralPublicKey: strk20AuditorPublicKey(once),
    sealedKey: '0x' + ((BigInt(strk20Poseidon('ENC_PRIVATE_KEY_TAG:V1', shared)) + BigInt(viewingKey)) % PRIME).toString(16),
  };
}

const chainWith = (sealed: ReturnType<typeof seal>, registered: string) => ({
  callContract: async (_pool: string, entrypoint: string) =>
    entrypoint === 'get_enc_private_key' ? [sealed.auditorPublicKey, sealed.ephemeralPublicKey, sealed.sealedKey] : [registered],
});

describe('pool auditor', () => {
  const auditor = key();
  const viewingKey = key();
  const sealed = seal(viewingKey, strk20AuditorPublicKey(auditor));

  it('opens the viewing key sealed to it at registration', async () => {
    expect(BigInt(openStrk20SealedKey(sealed, auditor))).toBe(BigInt(viewingKey));
    const opened = await auditStrk20ViewingKey(chainWith(sealed, strk20PublicKey(viewingKey)), POOL, ACCOUNT, auditor);
    expect(BigInt(opened)).toBe(BigInt(viewingKey));
  });

  it('refuses any other key', () => {
    expect(() => openStrk20SealedKey(sealed, key())).toThrow('STRK20 audit unavailable');
  });

  it('refuses a key that does not match the registered account', async () => {
    await expect(auditStrk20ViewingKey(chainWith(sealed, strk20PublicKey(key())), POOL, ACCOUNT, auditor)).rejects.toThrow('STRK20 audit unavailable');
  });

  it('refuses an account that never registered', async () => {
    await expect(auditStrk20ViewingKey(chainWith(sealed, '0x0'), POOL, ACCOUNT, auditor)).rejects.toThrow('STRK20 audit unavailable');
  });
});
