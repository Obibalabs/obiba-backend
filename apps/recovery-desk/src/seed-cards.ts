import { createHash, randomBytes } from 'node:crypto';
import { DeskKeys } from './keys';

const HOLDERS = 3;
const NEEDED = 2;
const LETTERS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const EXP: number[] = [];
const LOG: number[] = [];
for (let i = 0, x = 1; i < 255; i++) {
  EXP[i] = x;
  LOG[x] = i;
  x ^= (x << 1) ^ (x & 0x80 ? 0x11b : 0);
  x &= 0xff;
}
const times = (a: number, b: number) => (a && b ? EXP[(LOG[a]! + LOG[b]!) % 255]! : 0);
const over = (a: number, b: number) => (a ? EXP[(LOG[a]! + 255 - LOG[b]!) % 255]! : 0);

function encode(bytes: Uint8Array): string {
  let [bits, size, out] = [0, 0, ''];
  for (const b of bytes) {
    bits = (bits << 8) | b;
    size += 8;
    while (size >= 5) {
      size -= 5;
      out += LETTERS[(bits >> size) & 31];
    }
    bits &= (1 << size) - 1;
  }
  return size ? out + LETTERS[(bits << (5 - size)) & 31] : out;
}

function decode(text: string, length: number): Buffer {
  const clean = text.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  const out: number[] = [];
  let [bits, size] = [0, 0];
  for (const c of clean) {
    const v = LETTERS.indexOf(c);
    if (v < 0) throw new Error('the card has a letter that does not belong');
    bits = (bits << 5) | v;
    size += 5;
    if (size >= 8) {
      size -= 8;
      out.push((bits >> size) & 255);
      bits &= (1 << size) - 1;
    }
  }
  if (out.length !== length || bits !== 0) throw new Error('the card is incomplete');
  return Buffer.from(out);
}

const sum = (b: Uint8Array) => createHash('sha256').update('obiba-desk-card/v1').update(b).digest().subarray(0, 4);
const seedMark = (seed: Uint8Array) => createHash('sha256').update(new DeskKeys(seed).publicKey).digest().subarray(0, 4);

export function makeCards(seed: Uint8Array): string[] {
  if (seed.length !== 32) throw new Error('a seed is 32 bytes');
  const slope = randomBytes(32);
  const mark = seedMark(seed);
  return Array.from({ length: HOLDERS }, (_, i) => {
    const x = i + 1;
    const body = Buffer.concat([Buffer.from([x]), mark, Buffer.from(seed.map((v, k) => v ^ times(slope[k]!, x)))]);
    return encode(Buffer.concat([body, sum(body)])).match(/.{1,5}/g)!.join('-');
  });
}

function readCard(card: string): { x: number; mark: string; part: Buffer } {
  const raw = decode(card, 41);
  const body = raw.subarray(0, 37);
  if (!raw.subarray(37).equals(sum(body))) throw new Error('the card was copied wrongly');
  const x = body[0]!;
  if (x < 1 || x > HOLDERS) throw new Error('the card number is wrong');
  return { x, mark: body.subarray(1, 5).toString('hex'), part: body.subarray(5) };
}

export function joinCards(cards: readonly string[]): Buffer {
  const [a, b] = cards.map(readCard);
  if (cards.length !== NEEDED || !a || !b || a.x === b.x) throw new Error('use two different cards');
  if (a.mark !== b.mark) throw new Error('the cards belong to different seeds');
  const gap = a.x ^ b.x;
  const [left, right] = [over(b.x, gap), over(a.x, gap)];
  const seed = Buffer.from(a.part.map((v, i) => times(v, left) ^ times(b.part[i]!, right)));
  if (seedMark(seed).toString('hex') !== a.mark) throw new Error('the cards do not rebuild the seed');
  return seed;
}
