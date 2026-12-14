import { Address, xdr } from '@stellar/stellar-sdk';

export function authBy(account: string, contract: string, fn: string): string {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({ address: Address.fromString(account).toScAddress(), nonce: 1n as never, signatureExpirationLedger: 100, signature: xdr.ScVal.scvVec([]) })),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({ function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({ contractAddress: Address.fromString(contract).toScAddress(), functionName: fn, args: [] })), subInvocations: [] }),
  }).toXDR('base64');
}
