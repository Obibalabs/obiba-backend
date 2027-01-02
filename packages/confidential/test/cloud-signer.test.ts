import { EmailSink } from '../src/alerts';
import { cloudIdentity, signerAccounts } from '../src/business/near';

const seen: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
const real = global.fetch;
beforeEach(() => {
  seen.length = 0;
  global.fetch = (async (url: string, init: RequestInit) => {
    seen.push({ url: String(url), headers: init.headers as Record<string, string>, body: String(init.body ?? '') });
    return new Response(JSON.stringify({ accounts: ['a'.repeat(64)] }), { status: 200 });
  }) as typeof fetch;
});
afterAll(() => {
  global.fetch = real;
});

test('a cloud signer gets the service identity and its own token', async () => {
  expect(await signerAccounts('https://signer.run.app', 'own-token', async () => 'cloud')('b', 'o', 1)).toEqual(['a'.repeat(64)]);
  expect(seen[0]!.headers).toEqual({ authorization: 'Bearer own-token', 'x-serverless-authorization': 'Bearer cloud' });
});

test('only a cloud address asks for the service identity', async () => {
  expect(cloudIdentity('https://signer.example')).toBeNull();
  expect(cloudIdentity('https://signer.run.app')).not.toBeNull();
  await signerAccounts('http://127.0.0.1:9000', 'own-token')('b', 'o', 1);
  expect(seen[0]!.headers).toEqual({ authorization: 'Bearer own-token' });
});

test('an alert reaches each address in its own email and quiet ones are not sent', async () => {
  const sink = new EmailSink('key', 'Obiba <a@b.co>', ['x@b.co', 'y@b.co']);
  await sink.fire({ rule: 'r', severity: 'log', summary: 's', metrics: {}, at: 1 });
  expect(seen).toHaveLength(0);
  await sink.fire({ rule: 'r', severity: 'page', summary: 's', metrics: { step: 1 }, at: 1 });
  expect(seen.map((c) => JSON.parse(c.body).to)).toEqual([['x@b.co'], ['y@b.co']]);
});
