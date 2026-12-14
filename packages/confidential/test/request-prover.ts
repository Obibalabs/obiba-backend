import { randomBytes } from 'node:crypto';
import { H, Q, challenge, commit, mul, pointFromHex, pointToHex, type RequestContext } from '../src/personal/request-proof';

export function commitmentHex(v: bigint, r: bigint): string {
  return pointToHex(commit(v, r)!);
}

export function randomScalar(): bigint {
  for (;;) {
    const k = BigInt(`0x${randomBytes(32).toString('hex')}`) >> 2n;
    if (k > 0n && k < Q) return k;
  }
}

export function proveRequestAmount(ctx: RequestContext, cTransfer: string, v: bigint, blind: bigint): string {
  const c = pointFromHex(cTransfer)!;
  const k = randomScalar();
  const r = mul(H, k)!;
  const e = challenge(ctx, c, r, v);
  return pointToHex(r) + (((k + e * blind) % Q + Q) % Q).toString(16).padStart(64, '0');
}
