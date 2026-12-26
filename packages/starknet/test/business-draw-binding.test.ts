import { deriveOnchainOpId, networkDrawAuthorization, networkDrawKey, CIRCLE_SEPOLIA_USDC, STARKNET_SEPOLIA_CHAIN_ID } from '../src';

describe('networkDrawKey business scope binding', () => {
  const base = {
    chainId: STARKNET_SEPOLIA_CHAIN_ID,
    asset: CIRCLE_SEPOLIA_USDC,
    gatewayAddress: '0x0111',
    accountAddress: '0x0222',
    custodyAddress: '0x0333',
    amountUnits: 5_000_000n,
    nonce: '0x1234567890abcdef1234567890abcdef',
    executeBefore: 1_900_000_000,
  };

  it('produces distinct opId and signed digest for personal vs business and across different businesses', () => {
    const personalKey = networkDrawKey(base.nonce);
    const bizAKey = networkDrawKey(base.nonce, 'business:aaaaaaaaaaaaaaaaaaaaaaaa');
    const bizBKey = networkDrawKey(base.nonce, 'business:bbbbbbbbbbbbbbbbbbbbbbbb');

    expect(personalKey).not.toBe(bizAKey);
    expect(bizAKey).not.toBe(bizBKey);

    const personalAuth = networkDrawAuthorization({
      ...base,
      opId: deriveOnchainOpId(base.accountAddress, personalKey),
    });
    const bizAAuth = networkDrawAuthorization({
      ...base,
      opId: deriveOnchainOpId(base.accountAddress, bizAKey),
    });
    const bizBAuth = networkDrawAuthorization({
      ...base,
      opId: deriveOnchainOpId(base.accountAddress, bizBKey),
    });

    expect(personalAuth.digest).not.toBe(bizAAuth.digest);
    expect(bizAAuth.digest).not.toBe(bizBAuth.digest);
  });
});
