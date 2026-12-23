import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const harness = resolve(__dirname, 'fixtures/discovery-provider-harness.mjs');
const candidates = [process.env.STRK20_NODE24,
  process.env.HOME + '/.nvm/versions/node/v24.24.0/bin/node'].filter((path): path is string => typeof path === 'string');
const node24 = Number(process.versions.node.split('.')[0]) >= 24
  ? process.execPath : candidates.find((path) => existsSync(path));
const onNode24 = node24 ? describe : describe.skip;

type Report = {
  ok: boolean;
  keys?: string[];
  providerDiscoversNotes?: boolean;
  providerHasGetNote?: boolean;
  readerHasGetNote?: boolean;
  note?: { packed_value: string; token: string };
  error?: string;
};

onNode24('STRK20 discovery providerAt contract', () => {
  let report: Report;

  beforeAll(async () => {
    const { stdout } = await run(node24!, [harness], { timeout: 60_000 });
    report = JSON.parse(stdout.trim().split('\n').pop() ?? '{}') as Report;
  }, 90_000);

  it('loads against the SDK release the runtime pins', () => {
    expect(report.error).toBeUndefined();
    expect(report.ok).toBe(true);
  });

  it('hands back both the SDK provider and the raw pool reader', () => {
    expect(report.keys).toEqual(['provider', 'reader']);
    expect(report.providerDiscoversNotes).toBe(true);
  });

  it('does not expose get_note on the SDK provider, so the shield check must use the reader', () => {
    expect(report.providerHasGetNote).toBe(false);
    expect(report.readerHasGetNote).toBe(true);
  });

  it('reads a note through the reader', () => {
    expect(report.note).toEqual({ packed_value: '42', token: '7' });
  });
});
