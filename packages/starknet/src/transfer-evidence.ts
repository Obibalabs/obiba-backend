import { hexEquals, normalizeHex, splitU256 } from './assets';
import type { RpcStarknetClient } from './rpc';
import { EVENT_KEYS } from './selectors';

type ReceiptReader = Pick<RpcStarknetClient, 'getTransactionReceipt'>;

export type TransferEvidence =
  | { state: 'verified'; blockNumber: number }
  | { state: 'pending' }
  | { state: 'mismatch'; reason: 'reverted' | 'transfer_missing' };

export async function verifyStarknetTransfer(
  readers: ReceiptReader[],
  check: { txHash: string; token: string; recipient: string; amountUnits: bigint; payer?: string | null },
): Promise<TransferEvidence> {
  if (readers.length === 0 || check.amountUnits <= 0n) throw new Error('Invalid transfer check');
  const tx = normalizeHex(check.txHash);
  const [low, high] = splitU256(check.amountUnits);
  const receipts = await Promise.all(readers.map((reader) => reader.getTransactionReceipt(tx)));
  let blockNumber = 0;
  for (const receipt of receipts) {
    if (!receipt || receipt.blockNumber === null) return { state: 'pending' };
    if (receipt.finalityStatus !== 'ACCEPTED_ON_L2' && receipt.finalityStatus !== 'ACCEPTED_ON_L1') return { state: 'pending' };
    if (receipt.executionStatus === 'REVERTED') return { state: 'mismatch', reason: 'reverted' };
    const paid = receipt.events.filter((event) =>
      hexEquals(event.fromAddress, check.token) && event.keys.length === 3 && hexEquals(event.keys[0]!, EVENT_KEYS.Transfer) &&
      hexEquals(event.keys[2]!, check.recipient) && (!check.payer || hexEquals(event.keys[1]!, check.payer)) &&
      event.data.length === 2 && hexEquals(event.data[0]!, low!) && hexEquals(event.data[1]!, high!));
    if (paid.length !== 1) return { state: 'mismatch', reason: 'transfer_missing' };
    blockNumber = receipt.blockNumber;
  }
  return { state: 'verified', blockNumber };
}
