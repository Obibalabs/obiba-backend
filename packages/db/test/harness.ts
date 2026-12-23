import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { cpSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, Pool } from 'pg';
import { MIGRATIONS_DIR, migrate } from '../src';

export interface Harness {
  container: StartedPostgreSqlContainer;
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

export async function startDb(opts: StartOptions = {}): Promise<Harness> {
  const container = await new PostgreSqlContainer('postgres:16-alpine').start();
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
  await migrate(migrator);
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
