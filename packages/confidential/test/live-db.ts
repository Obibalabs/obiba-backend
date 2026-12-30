import { nativePostgres, type Server } from '../../db/test/harness';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Client, Pool } from 'pg';
import { migrate } from '@obiba/db';
import { SCHEMA } from '../src/schema';
import { BUSINESS_SCHEMA } from '../src/business/schema';
import { PERSONAL_SCHEMA } from '../src/personal/schema';

export interface TwoDatabases {
  container: Server;
  liveAdmin: Pool;
  bridge: Pool;
  confidential: Pool;
  stop(): Promise<void>;
}

export async function startTwoDatabases(): Promise<TwoDatabases> {
  const container = process.env.OBIBA_NATIVE_SERVICES ? await nativePostgres() : await new PostgreSqlContainer('postgres:16').start();
  const url = (user: string, password: string, db: string) => `postgres://${user}:${password}@${container.getHost()}:${container.getPort()}/${db}`;
  const root = new Client({ connectionString: container.getConnectionUri() });
  await root.connect();
  await root.query("create role obiba_migrator login password 'migrator' createrole");
  await root.query('create database obiba owner obiba_migrator');
  await root.query('create database confidential');
  await root.end();
  const migrator = new Client({ connectionString: url('obiba_migrator', 'migrator', 'obiba') });
  await migrator.connect();
  await migrate(migrator);
  await migrator.end();
  const liveAdmin = new Pool({ connectionString: url(container.getUsername(), container.getPassword(), 'obiba') });
  await liveAdmin.query("create role confidential_bridge_user login password 'bridge'");
  await liveAdmin.query('grant obiba_confidential_bridge to confidential_bridge_user');
  const bridge = new Pool({ connectionString: url('confidential_bridge_user', 'bridge', 'obiba') });
  const confidential = new Pool({ connectionString: url(container.getUsername(), container.getPassword(), 'confidential'), max: 20 });
  await confidential.query(SCHEMA);
  await confidential.query(BUSINESS_SCHEMA);
  await confidential.query(PERSONAL_SCHEMA);
  return {
    container, liveAdmin, bridge, confidential,
    async stop() {
      await Promise.all([liveAdmin.end(), bridge.end(), confidential.end()]);
      await container.stop();
    },
  };
}
