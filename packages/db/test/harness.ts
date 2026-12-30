import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { spawn, spawnSync } from 'node:child_process';
import type { StartedTestContainer } from 'testcontainers';
import { createServer } from 'node:net';
import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, Pool } from 'pg';
import { MIGRATIONS_DIR, migrate } from '../src';

export interface Harness {
  container: Server;
  admin: Pool;
  as: Record<'migrator' | 'app' | 'worker' | 'indexer' | 'savings' | 'guardian' | 'ops' | 'nobody', Pool>;
  stop(): Promise<void>;
}

const LOGINS = {
  app: 'obiba_app',
  worker: 'obiba_worker',
  indexer: 'obiba_indexer',
  savings: 'obiba_savings_indexer',
  guardian: 'obiba_guardian_ro',
  ops: 'obiba_ops',
  nobody: null,
} as const;

export interface StartOptions {
  before?: string;
  seed?: (c: Client) => Promise<void>;
}

export type Server = Pick<StartedPostgreSqlContainer, 'getHost' | 'getPort' | 'getConnectionUri' | 'getUsername' | 'getPassword' | 'stop'>;

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

export async function nativePostgres(): Promise<Server> {
  const dir = mkdtempSync('/tmp/obiba-pg-');
  const port = await freePort();
  const run = (cmd: string, args: string[]) => {
    const r = spawnSync(join(process.env.OBIBA_PG_BIN ?? '/opt/homebrew/opt/postgresql@16/bin', cmd), args, { stdio: 'ignore', env: { ...process.env, LC_ALL: 'en_US.UTF-8' } });
    if (r.status !== 0) throw new Error(`${cmd} failed`);
  };
  run('initdb', ['-D', dir, '-U', 'test', '-A', 'trust', '-E', 'UTF8']);
  run('pg_ctl', ['-D', dir, '-w', '-l', join(dir, 'log'), '-o', `-p ${port} -h 127.0.0.1 -k ${dir} -c fsync=off -c shared_buffers=64MB -c max_connections=250`, 'start']);
  return {
    getHost: () => '127.0.0.1',
    getPort: () => port,
    getUsername: () => 'test',
    getPassword: () => 'test',
    getConnectionUri: () => `postgres://test:test@127.0.0.1:${port}/postgres`,
    stop: async () => {
      run('pg_ctl', ['-D', dir, '-m', 'immediate', 'stop']);
      rmSync(dir, { recursive: true, force: true });
      return undefined as never;
    },
  };
}

export async function startDb(opts: StartOptions = {}): Promise<Harness> {
  const container = process.env.OBIBA_NATIVE_SERVICES ? await nativePostgres() : await new PostgreSqlContainer('postgres:16-alpine').start();
  const url = (user: string, password: string, db = 'obiba') =>
    `postgres://${user}:${password}@${container.getHost()}:${container.getPort()}/${db}`;
  const root = new Client({ connectionString: container.getConnectionUri() });
  await root.connect();
  await root.query("create role obiba_migrator login password 'migrator' createrole");
  await root.query('create database obiba owner obiba_migrator');
  await root.end();

  const migrator = new Client({ connectionString: url('obiba_migrator', 'migrator') });
  await migrator.connect();
  if (opts.before) {
    const early = mkdtempSync(join(tmpdir(), 'obiba-migrations-'));
    for (const f of readdirSync(MIGRATIONS_DIR).filter((f) => f < opts.before!)) cpSync(join(MIGRATIONS_DIR, f), join(early, f));
    await migrate(migrator, early);
    if (opts.seed) {
      const seeder = new Client({ connectionString: container.getConnectionUri().replace(/\/[^/]*$/, '/obiba') });
      await seeder.connect();
      await opts.seed(seeder);
      await seeder.end();
    }
  }
  try {
    await migrate(migrator);
  } catch (err) {
    await migrator.end();
    await container.stop();
    throw err;
  }
  await migrator.end();

  const admin = new Pool({ connectionString: url(container.getUsername(), container.getPassword()) });
  const pools: Partial<Harness['as']> = { migrator: new Pool({ connectionString: url('obiba_migrator', 'migrator') }) };
  for (const [name, group] of Object.entries(LOGINS)) {
    const user = `${name}_user`;
    await admin.query(`create role ${user} login password '${name}'`);
    if (group) await admin.query(`grant ${group} to ${user}`);
    pools[name as keyof Harness['as']] = new Pool({ connectionString: url(user, name), max: 30 });
  }
  return {
    container,
    admin,
    as: pools as Harness['as'],
    async stop() {
      await Promise.all(Object.values(pools).map((p) => p!.end()));
      await admin.end();
      await container.stop();
    },
  };
}

type NativeRedis = StartedTestContainer;

export async function nativeRedis(): Promise<NativeRedis> {
  const port = await freePort();
  const proc = spawn('redis-server', ['--port', String(port), '--bind', '127.0.0.1', '--save', '', '--maxmemory-policy', 'noeviction'], { stdio: 'pipe' });
  await new Promise<void>((resolve, reject) => {
    proc.stdout.on('data', (d) => String(d).includes('Ready to accept') && resolve());
    proc.once('exit', () => reject(new Error('redis-server stopped')));
  });
  const exec = async ([cmd, ...args]: string[]) => {
    const r = spawnSync(cmd!, ['-h', '127.0.0.1', '-p', String(port), ...args], { encoding: 'utf8' });
    return { output: r.stdout, stdout: r.stdout, stderr: r.stderr, exitCode: r.status };
  };
  return { getHost: () => '127.0.0.1', getMappedPort: () => port, exec, stop: () => new Promise<void>((resolve) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
    proc.once('exit', () => resolve());
    proc.kill();
  }) } as unknown as NativeRedis;
}
