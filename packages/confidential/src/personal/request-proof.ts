import { createHash } from 'node:crypto';

export const P = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001n;
export const Q = 0x30644e72e131a029b85045b68181585d97816a916871ca8d3c208c16d87cfd47n;
const B = P - 17n;

export interface Point {
  x: bigint;
  y: bigint;
}

export const G: Point = { x: 0x083e7911d835097629f0067531fc15cafd79a89beecb39903f69572c636f4a5an, y: 0x1a7f5efaad7f315c25a918f30cc8d7333fccab7ad7c90f14de81bcc528f9935dn };
export const H: Point = { x: 0x054aa86a73cb8a34525e5bbed6e43ba1198e860f5f3950268f71df4591bde402n, y: 0x209dcfbf2cfb57f9f6046f44d71ac6faf87254afc7407c04eb621a6287cac126n };

const TAG = 'obiba/request-payment/v1';

type Jacobian = [bigint, bigint, bigint];

const mod = (a: bigint, m: bigint) => {
  const r = a % m;
  return r < 0n ? r + m : r;
};

function inv(a: bigint, m: bigint): bigint {
  let [r0, r1] = [mod(a, m), m];
  let [s0, s1] = [1n, 0n];
  while (r1 !== 0n) {
    const q = r0 / r1;
    [r0, r1] = [r1, r0 - q * r1];
    [s0, s1] = [s1, s0 - q * s1];
  }
  if (r0 !== 1n) throw new Error('not invertible');
  return mod(s0, m);
}

export function onCurve(p: Point): boolean {
  return p.x >= 0n && p.x < P && p.y >= 0n && p.y < P && mod(p.y * p.y - p.x * p.x * p.x - B, P) === 0n;
}

function double([x, y, z]: Jacobian): Jacobian {
  if (z === 0n || y === 0n) return [0n, 1n, 0n];
  const yy = mod(y * y, P);
  const s = mod(4n * x * yy, P);
  const m = mod(3n * x * x, P);
  const x3 = mod(m * m - 2n * s, P);
  return [x3, mod(m * (s - x3) - 8n * yy * yy, P), mod(2n * y * z, P)];
}

function add(a: Jacobian, b: Jacobian): Jacobian {
  if (a[2] === 0n) return b;
  if (b[2] === 0n) return a;
  const z1z1 = mod(a[2] * a[2], P);
  const z2z2 = mod(b[2] * b[2], P);
  const u1 = mod(a[0] * z2z2, P);
  const u2 = mod(b[0] * z1z1, P);
  const s1 = mod(a[1] * b[2] * z2z2, P);
  const s2 = mod(b[1] * a[2] * z1z1, P);
  if (u1 === u2) return s1 === s2 ? double(a) : [0n, 1n, 0n];
  const h = mod(u2 - u1, P);
  const r = mod(s2 - s1, P);
  const hh = mod(h * h, P);
  const hhh = mod(h * hh, P);
  const v = mod(u1 * hh, P);
  const x3 = mod(r * r - hhh - 2n * v, P);
  return [x3, mod(r * (v - x3) - s1 * hhh, P), mod(a[2] * b[2] * h, P)];
}

function affine([x, y, z]: Jacobian): Point | null {
  if (z === 0n) return null;
  const zi = inv(z, P);
  const zi2 = mod(zi * zi, P);
  return { x: mod(x * zi2, P), y: mod(y * zi2 * zi, P) };
}

const jac = (p: Point): Jacobian => [p.x, p.y, 1n];

function mulJ(p: Jacobian, k: bigint): Jacobian {
  let acc: Jacobian = [0n, 1n, 0n];
  for (let i = BigInt(k.toString(2).length - 1); i >= 0n; i--) {
    acc = double(acc);
    if ((k >> i) & 1n) acc = add(acc, p);
  }
  return acc;
}

export function mul(p: Point, k: bigint): Point | null {
  return affine(mulJ(jac(p), mod(k, Q)));
}

export function combine(terms: Array<[Point, bigint]>): Point | null {
  return affine(terms.reduce<Jacobian>((acc, [p, k]) => add(acc, mulJ(jac(p), mod(k, Q))), [0n, 1n, 0n]));
}

export function commit(v: bigint, r: bigint): Point | null {
  return combine([[G, v], [H, r]]);
}

const hex = (n: bigint, bytes: number) => n.toString(16).padStart(bytes * 2, '0');

export function pointToHex(p: Point): string {
  return hex(p.x, 32) + hex(p.y, 32);
}

export function pointFromHex(s: string): Point | null {
  if (!/^[0-9a-f]{128}$/.test(s)) return null;
  const p = { x: BigInt(`0x${s.slice(0, 64)}`), y: BigInt(`0x${s.slice(64)}`) };
  return onCurve(p) ? p : null;
}

export interface RequestContext {
  passphrase: string;
  token: string;
  from: string;
  to: string;
  requestId: string;
}

function frame(parts: Buffer[]): Buffer {
  return Buffer.concat(parts.flatMap((p) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(p.length);
    return [len, p];
  }));
}

export function challenge(ctx: RequestContext, c: Point, r: Point, v: bigint): bigint {
  const data = frame([Buffer.from(TAG), Buffer.from(ctx.passphrase), Buffer.from(ctx.token), Buffer.from(ctx.from), Buffer.from(ctx.to), Buffer.from(ctx.requestId),
    Buffer.from(pointToHex(c), 'hex'), Buffer.from(pointToHex(r), 'hex'), Buffer.from(hex(v, 32), 'hex')]);
  return mod(BigInt(`0x${createHash('sha512').update(data).digest('hex')}`), Q);
}

export function verifyRequestAmount(ctx: RequestContext, cTransfer: string, v: bigint, proof: string): boolean {
  if (!/^[0-9a-f]{192}$/.test(proof) || v <= 0n || v >= 1n << 127n) return false;
  const c = pointFromHex(cTransfer);
  const r = pointFromHex(proof.slice(0, 128));
  const s = BigInt(`0x${proof.slice(128)}`);
  if (!c || !r || s === 0n || s >= Q) return false;
  const e = challenge(ctx, c, r, v);
  const lhs = mul(H, s);
  const rhs = combine([[r, 1n], [c, e], [G, mod(-e * v, Q)]]);
  return lhs !== null && rhs !== null && lhs.x === rhs.x && lhs.y === rhs.y;
}
