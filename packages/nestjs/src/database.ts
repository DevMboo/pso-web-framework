import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkServerIdentity as verifyIdentity, type ConnectionOptions } from "node:tls";
import pg from "pg";
import { log, StartupError } from "@pso/http";
import type { DatabaseSettings } from "./settings.ts";

/**
 * SQL migrations, applied at start: files `V<version>__<name>.sql` of the service's `migrations` folder, in version order. The rules and the
 * history table are those of the Rust runtime:
 *  - append-only: an applied file that changed or disappeared stops the start (fix forward with a new one);
 *  - a file older than the last applied version that was never applied stops the start;
 *  - each one runs in its own transaction together with its history row: applied completely or not at all;
 *  - replicas that start together take a PostgreSQL advisory lock: one applies, the others find the work done;
 *  - the checksum ignores the line ends, so a Windows checkout does not change it.
 */
export const HISTORY_TABLE = "pso_schema_history";
const LOCK_KEY = "8102942610217854834"; // "pso_migr" in ASCII: the key of every PSO runtime that applies SQL files

export interface Migration { version: number; name: string; file: string; sql: string; checksum: string }
export class MigrationError extends Error {}

export function readMigration(file: string, text: string): Migration {
  const m = /^V(\d+)__(.+)\.sql$/.exec(file);
  const version = Number(m?.[1]);
  if (!m || version < 1 || !Number.isSafeInteger(version)) throw new MigrationError(`${file}: a migration is named V<version>__<name>.sql, such as V1__create_products.sql`);
  const sql = text.replace(/\r\n/g, "\n");
  return { version, name: m[2]!, file, sql, checksum: createHash("sha256").update(sql, "utf8").digest("hex") };
}

/** The migrations of a folder in version order (none when it does not exist). Files that are not `.sql` are ignored; a misnamed one is an error. */
export function loadMigrations(dir: string): Migration[] {
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".sql")) : [];
  const all = files.map((f) => readMigration(f, readFileSync(join(dir, f), "utf8"))).sort((a, b) => a.version - b.version);
  const twice = all.find((m, i) => all[i + 1]?.version === m.version);
  if (twice) throw new MigrationError(`two migrations have version ${twice.version}`);
  return all;
}

/** Applies the pending migrations on one connection; returns the files applied now. */
export async function migrate(client: Pick<pg.Client, "query">, migrations: readonly Migration[]): Promise<string[]> {
  await client.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]);
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS ${HISTORY_TABLE} (version bigint PRIMARY KEY, name text NOT NULL, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now(), duration_ms bigint NOT NULL)`);
    const history = (await client.query<{ version: string; checksum: string }>(`SELECT version, checksum FROM ${HISTORY_TABLE} ORDER BY version`)).rows;
    const applied = new Map(history.map((h) => [Number(h.version), h.checksum]));
    for (const [version, checksum] of applied) {
      const m = migrations.find((x) => x.version === version);
      if (!m) throw new MigrationError(`V${version} was applied but its file is missing (migrations are append-only)`);
      if (m.checksum !== checksum) throw new MigrationError(`${m.file} changed after it was applied (migrations are append-only: add a new one instead)`);
    }
    const last = Math.max(0, ...applied.keys());
    const pending = migrations.filter((m) => !applied.has(m.version));
    const old = pending.find((m) => m.version < last);
    if (old) throw new MigrationError(`${old.file} is older than the last applied migration V${last} (give it a higher version)`);
    for (const m of pending) {
      const started = Date.now();
      await client.query("BEGIN");
      try {
        await client.query(m.sql);
        await client.query(`INSERT INTO ${HISTORY_TABLE} (version, name, checksum, duration_ms) VALUES ($1, $2, $3, $4)`, [m.version, m.name, m.checksum, Date.now() - started]);
        await client.query("COMMIT");
      } catch (e) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw new MigrationError(`${m.file} failed: ${(e as Error).message}`);
      }
    }
    return pending.map((m) => m.file);
  } finally { await client.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => undefined); }
}

export type PgTls = false | ConnectionOptions;
/** What each PSO_DB_SSLMODE asks of a TLS connection (the meaning PostgreSQL's own clients give it). `prefer` tries TLS first. */
export function tlsOptions(mode: DatabaseSettings["sslMode"], host: string): PgTls {
  if (mode === "disable") return false;
  if (mode === "verify-full") return { rejectUnauthorized: true, checkServerIdentity: (_h, cert) => verifyIdentity(host, cert) };
  if (mode === "verify-ca") return { rejectUnauthorized: true, checkServerIdentity: () => undefined };
  return { rejectUnauthorized: false };
}

/** Whether this service has a database: one is configured, or it brings migrations. */
export const usesDatabase = (env: NodeJS.ProcessEnv, dir: string): boolean =>
  !!env["PSO_DB_HOST"]?.trim() || (existsSync(dir) && readdirSync(dir).some((f) => f.toLowerCase().endsWith(".sql")));

/** Connects once, applies the migrations, and says how the pool must connect (with `prefer`, whether the server has TLS). */
export async function prepareDatabase(db: DatabaseSettings, dir: string): Promise<{ ssl: PgTls; applied: string[] }> {
  const refused = (message: string): StartupError => new StartupError(`${message}\nnothing was started`, [{ code: "PSO_DATABASE", severity: "error", message }]);
  let migrations: Migration[];
  try { migrations = loadMigrations(dir); } catch (e) { throw refused((e as Error).message); }
  const connect = async (ssl: PgTls): Promise<pg.Client> => {
    const c = new pg.Client({ host: db.host, port: db.port, database: db.name, user: db.user, password: db.password, ssl, connectionTimeoutMillis: 10_000 });
    c.on("error", () => undefined); // a connection lost between queries is reported by the next one
    try { await c.connect(); return c; } catch (e) { await c.end().catch(() => undefined); throw e; }
  };
  let ssl = tlsOptions(db.sslMode, db.host);
  let client: pg.Client;
  try {
    try { client = await connect(ssl); }
    catch (e) {
      if (db.sslMode !== "prefer" || !/does not support SSL/i.test((e as Error).message)) throw e;
      client = await connect((ssl = false));
    }
  } catch (e) { throw refused(`the database ${db.name} at ${db.host}:${db.port} cannot be used (${(e as { code?: string }).code ?? (e as Error).message}): check PSO_DB_HOST, PSO_DB_PORT, PSO_DB_NAME, PSO_DB_USER, PSO_DB_PASSWORD and PSO_DB_SSLMODE`); }
  try {
    const applied = await migrate(client, migrations);
    log("info", "database ready", { component: "database", tls: ssl !== false, migrations: migrations.length, applied });
    return { ssl, applied };
  } catch (e) { throw refused(`migration stopped the start: ${(e as Error).message}`); }
  finally { await client.end().catch(() => undefined); }
}
