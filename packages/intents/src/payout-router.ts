import {
  checkSignedQuote,
  normalizeStarknetAddress,
  OneClickClient,
  OneClickError,
  ONECLICK_QUOTE_KEY,
  starknetOk,
  stellarOk,
  validRefundAddress,
  type DestinationAsset,
  type DestinationChain,
  type QuoteRequest,
  type QuoteResponse,
} from './index';

export type PayoutEnvironment = 'testnet' | 'mainnet';
export type PayoutExecutionRail = 'direct' | 'starknet_direct' | 'intents';

export interface PayoutNetworkSpec {
  network: string;
  networkName: string;
  chain: DestinationChain;
  environment: PayoutEnvironment;
  executionRail: PayoutExecutionRail;
  usdcDecimals: number;
  minUnits6: bigint;
  maxFeeBps: number;
  minFeeBufferUnits6: bigint;
  explorerTxPrefix: string;
}

const PAYOUT_NETWORKS: PayoutNetworkSpec[] = [
  {
    network: 'stellar-testnet',
    networkName: 'Stellar Testnet',
    chain: 'stellar',
    environment: 'testnet',
    executionRail: 'direct',
    usdcDecimals: 7,
    minUnits6: 10_000n,
    maxFeeBps: 0,
    minFeeBufferUnits6: 0n,
    explorerTxPrefix: 'https://stellar.expert/explorer/testnet/tx/',
  },
  {
    network: 'starknet-sepolia',
    networkName: 'Starknet Sepolia',
    chain: 'starknet',
    environment: 'testnet',
    executionRail: 'starknet_direct',
    usdcDecimals: 6,
    minUnits6: 10_000n,
    maxFeeBps: 0,
    minFeeBufferUnits6: 0n,
    explorerTxPrefix: 'https://sepolia.voyager.online/tx/',
  },
  {
    network: 'base-sepolia',
    networkName: 'Base Sepolia',
    chain: 'evm',
    environment: 'testnet',
    executionRail: 'intents',
    usdcDecimals: 6,
    minUnits6: 1_000_000n,
    maxFeeBps: 300,
    minFeeBufferUnits6: 250_000n,
    explorerTxPrefix: 'https://sepolia.basescan.org/tx/',
  },
  {
    network: 'ethereum-sepolia',
    networkName: 'Ethereum Sepolia',
    chain: 'evm',
    environment: 'testnet',
    executionRail: 'intents',
    usdcDecimals: 6,
    minUnits6: 1_000_000n,
    maxFeeBps: 300,
    minFeeBufferUnits6: 250_000n,
    explorerTxPrefix: 'https://sepolia.etherscan.io/tx/',
  },
  {
    network: 'arbitrum-sepolia',
    networkName: 'Arbitrum Sepolia',
    chain: 'evm',
    environment: 'testnet',
    executionRail: 'intents',
    usdcDecimals: 6,
    minUnits6: 1_000_000n,
    maxFeeBps: 300,
    minFeeBufferUnits6: 250_000n,
    explorerTxPrefix: 'https://sepolia.arbiscan.io/tx/',
  },
  {
    network: 'bsc-testnet',
    networkName: 'BNB Chain Testnet',
    chain: 'evm',
    environment: 'testnet',
    executionRail: 'intents',
    usdcDecimals: 6,
    minUnits6: 1_000_000n,
    maxFeeBps: 300,
    minFeeBufferUnits6: 250_000n,
    explorerTxPrefix: 'https://testnet.bscscan.com/tx/',
  },
  {
    network: 'aurora-testnet',
    networkName: 'Aurora Testnet',
    chain: 'evm',
    environment: 'testnet',
    executionRail: 'intents',
    usdcDecimals: 6,
    minUnits6: 1_000_000n,
    maxFeeBps: 300,
    minFeeBufferUnits6: 250_000n,
    explorerTxPrefix: 'https://explorer.testnet.aurora.dev/tx/',
  },
  {
    network: 'solana-devnet',
    networkName: 'Solana Devnet',
    chain: 'solana',
    environment: 'testnet',
    executionRail: 'intents',
    usdcDecimals: 6,
    minUnits6: 1_000_000n,
    maxFeeBps: 300,
    minFeeBufferUnits6: 250_000n,
    explorerTxPrefix: 'https://explorer.solana.com/tx/',
  },
  {
    network: 'near-testnet',
    networkName: 'NEAR Testnet',
    chain: 'near',
    environment: 'testnet',
    executionRail: 'intents',
    usdcDecimals: 6,
    minUnits6: 1_000_000n,
    maxFeeBps: 300,
    minFeeBufferUnits6: 250_000n,
    explorerTxPrefix: 'https://testnet.nearblocks.io/txns/',
  },
  {
    network: 'stellar-mainnet',
    networkName: 'Stellar',
    chain: 'stellar',
    environment: 'mainnet',
    executionRail: 'direct',
    usdcDecimals: 7,
    minUnits6: 10_000n,
    maxFeeBps: 0,
    minFeeBufferUnits6: 0n,
    explorerTxPrefix: 'https://stellar.expert/explorer/public/tx/',
  },
  {
    network: 'stellar',
    networkName: 'Stellar',
    chain: 'stellar',
    environment: 'mainnet',
    executionRail: 'direct',
    usdcDecimals: 7,
    minUnits6: 10_000n,
    maxFeeBps: 0,
    minFeeBufferUnits6: 0n,
    explorerTxPrefix: 'https://stellar.expert/explorer/public/tx/',
  },
  {
    network: 'starknet',
    networkName: 'Starknet',
    chain: 'starknet',
    environment: 'mainnet',
    executionRail: 'starknet_direct',
    usdcDecimals: 6,
    minUnits6: 10_000n,
    maxFeeBps: 0,
    minFeeBufferUnits6: 0n,
    explorerTxPrefix: 'https://voyager.online/tx/',
  },
  {
    network: 'base',
    networkName: 'Base',
    chain: 'evm',
    environment: 'mainnet',
    executionRail: 'intents',
    usdcDecimals: 6,
    minUnits6: 1_000_000n,
    maxFeeBps: 300,
    minFeeBufferUnits6: 250_000n,
    explorerTxPrefix: 'https://basescan.org/tx/',
  },
  {
    network: 'ethereum',
    networkName: 'Ethereum',
    chain: 'evm',
    environment: 'mainnet',
    executionRail: 'intents',
    usdcDecimals: 6,
    minUnits6: 2_000_000n,
    maxFeeBps: 300,
    minFeeBufferUnits6: 500_000n,
    explorerTxPrefix: 'https://etherscan.io/tx/',
  },
  {
    network: 'arbitrum',
    networkName: 'Arbitrum',
    chain: 'evm',
    environment: 'mainnet',
    executionRail: 'intents',
    usdcDecimals: 6,
    minUnits6: 1_000_000n,
    maxFeeBps: 300,
    minFeeBufferUnits6: 250_000n,
    explorerTxPrefix: 'https://arbiscan.io/tx/',
  },
  {
    network: 'bsc',
    networkName: 'BNB Chain',
    chain: 'evm',
    environment: 'mainnet',
    executionRail: 'intents',
    usdcDecimals: 6,
    minUnits6: 1_000_000n,
    maxFeeBps: 300,
    minFeeBufferUnits6: 250_000n,
    explorerTxPrefix: 'https://bscscan.com/tx/',
  },
  {
    network: 'solana',
    networkName: 'Solana',
    chain: 'solana',
    environment: 'mainnet',
    executionRail: 'intents',
    usdcDecimals: 6,
    minUnits6: 1_000_000n,
    maxFeeBps: 300,
    minFeeBufferUnits6: 250_000n,
    explorerTxPrefix: 'https://explorer.solana.com/tx/',
  },
  {
    network: 'near',
    networkName: 'NEAR',
    chain: 'near',
    environment: 'mainnet',
    executionRail: 'intents',
    usdcDecimals: 6,
    minUnits6: 1_000_000n,
    maxFeeBps: 300,
    minFeeBufferUnits6: 250_000n,
    explorerTxPrefix: 'https://nearblocks.io/txns/',
  },
];

const BY_NETWORK = new Map(PAYOUT_NETWORKS.map((n) => [n.network, n]));

export function supportedPayoutNetworks(environment: PayoutEnvironment): PayoutNetworkSpec[] {
  return PAYOUT_NETWORKS.filter((n) => n.environment === environment && n.network !== 'stellar');
}

export function payoutNetworkSpec(network: string | null | undefined, environment?: PayoutEnvironment): PayoutNetworkSpec | null {
  if (!network) return null;
  const spec = BY_NETWORK.get(network.trim().toLowerCase()) ?? null;
  if (!spec) return null;
  if (environment && spec.environment !== environment) return null;
  return spec;
}

export interface ValidatedExternalDestination {
  spec: PayoutNetworkSpec;
  normalizedAddress: string;
}

export function validateExternalPayoutDestination(
  network: string | null | undefined,
  rawAddress: string | null | undefined,
  environment: PayoutEnvironment,
): { ok: true; value: ValidatedExternalDestination } | { ok: false; code: 'UNSUPPORTED_NETWORK' | 'ENVIRONMENT_MISMATCH' | 'INVALID_ADDRESS' | 'AMBIGUOUS_ADDRESS'; message: string } {
  const net = network?.trim().toLowerCase() ?? '';
  const anySpec = BY_NETWORK.get(net) ?? null;
  if (!anySpec) {
    return { ok: false, code: 'UNSUPPORTED_NETWORK', message: 'Unsupported payout network' };
  }
  if (anySpec.environment !== environment) {
    return {
      ok: false,
      code: 'ENVIRONMENT_MISMATCH',
      message: `${anySpec.networkName} is not available in this environment`,
    };
  }
  const addr = rawAddress?.trim() ?? '';
  if (!addr) {
    return { ok: false, code: 'INVALID_ADDRESS', message: `Enter a valid ${anySpec.networkName} wallet address` };
  }
  if (anySpec.chain === 'stellar') {
    if (!stellarOk(addr)) {
      return { ok: false, code: 'INVALID_ADDRESS', message: 'Enter a valid Stellar wallet address' };
    }
    return { ok: true, value: { spec: anySpec, normalizedAddress: addr } };
  }
  if (anySpec.chain === 'starknet') {
    if (/^0x[0-9a-fA-F]{40}$/.test(addr)) {
      return {
        ok: false,
        code: 'AMBIGUOUS_ADDRESS',
        message: 'This looks like an EVM address. Enter a full 66-character Starknet address or select an EVM network.',
      };
    }
    if (!starknetOk(addr)) {
      return { ok: false, code: 'INVALID_ADDRESS', message: 'Enter a valid Starknet wallet address' };
    }
    const normalized = normalizeStarknetAddress(addr)!;
    return { ok: true, value: { spec: anySpec, normalizedAddress: normalized } };
  }
  if (anySpec.chain === 'evm') {
    if (/^0x[0-9a-fA-F]{41,64}$/.test(addr)) {
      return {
        ok: false,
        code: 'AMBIGUOUS_ADDRESS',
        message: 'This looks like a Starknet address. Select Starknet or enter a 42-character EVM address.',
      };
    }
    if (!validRefundAddress('evm', addr)) {
      return { ok: false, code: 'INVALID_ADDRESS', message: `Enter a valid ${anySpec.networkName} address` };
    }
    return { ok: true, value: { spec: anySpec, normalizedAddress: addr } };
  }
  if (!validRefundAddress(anySpec.chain, addr)) {
    return { ok: false, code: 'INVALID_ADDRESS', message: `Enter a valid ${anySpec.networkName} address` };
  }
  return { ok: true, value: { spec: anySpec, normalizedAddress: addr } };
}

export function maxEmployerFeeUnits6(salaryUnits6: bigint, spec: PayoutNetworkSpec): bigint {
  if (spec.executionRail !== 'intents' || salaryUnits6 <= 0n) return 0n;
  const pct = (salaryUnits6 * BigInt(spec.maxFeeBps) + 9_999n) / 10_000n;
  return pct > spec.minFeeBufferUnits6 ? pct : spec.minFeeBufferUnits6;
}

export function scaleUsdcUnits(units6: bigint, targetDecimals: number): bigint {
  if (targetDecimals === 6) return units6;
  if (targetDecimals > 6) return units6 * 10n ** BigInt(targetDecimals - 6);
  const divisor = 10n ** BigInt(6 - targetDecimals);
  return units6 / divisor;
}

export function isValidConfidentialQuantum(units6: bigint, tongoRate: bigint): boolean {
  return units6 > 0n && tongoRate > 0n && units6 % tongoRate === 0n;
}

export interface ExactPayrollQuoteInput {
  oneclick: OneClickClient;
  originAsset: string;
  destination: DestinationAsset;
  funderStellarAccount: string;
  recipientAddress: string;
  salaryUnits6: bigint;
  maxFeeUnits6: bigint;
  quotePublicKey?: string;
  appFeeBps?: number;
  appFeeRecipient?: string;
  deadlineMs?: number;
  dry?: boolean;
}

export interface ExactPayrollQuoteResult {
  depositAddress: string;
  depositMemo: string;
  inputUnits6: bigint;
  inputStroops7: bigint;
  feeUnits6: bigint;
  expectedOutUnits: string;
  minOutUnits: string;
  deadline: string;
  quoteResponse: QuoteResponse;
}

export async function quoteExactPayrollRoute(input: ExactPayrollQuoteInput): Promise<ExactPayrollQuoteResult> {
  const quoteKey = input.quotePublicKey ?? ONECLICK_QUOTE_KEY;
  const deadline = new Date(Date.now() + (input.deadlineMs ?? 15 * 60_000)).toISOString();
  const targetOutUnits = scaleUsdcUnits(input.salaryUnits6, input.destination.decimals);
  const maxInputUnits6 = input.salaryUnits6 + input.maxFeeUnits6;
  const dry = input.dry === true;

  const baseAppFees =
    input.appFeeBps && input.appFeeBps > 0 && input.appFeeRecipient
      ? { appFees: [{ recipient: input.appFeeRecipient, fee: input.appFeeBps }] }
      : {};

  const exactOutBody: QuoteRequest = {
    dry,
    swapType: 'EXACT_OUTPUT',
    slippageTolerance: 100,
    originAsset: input.originAsset,
    depositType: 'ORIGIN_CHAIN',
    depositMode: 'MEMO',
    destinationAsset: input.destination.assetId,
    amount: targetOutUnits.toString(),
    refundTo: input.funderStellarAccount,
    refundType: 'ORIGIN_CHAIN',
    recipient: input.recipientAddress,
    recipientType: 'DESTINATION_CHAIN',
    deadline,
    ...baseAppFees,
  };

  let res: QuoteResponse;
  let usedBody: QuoteRequest = exactOutBody;
  try {
    res = await input.oneclick.quote(exactOutBody);
  } catch (err) {
    if (err instanceof OneClickError && err.code === 'ONECLICK_UNAVAILABLE') throw err;
    let probeUnits6 = maxInputUnits6;
    try {
      const dryProbe = await input.oneclick.quote({
        ...exactOutBody,
        dry: true,
        swapType: 'EXACT_INPUT',
        amount: (input.salaryUnits6 * 10n).toString(),
      });
      const dryMinOutStr = String(dryProbe.quote?.minAmountOut ?? '');
      if (/^[1-9]\d{0,38}$/.test(dryMinOutStr)) {
        const dryMinOut = BigInt(dryMinOutStr);
        if (dryMinOut >= targetOutUnits) {
          probeUnits6 = input.salaryUnits6;
        } else {
          const scaled = (input.salaryUnits6 * targetOutUnits + dryMinOut - 1n) / dryMinOut;
          const cushion = (scaled * 50n + 9_999n) / 10_000n;
          const needed = scaled + cushion;
          probeUnits6 = needed < maxInputUnits6 ? needed : maxInputUnits6;
        }
      }
    } catch {
      probeUnits6 = maxInputUnits6;
    }
    const fallbackBody: QuoteRequest = {
      ...exactOutBody,
      dry,
      swapType: 'EXACT_INPUT',
      amount: (probeUnits6 * 10n).toString(),
    };
    usedBody = fallbackBody;
    res = await input.oneclick.quote(fallbackBody);
  }

  if (!dry) {
    const check = checkSignedQuote(res, usedBody, { signedAssetIds: [input.originAsset] }, quoteKey);
    if (!check.ok) {
      throw new OneClickError(`quote signature check failed: ${check.reason}`, 'ONECLICK_UNAVAILABLE');
    }
  }
  const q = res.quote;
  const depositAddress = String(q.depositAddress ?? '');
  const depositMemo = String(q.depositMemo ?? '');
  const amountInStr = String(q.amountIn ?? '');
  const amountOutStr = String(q.amountOut ?? '');
  const minOutStr = String(q.minAmountOut ?? '');
  const quoteDeadline = String(q.deadline ?? deadline);

  if (
    (!dry && (!stellarOk(depositAddress) || !/^[0-9]{1,20}$/.test(depositMemo))) ||
    !/^[1-9]\d{0,38}$/.test(amountInStr) ||
    !/^[1-9]\d{0,38}$/.test(amountOutStr) ||
    !/^[1-9]\d{0,38}$/.test(minOutStr) ||
    (!dry && (!Number.isFinite(Date.parse(quoteDeadline)) || Date.parse(quoteDeadline) <= Date.now()))
  ) {
    throw new OneClickError('quote shape invalid', 'ONECLICK_UNAVAILABLE');
  }

  const inputStroops7 = BigInt(amountInStr);
  const inputUnits6 = (inputStroops7 + 9n) / 10n;
  const minOut = BigInt(minOutStr);
  if (minOut < targetOutUnits) {
    throw new OneClickError('quote delivers below exact salary', 'ROUTE_UNSUPPORTED');
  }
  if (inputUnits6 > maxInputUnits6) {
    throw new OneClickError('routing fee exceeds approved employer maximum', 'ROUTE_UNSUPPORTED');
  }

  const feeUnits6 = inputUnits6 > input.salaryUnits6 ? inputUnits6 - input.salaryUnits6 : 0n;
  return {
    depositAddress,
    depositMemo,
    inputUnits6,
    inputStroops7: inputUnits6 * 10n,
    feeUnits6,
    expectedOutUnits: amountOutStr,
    minOutUnits: minOutStr,
    deadline: quoteDeadline,
    quoteResponse: res,
  };
}
