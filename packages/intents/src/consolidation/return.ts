import { SettlementError } from '../settlement';
import { byteArrayCalldata, FAST_FINALITY, type Fetch } from './index';

export interface ReturnNetwork {
  sourceNetwork: string;
  destinationNetwork: string;
  sourceDomain: number;
  destinationDomain: number;
  usdc: string;
  issuer: string;
  tokenMessenger: string;
  forwarder: string;
  forwarderId: string;
  messageTransmitter: string;
  attestationUrl: string;
}

export const RETURN_NETWORKS: Record<'testnet' | 'mainnet', Omit<ReturnNetwork, 'usdc'>> = {
  testnet: {
    sourceNetwork: 'starknet-sepolia', destinationNetwork: 'stellar-testnet', sourceDomain: 25, destinationDomain: 27,
    issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    tokenMessenger: '0x04bdde1e09a4b09a2f95d893d94a967b7717eb85a3f6deca8c080ee01fbc3370',
    forwarder: 'CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ',
    forwarderId: '0x3de86ac50b47eaf2840fe23e48179551660fd1072fba6f445d4a6bd7af4ab93e',
    messageTransmitter: 'CBJ6MTCKKZG73PMDZCJMSFRD7DQEMI4FKDH7CGDSV4W6FHCRBCQAVVJY',
    attestationUrl: 'https://iris-api-sandbox.circle.com',
  },
  mainnet: {
    sourceNetwork: 'starknet', destinationNetwork: 'stellar-mainnet', sourceDomain: 25, destinationDomain: 27,
    issuer: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
    tokenMessenger: '0x07d421b9ca8aa32df259965cda8acb93f7599f69209a41872ae84638b2a20f2a',
    forwarder: 'CBZL2IH7F6BIDAA3WBNXYKIXSATJGMSW7K5P5MJ6STX5RXN47TZJDF5T',
    forwarderId: '0x72bd20ff2f8281801bb05b7c29179026933256fabafeb13e94efd8ddbcfcf291',
    messageTransmitter: 'CACMENFFJPJMSDAJQLX4R7K3SFZIW2LJSE3R2UMLGSWHFHS353FVXAZV',
    attestationUrl: 'https://iris-api.circle.com',
  },
};

export const BURN_EVENT = '0x334e0593f2d255994450e54a8e24fe48aba50fd76f10b468924f7c08df61bb2';

export interface ReturnTransfer {
  id: string;
  burned: bigint;
  maxFee: bigint;
  sender: string;
  recipient: string;
}

const u256 = (value: bigint): string[] => ['0x' + (value & ((1n << 128n) - 1n)).toString(16), '0x' + (value >> 128n).toString(16)];

export function forwardingData(recipient: string, id: string): string {
  const tag = id.replace(/-/g, '').toLowerCase();
  if (!/^G[A-Z2-7]{55}$/.test(recipient) || !/^[0-9a-f]{32}$/.test(tag)) throw new SettlementError('QUOTE_UNAVAILABLE', 'Invalid transfer recipient.');
  const address = Buffer.from(recipient, 'utf8');
  const head = Buffer.alloc(32);
  head.writeUInt32BE(address.length, 28);
  return '0x' + Buffer.concat([head, address, Buffer.from(tag, 'hex')]).toString('hex');
}

export interface BurnLeg {
  sourceDomain: number;
  destinationDomain: number;
  usdc: string;
  tokenMessenger: string;
  attestationUrl: string;
  mintRecipient: string;
  destinationCaller: string;
  hook: string;
  burned: bigint;
  maxFee: bigint;
  sender: string;
}

export function burnCalls(leg: BurnLeg): Array<{ contractAddress: string; entrypoint: string; calldata: string[] }> {
  if (leg.burned <= leg.maxFee || leg.maxFee < 0n) throw new SettlementError('QUOTE_UNAVAILABLE', 'Invalid transfer amount.');
  return [
    { contractAddress: leg.usdc, entrypoint: 'approve', calldata: [leg.tokenMessenger, ...u256(leg.burned)] },
    {
      contractAddress: leg.tokenMessenger, entrypoint: 'deposit_for_burn_with_hook',
      calldata: [
        ...u256(leg.burned), '0x' + leg.destinationDomain.toString(16), ...u256(BigInt(leg.mintRecipient)), leg.usdc, ...u256(BigInt(leg.destinationCaller)),
        ...u256(leg.maxFee), '0x' + FAST_FINALITY.toString(16), ...byteArrayCalldata(leg.hook),
      ],
    },
  ];
}

export function burnMatches(leg: BurnLeg, data: string[]): boolean {
  const words = [
    ...u256(leg.burned), ...u256(BigInt(leg.mintRecipient)), '0x' + leg.destinationDomain.toString(16), null, null,
    ...u256(BigInt(leg.destinationCaller)), ...u256(leg.maxFee), ...byteArrayCalldata(leg.hook),
  ];
  return data.length === words.length && words.every((word, i) => word === null || BigInt(word) === BigInt(data[i]!));
}

export function returnLeg(net: ReturnNetwork, transfer: ReturnTransfer): BurnLeg {
  return {
    sourceDomain: net.sourceDomain, destinationDomain: net.destinationDomain, usdc: net.usdc, tokenMessenger: net.tokenMessenger, attestationUrl: net.attestationUrl,
    mintRecipient: net.forwarderId, destinationCaller: net.forwarderId, hook: forwardingData(transfer.recipient, transfer.id),
    burned: transfer.burned, maxFee: transfer.maxFee, sender: transfer.sender,
  };
}

export const returnCalls = (net: ReturnNetwork, transfer: ReturnTransfer) => burnCalls(returnLeg(net, transfer));

export const burnedFor = (net: ReturnNetwork, transfer: ReturnTransfer, data: string[]): boolean => burnMatches(returnLeg(net, transfer), data);

export async function returnFeeBps(net: Pick<ReturnNetwork, 'attestationUrl' | 'sourceDomain' | 'destinationDomain'>, fetchImpl: Fetch = fetch): Promise<number | null> {
  const res = await fetchImpl(`${net.attestationUrl}/v2/burn/USDC/fees/${net.sourceDomain}/${net.destinationDomain}`, {
    headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000), redirect: 'error',
  });
  if (!res.ok) return null;
  const body: unknown = await res.json();
  if (!Array.isArray(body)) return null;
  const fee = body.find((tier: { finalityThreshold?: unknown }) => tier?.finalityThreshold === FAST_FINALITY)?.minimumFee;
  return typeof fee === 'number' && fee >= 0 && fee <= 1000 ? Math.ceil(fee) : null;
}

export function readBurnMessage(leg: BurnLeg, message: string): { nonce: string; fee: bigint } | null {
  const hook = leg.hook.slice(2).toLowerCase();
  if (!/^0x[0-9a-f]+$/i.test(message) || message.length !== 2 + 376 * 2 + hook.length) return null;
  const hex = message.slice(2).toLowerCase();
  const at = (from: number, to: number) => BigInt('0x' + hex.slice(from * 2, to * 2));
  const fee = at(312, 344);
  const valid = at(0, 4) === 1n && at(4, 8) === BigInt(leg.sourceDomain) && at(8, 12) === BigInt(leg.destinationDomain) &&
    at(44, 76) === BigInt(leg.tokenMessenger) && at(108, 140) === BigInt(leg.destinationCaller) && at(148, 152) === 1n && at(152, 184) === BigInt(leg.usdc) &&
    at(184, 216) === BigInt(leg.mintRecipient) && at(216, 248) === leg.burned && at(248, 280) === BigInt(leg.sender) &&
    at(280, 312) === leg.maxFee && fee <= leg.maxFee && hex.slice(376 * 2) === hook;
  return valid && at(12, 44) > 0n ? { nonce: hex.slice(24, 88), fee } : null;
}

export const readReturnMessage = (net: ReturnNetwork, message: string, transfer: ReturnTransfer) => readBurnMessage(returnLeg(net, transfer), message);

export interface AttestedBurn {
  message: string;
  attestation: string;
  nonce: string;
  fee: bigint;
  deliveryTx: string | null;
}

export async function attestedBurn(leg: BurnLeg, burnTx: string, fetchImpl: Fetch = fetch): Promise<AttestedBurn | null> {
  const tx = '0x' + BigInt(burnTx).toString(16).padStart(64, '0');
  const res = await fetchImpl(`${leg.attestationUrl}/v2/messages/${leg.sourceDomain}?transactionHash=${tx}`, {
    headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000), redirect: 'error',
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new SettlementError('QUOTE_UNAVAILABLE', 'Transfer service is unavailable.');
  const body = (await res.json()) as { messages?: Array<{ status?: string; message?: string; attestation?: string; forwardState?: string; forwardTxHash?: string }> } | null;
  const messages = body?.messages ?? [];
  if (messages.length === 0) return null;
  if (messages.length !== 1) throw new SettlementError('VERIFICATION_FAILED', 'Unexpected transfer message.');
  const found = messages[0]!;
  if (found.status !== 'complete' || !found.message || !/^0x[0-9a-f]{130,}$/i.test(found.attestation ?? '')) return null;
  const read = readBurnMessage(leg, found.message);
  if (!read) throw new SettlementError('VERIFICATION_FAILED', 'Transfer message does not match.');
  const deliveryTx = typeof found.forwardTxHash === 'string' && /^0x[0-9a-f]{64}$/i.test(found.forwardTxHash) ? found.forwardTxHash.toLowerCase() : null;
  return { message: found.message, attestation: found.attestation!, ...read, deliveryTx };
}

export type AttestedReturn = AttestedBurn;

export const attestedReturn = (net: ReturnNetwork, burnTx: string, transfer: ReturnTransfer, fetchImpl: Fetch = fetch): Promise<AttestedReturn | null> =>
  attestedBurn(returnLeg(net, transfer), burnTx, fetchImpl);

export async function renewAttestation(leg: Pick<BurnLeg, 'attestationUrl'>, nonce: string, fetchImpl: Fetch = fetch): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/i.test(nonce)) return false;
  const res = await fetchImpl(`${leg.attestationUrl}/v2/reattest/0x${nonce}`, {
    method: 'POST', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000), redirect: 'error',
  });
  return res.ok;
}
