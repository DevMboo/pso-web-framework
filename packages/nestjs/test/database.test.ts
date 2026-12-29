import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { HISTORY_TABLE, loadMigrations, migrate, readMigration, type Migration } from "../src/index.ts";
import { prepareDatabase, tlsOptions, usesDatabase } from "../src/database.ts";

/** A connection that keeps the history and records what it was asked. A statement that contains FAIL fails. */
function fake(history: Array<{ version: string; checksum: string }> = []) {
  const sql: string[] = [];
  const query = async (text: string, values?: unknown[]) => {
    sql.push(text);
    if (text.includes("FAIL")) throw new Error("syntax error");
    if (text.startsWith("INSERT")) history.push({ version: String(values![0]), checksum: String(values![2]) });
    return { rows: text.startsWith("SELECT version") ? [...history] : [] };
  };
  return { client: { query } as unknown as Pick<pg.Client, "query">, sql, history };
}
const m = (file: string, sql: string): Migration => readMigration(file, sql);

test("a migration is V<version>__<name>.sql; its checksum does not depend on the line ends", () => {
  assert.deepEqual([m("V12__create_items.sql", "").version, m("V12__create_items.sql", "").name], [12, "create_items"]);
  assert.equal(m("V1__a.sql", "a;\r\nb;").checksum, m("V1__a.sql", "a;\nb;").checksum);
  for (const bad of ["create.sql", "V__x.sql", "V1_x.sql", "V1__.sql", "Vx__y.sql", "V0__zero.sql", "V1__x.SQL"]) assert.throws(() => m(bad, ""), /named V<version>__<name>\.sql/, bad);
  const dir = mkdtempSync(join(tmpdir(), "pso-nest-sql-"));
  try {
    assert.deepEqual(loadMigrations(join(dir, "none")), []);
    for (const f of ["V10__b.sql", "V2__a.sql", "README.md"]) writeFileSync(join(dir, f), "");
    assert.deepEqual(loadMigrations(dir).map((x) => x.file), ["V2__a.sql", "V10__b.sql"], "in version order, not in name order");
    writeFileSync(join(dir, "V2__c.sql"), "");
    assert.throws(() => loadMigrations(dir), /two migrations have version 2/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("pending migrations run once, each in its transaction with its history row, under the lock", async () => {
  const f = fake(), all = [m("V1__a.sql", "CREATE A"), m("V2__b.sql", "CREATE B")];
  assert.deepEqual(await migrate(f.client, all), ["V1__a.sql", "V2__b.sql"]);
  assert.match(f.sql[0]!, /pg_advisory_lock/);
  assert.match(f.sql.at(-1)!, /pg_advisory_unlock/);
  assert.deepEqual(f.sql.filter((x) => /^(BEGIN|COMMIT|CREATE [AB]|INSERT)/.test(x)).map((x) => x.split(" ").slice(0, 2).join(" ")), ["BEGIN", "CREATE A", "INSERT INTO", "COMMIT", "BEGIN", "CREATE B", "INSERT INTO", "COMMIT"]);
  assert.deepEqual(await migrate(f.client, all), []);
});

test("a changed, missing, late or failing migration stops the start and the lock is given back", async () => {
  const one = m("V1__a.sql", "CREATE A"), two = m("V2__b.sql", "CREATE B");
  const applied = () => fake([{ version: "2", checksum: two.checksum }]);
  for (const [f, all, message] of [
    [applied(), [m("V2__b.sql", "CREATE OTHER")], /V2__b\.sql changed after it was applied/],
    [applied(), [], /V2 was applied but its file is missing/],
    [applied(), [one, two], /V1__a\.sql is older than the last applied migration V2/],
    [fake(), [one, m("V2__x.sql", "FAIL")], /V2__x\.sql failed: syntax error/],
  ] as const) {
    await assert.rejects(migrate(f.client, all), message);
    assert.match(f.sql.at(-1)!, /pg_advisory_unlock/);
  }
  const f = fake();
  await assert.rejects(migrate(f.client, [one, m("V2__x.sql", "FAIL")]));
  assert.ok(f.sql.includes("ROLLBACK"));
  assert.deepEqual(f.history.map((h) => h.version), ["1"], "the one before it stays applied");
});

test("PSO_DB_SSLMODE: only the verify modes check the certificate, and only verify-full its name", () => {
  assert.equal(tlsOptions("disable", "db"), false);
  for (const mode of ["prefer", "require"] as const) assert.equal((tlsOptions(mode, "db") as { rejectUnauthorized: boolean }).rejectUnauthorized, false);
  const cert = { subject: { CN: "other" }, subjectaltname: "DNS:other" } as never;
  const identity = (mode: "verify-ca" | "verify-full") => { const o = tlsOptions(mode, "db") as { rejectUnauthorized: boolean; checkServerIdentity(h: string, c: never): Error | undefined }; assert.equal(o.rejectUnauthorized, true); return o.checkServerIdentity("db", cert); };
  assert.equal(identity("verify-ca"), undefined);
  assert.ok(identity("verify-full") instanceof Error);
});

test("a database that cannot be reached stops the start with the variables to check, never the password", async () => {
  await assert.rejects(prepareDatabase({ host: "127.0.0.1", port: 1, name: "items", user: "u", password: "hunter2", sslMode: "prefer", poolSize: 1 }, "none"), (e: Error) => /ECONNREFUSED/.test(e.message) && /PSO_DB_HOST/.test(e.message) && !/hunter2/.test(e.message));
});

// A real PostgreSQL: PSO_TEST_PG_PORT names a disposable server on 127.0.0.1 (user postgres, no password).
const port = Number(process.env["PSO_TEST_PG_PORT"] ?? 0);
test("PostgreSQL: replicas that start together apply each migration once", { skip: port ? false : "PSO_TEST_PG_PORT is not set" }, async () => {
  const db = { host: "127.0.0.1", port, name: "postgres", user: "postgres", password: "", sslMode: "prefer" as const, poolSize: 2 };
  const dir = mkdtempSync(join(tmpdir(), "pso-nest-pg-"));
  const table = `nest_items_${process.pid}`;
  const c = new pg.Client({ host: db.host, port, database: db.name, user: db.user });
  await c.connect();
  try {
    await c.query(`DROP TABLE IF EXISTS ${HISTORY_TABLE}`);
    writeFileSync(join(dir, "V1__a.sql"), `CREATE TABLE ${table} (id int); INSERT INTO ${table} VALUES (1);`);
    writeFileSync(join(dir, "V2__b.sql"), `INSERT INTO ${table} VALUES (2);`);
    const runs = await Promise.all([1, 2, 3].map(() => prepareDatabase(db, dir)));
    assert.deepEqual(runs.map((r) => r.applied.length).sort(), [0, 0, 2]);
    assert.equal(runs[0]!.ssl, false, "prefer: this server has no TLS");
    assert.equal((await c.query(`SELECT * FROM ${table}`)).rows.length, 2);
    writeFileSync(join(dir, "V3__c.sql"), `INSERT INTO ${table} VALUES (3); SELECT nope;`);
    await assert.rejects(prepareDatabase(db, dir), /V3__c\.sql failed/);
    assert.equal((await c.query(`SELECT * FROM ${table}`)).rows.length, 2, "nothing of a failed migration is kept");
  } finally { await c.query(`DROP TABLE IF EXISTS ${table}, ${HISTORY_TABLE}`); await c.end(); rmSync(dir, { recursive: true, force: true }); }
});

test("a service has a database when PSO_DB_HOST is set or when it has migrations, and only then", () => {
  const dir = mkdtempSync(join(tmpdir(), "pso-nest-db-"));
  try {
    assert.equal(usesDatabase({}, join(dir, "missing")), false);
    assert.equal(usesDatabase({}, dir), false);
    assert.equal(usesDatabase({ PSO_DB_HOST: " " }, dir), false);
    assert.equal(usesDatabase({ PSO_DB_HOST: "db" }, dir), true);
    writeFileSync(join(dir, "README.md"), "x");
    assert.equal(usesDatabase({}, dir), false);
    writeFileSync(join(dir, "V1__a.sql"), "SELECT 1;");
    assert.equal(usesDatabase({}, dir), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
