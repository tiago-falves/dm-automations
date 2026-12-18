import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const ROOT = new URL('../../', import.meta.url);
const EMBEDDED_PORT = 54329;

export interface Database {
  pool: pg.Pool;
  close(): Promise<void>;
}

/** DATABASE_URL when set; otherwise a Postgres kept in ./.pgdata, so `npm start` needs nothing installed. */
export async function openDatabase(): Promise<Database> {
  if (process.env.DATABASE_URL) {
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    return { pool, close: () => pool.end() };
  }
  const embedded = await startEmbedded();
  const pool = new pg.Pool({ connectionString: embedded.url });
  return {
    pool,
    async close() {
      await pool.end();
      await embedded.stop();
    },
  };
}

/** Loads schema.sql into an empty database. */
export async function migrate(pool: pg.Pool): Promise<void> {
  const { rows } = await pool.query(`select to_regclass('public.runs') as runs`);
  if (rows[0].runs === null) await pool.query(readFileSync(new URL('../schema.sql', ROOT), 'utf8'));
}

/** A clean slate: every row gone, ids from 1 again. */
export async function resetDatabase(pool: pg.Pool): Promise<void> {
  await pool.query(
    `truncate social_accounts, automations, automation_versions, contacts, inbound_events, runs, sends, run_steps, send_budgets
     restart identity cascade`,
  );
}

async function startEmbedded(): Promise<{ url: string; stop(): Promise<void> }> {
  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  const databaseDir = fileURLToPath(new URL('.pgdata', ROOT));
  const server = new EmbeddedPostgres({ databaseDir, user: 'postgres', password: 'postgres', port: EMBEDDED_PORT, persistent: true, onLog: () => {} });
  if (!existsSync(`${databaseDir}/PG_VERSION`)) await server.initialise();
  await server.start();
  return { url: `postgres://postgres:postgres@localhost:${EMBEDDED_PORT}/postgres`, stop: () => server.stop() };
}
