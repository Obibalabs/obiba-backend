import type { RpcStarknetClient } from './rpc';
import { hexEquals } from './assets';
import type { Strk20Pool } from './strk20-pool';

export const STRK20_PINS = {
  sdkVersion: '0.14.4-rc.2',
  proverRelease: 'PRIVACY-0.14.4-RC.3',
  proverGitSha: '1e9fb7a3',
  proverCircuitRevision: '9ec459a77b4f10589b636a54d8e0ac50c63c05c6',
  nodeRelease: 'v0.24.0',
  nodeRuntimeMajor: '24',
  protocolVersion: '0.14.4',
  specVersions: ['0.10.3', '0.10.3-rc.0', '0.10.4'] as readonly string[],
  proofVersion: '0x50524f4f4632',
  virtualOsProgramHash: '0x1c7be3225dfb33359b3ba9ffbe1542b7da27879b6d89f47b967e512463fd324',
} as const;

export type Strk20CompatibilityCheck = { name: string; expected: string; observed: string; ok: boolean };
export type Strk20CompatibilityReport = {
  compatible: boolean;
  checkedAt: string;
  blockNumber: number | null;
  checks: Strk20CompatibilityCheck[];
};

type ProverIdentity = { release?: string; gitSha?: string; circuitRevision?: string };

const trimmed = (value: unknown) => (typeof value === 'string' ? value.trim() : '');

function compare(name: string, expected: string, observed: string, ok = expected === observed): Strk20CompatibilityCheck {
  return { name, expected, observed: observed || 'unavailable', ok };
}

export class Strk20CompatibilityMonitor {
  constructor(
    private readonly node: RpcStarknetClient,
    private readonly witness: RpcStarknetClient,
    private readonly proverEndpoint: string,
    private readonly proverIdentity: ProverIdentity,
    private readonly pool: Strk20Pool,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = 10_000,
    private readonly runtimeMajor: string | null = process.versions.node.split('.')[0],
  ) {}

  private async proverHealth(): Promise<string> {
    const url = new URL('/health', this.proverEndpoint);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(url.toString(), { method: 'GET', signal: controller.signal });
      if (!res.ok) return '';
      const body = (await res.json()) as { status?: string };
      return trimmed(body.status);
    } catch {
      return '';
    } finally {
      clearTimeout(timer);
    }
  }

  async report(): Promise<Strk20CompatibilityReport> {
    const checks: Strk20CompatibilityCheck[] = [];
    let blockNumber: number | null = null;
    const [spec, protocol, witnessProtocol, classHash, health] = await Promise.all([
      this.node.getSpecVersion().catch(() => ''),
      this.node.getBlockProtocolVersion('latest').catch(() => null),
      this.witness.getBlockProtocolVersion('latest').catch(() => null),
      this.node.getClassHashAt(this.pool.address, 'latest').catch(() => null),
      this.proverHealth(),
    ]);
    if (this.runtimeMajor !== null) checks.push(compare('node.runtime', STRK20_PINS.nodeRuntimeMajor, this.runtimeMajor));
    checks.push(compare('node.specVersion', STRK20_PINS.specVersions.join(' | '), spec,
      STRK20_PINS.specVersions.includes(spec)));
    if (protocol) blockNumber = protocol.number;
    checks.push(compare('chain.protocolVersion', STRK20_PINS.protocolVersion, protocol?.starknetVersion ?? ''));
    checks.push(compare('chain.witnessProtocolVersion', STRK20_PINS.protocolVersion, witnessProtocol?.starknetVersion ?? ''));
    checks.push(compare('pool.classHash', this.pool.classHash, classHash ?? '',
      classHash !== null && hexEquals(classHash, this.pool.classHash)));
    checks.push(compare('prover.health', 'ok', health));
    checks.push(compare('prover.release', STRK20_PINS.proverRelease, trimmed(this.proverIdentity.release)));
    checks.push(compare('prover.gitSha', STRK20_PINS.proverGitSha,
      trimmed(this.proverIdentity.gitSha).slice(0, STRK20_PINS.proverGitSha.length)));
    checks.push(compare('prover.circuitRevision', STRK20_PINS.proverCircuitRevision, trimmed(this.proverIdentity.circuitRevision)));
    return { compatible: checks.every((check) => check.ok), checkedAt: new Date().toISOString(), blockNumber, checks };
  }

  async requireCompatible(): Promise<Strk20CompatibilityReport> {
    const report = await this.report();
    if (!report.compatible) throw new Error('Private Savings is unavailable right now');
    return report;
  }
}

export function strk20ProofFactsConformant(proofFacts: readonly string[]): boolean {
  if (proofFacts.length !== 9) return false;
  const [version, , programHash] = proofFacts;
  return hexEquals(version, STRK20_PINS.proofVersion) && hexEquals(programHash, STRK20_PINS.virtualOsProgramHash);
}
