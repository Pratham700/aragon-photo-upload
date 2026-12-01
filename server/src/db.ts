import { fileURLToPath } from 'node:url';
import knex from 'knex';
import pg from 'pg';
import { config } from './config.js';
import './types.js';

// Postgres returns bigint (size_bytes, COUNT) as a string by default. Ours are far below 2^53.
pg.types.setTypeParser(pg.types.builtins.INT8, Number);

export const db = knex({
  client: 'pg',
  connection: config.databaseUrl,
  pool: { min: 0, max: 10 },
  migrations: { directory: fileURLToPath(new URL('../migrations', import.meta.url)), loadExtensions: ['.ts'] },
});
