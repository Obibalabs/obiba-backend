import { randomBytes } from 'node:crypto';
import { closeSync, openSync, writeSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { readSeed } from './config';
import { DeskKeys } from './keys';
import { joinCards, makeCards } from './seed-cards';

const HELP = `seed create <seed file>            make a new seed and show its three cards once
seed check <seed file>             type two cards and confirm they rebuild this seed
seed restore <seed file>           type two cards and write the seed again
seed show <seed file>              show the public keys of a seed`;

function save(file: string, seed: Uint8Array): void {
  const fd = openSync(file, 'wx', 0o600);
  try {
    writeSync(fd, Buffer.from(seed).toString('hex'));
  } finally {
    closeSync(fd);
  }
}

async function askCards(): Promise<Buffer> {
  const ask = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return joinCards([await ask.question('First card: '), await ask.question('Second card: ')]);
  } finally {
    ask.close();
  }
}

const identity = (seed: Uint8Array) => {
  const k = new DeskKeys(seed);
  return JSON.stringify({ publicKey: k.publicKey, boxKey: k.boxPublic, starkKey: k.starkPublic });
};

export async function seedCommand(argv: readonly string[], out: (line: string) => void): Promise<void> {
  const [action, file] = argv;
  if (!file || argv.length !== 2) throw new Error(HELP);
  if (action === 'create') {
    if (!process.stdout.isTTY) throw new Error('run this in a terminal so the cards are not saved to a log');
    const seed = randomBytes(32);
    save(file, seed);
    makeCards(seed).forEach((card, i) => out(`Card ${i + 1} of 3\n${card}\n`));
    out('Write each card on paper. Give each to a different person. Any two rebuild the seed.');
    out(identity(seed));
  } else if (action === 'check') {
    if (!(await askCards()).equals(readSeed(file))) throw new Error('these cards are for another seed');
    out('The cards rebuild this seed.');
  } else if (action === 'restore') {
    const seed = await askCards();
    save(file, seed);
    out(identity(seed));
  } else if (action === 'show') out(identity(readSeed(file)));
  else throw new Error(HELP);
}

if (require.main === module) {
  seedCommand(process.argv.slice(2), (l) => void process.stdout.write(`${l}\n`)).catch((err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : 'failed'}\n`);
    process.exit(1);
  });
}
