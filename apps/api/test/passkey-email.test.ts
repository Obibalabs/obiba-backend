import 'reflect-metadata';
import { PasskeysResolver } from '../src/modules/passkeys.resolver';

const database = { connect: jest.fn(), query: jest.fn() };
const guardian = { deviceChange: jest.fn() };
const resolver = new PasskeysResolver(database as never, {} as never, guardian as never, {} as never, {} as never, {} as never, {} as never);
const req = { identity: { uid: 'uid-new', email: 'new@example.com', emailVerified: false, authTime: 0, secondFactor: null, provider: 'password' }, headers: {} };

describe('adding a passkey before the email is confirmed', () => {
  it('says so before the person is asked for a fingerprint', async () => {
    await expect(resolver.beginPasskeyRegistration(req as never)).rejects.toMatchObject({ extensions: { code: 'EMAIL_NOT_VERIFIED' } });
  });

  it('never stores the passkey or asks the guardian', async () => {
    await expect(resolver.finishPasskeyRegistration(req as never, {} as never)).rejects.toMatchObject({ extensions: { code: 'EMAIL_NOT_VERIFIED' } });
    expect(database.connect).not.toHaveBeenCalled();
    expect(guardian.deviceChange).not.toHaveBeenCalled();
  });
});
