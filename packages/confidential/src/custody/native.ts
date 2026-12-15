import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export interface Toolchain {
  stellarRoot: string;
  nargo: string;
  bb: string;
  srs: string;
}

export class ToolchainError extends Error {}

export type Param = [name: string, value: bigint | bigint[]];

const hex = (v: bigint) => `0x${v.toString(16)}`;

function pins(file: string): Map<string, string> {
  return new Map(readFileSync(file, 'utf8').trim().split('\n').map((line) => {
    const [digest, name] = line.trim().split(/\s+/);
    return [name!.replace(/^\.\//, ''), digest!];
  }));
}

const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

export class NativeProver {
  constructor(private readonly t: Toolchain) {}

  checkSrs(): void {
    const pinned = pins(join(this.t.stellarRoot, 'srs.sha256'));
    for (const [name, digest] of pinned) {
      const path = join(this.t.srs, name);
      if (!existsSync(path) || sha256(path) !== digest) throw new ToolchainError(`SRS file does not match its pin: ${name}`);
    }
    const extra = readdirSync(this.t.srs).filter((n) => !pinned.has(n));
    if (extra.length) throw new ToolchainError('unexpected files in the SRS directory');
  }

  async checkVerificationKey(workspace: 'oz' | 'obiba', circuit: string, vk: string): Promise<void> {
    const pinned = pins(join(this.t.stellarRoot, 'testdata.sha256')).get(`vks/${vk}.vk.bin`);
    const scratch = mkdtempSync(join(tmpdir(), 'obiba-vk-'));
    try {
      await this.bb(['write_vk', '-s', 'ultra_honk', '--oracle_hash', 'keccak', '-b', this.bytecode(workspace, circuit, scratch), '-o', scratch]);
      if (!pinned || sha256(join(scratch, 'vk')) !== pinned) throw new ToolchainError(`circuit ${circuit} does not match the pinned verification key`);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  async generate(name: string, inputs: bigint[] | bigint[][]): Promise<bigint[]> {
    const tag = randomBytes(8).toString('hex');
    const dir = join(this.t.stellarRoot, 'circuits', 'gen');
    const toml = join(dir, name, `Prover_${tag}.toml`);
    const witness = join(dir, 'target', `gen_${tag}.gz`);
    const value = (v: bigint | bigint[]): string => (Array.isArray(v) ? `[${v.map(value).join(',')}]` : `"${hex(v)}"`);
    writeFileSync(toml, `inputs = ${value(inputs as bigint[])}\n`, { mode: 0o600 });
    try {
      const { stdout } = await exec(this.t.nargo, ['execute', '--package', `gen_${name}`, '--prover-name', `Prover_${tag}`, `gen_${tag}`], { cwd: dir, maxBuffer: 1 << 24 });
      const tail = stdout.split('Circuit output:')[1];
      if (!tail) throw new ToolchainError(`generator ${name} returned no output`);
      return (tail.match(/0x[0-9a-fA-F]+|-?\d+/g) ?? []).map((v) => BigInt(v));
    } finally {
      rmSync(toml, { force: true });
      rmSync(witness, { force: true });
    }
  }

  async prove(workspace: 'oz' | 'obiba', circuit: string, params: Param[]): Promise<{ proof: Buffer; publicInputs: Buffer }> {
    const tag = randomBytes(8).toString('hex');
    const dir = join(this.t.stellarRoot, 'circuits', workspace);
    const toml = join(dir, circuit, `Prover_${tag}.toml`);
    const witness = join(dir, 'target', `w_${tag}.gz`);
    const body = params.map(([n, v]) => `${n} = ${Array.isArray(v) ? `[${v.map((x) => `"${hex(x)}"`).join(', ')}]` : `"${hex(v)}"`}\n`).join('');
    writeFileSync(toml, body, { mode: 0o600 });
    const scratch = mkdtempSync(join(tmpdir(), 'obiba-prove-'));
    try {
      await exec(this.t.nargo, ['execute', '--package', `circuit_${circuit}`, '--prover-name', `Prover_${tag}`, `w_${tag}`], { cwd: dir, maxBuffer: 1 << 24 });
      await this.bb(['prove', '-s', 'ultra_honk', '--oracle_hash', 'keccak', '--zk', '-b', this.bytecode(workspace, circuit, scratch), '-w', witness, '-o', scratch]);
      return { proof: readFileSync(join(scratch, 'proof')), publicInputs: readFileSync(join(scratch, 'public_inputs')) };
    } finally {
      rmSync(toml, { force: true });
      rmSync(witness, { force: true });
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  async verify(vk: string, proof: Buffer, publicInputs: Buffer): Promise<void> {
    const scratch = mkdtempSync(join(tmpdir(), 'obiba-verify-'));
    try {
      writeFileSync(join(scratch, 'proof'), proof);
      writeFileSync(join(scratch, 'public_inputs'), publicInputs);
      await this.bb(['verify', '-s', 'ultra_honk', '--oracle_hash', 'keccak', '--zk', '-k', join(this.t.stellarRoot, 'testdata', 'vks', `${vk}.vk.bin`),
        '-p', join(scratch, 'proof'), '-i', join(scratch, 'public_inputs')]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  private bytecode(workspace: 'oz' | 'obiba', circuit: string, scratch: string): string {
    const json = JSON.parse(readFileSync(join(this.t.stellarRoot, 'circuits', workspace, 'target', `circuit_${circuit}.json`), 'utf8')) as { bytecode: string };
    const out = join(scratch, `${circuit}.gz`);
    writeFileSync(out, Buffer.from(json.bytecode, 'base64'));
    return out;
  }

  private async bb(args: string[]): Promise<void> {
    this.checkSrs();
    const shim = join(tmpdir(), `obiba-prover-shim-${process.getuid?.() ?? 0}`);
    mkdirSync(shim, { recursive: true, mode: 0o700 });
    writeFileSync(join(shim, 'curl'), '#!/bin/sh\necho blocked >&2\nexit 97\n', { mode: 0o700 });
    const env: NodeJS.ProcessEnv = { PATH: `${shim}:/usr/bin:/bin`, HOME: shim };
    try {
      await exec(this.t.bb, [...args, '-c', this.t.srs], { env, cwd: shim, maxBuffer: 1 << 26 });
    } catch {
      throw new ToolchainError(`bb ${args[0]} failed`);
    } finally {
      this.checkSrs();
    }
  }
}
