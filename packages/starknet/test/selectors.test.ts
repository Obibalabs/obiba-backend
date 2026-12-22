import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hash } from 'starknet';
import { SELECTORS, selectorFor } from '../src/selectors';

const DISCOVERY = join(__dirname, '..', 'strk20-runtime', 'discovery.mjs');

describe('Starknet selectors', () => {
  it('matches the on-chain selector for every name', () => {
    for (const [name, selector] of Object.entries(SELECTORS)) {
      expect([name, selector]).toEqual([name, hash.getSelectorFromName(name)]);
    }
  });

  it('covers every pool view the agent reads by name', () => {
    const source = readFileSync(DISCOVERY, 'utf8');
    const names = new Set(
      [...source.matchAll(/view\('([a-z_0-9]+)'/g)].map((match) => match[1] as string),
    );
    expect(names.size).toBeGreaterThan(0);
    for (const name of names) expect(() => selectorFor(name)).not.toThrow();
  });
});
