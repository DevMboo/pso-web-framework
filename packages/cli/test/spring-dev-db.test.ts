import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEV_DB_PROFILE_ID, planDevDatabase, stopDevDatabase } from "../src/spring-dev-db.ts";
import { pso, tmp } from "./helpers.ts";

const devConfig = (svc: string) => join(svc, "src", "dev", "java", "com", "pso", svc.split(/[\\/]/).pop()!, "DevDatabaseConfig.java");
const profileCount = (pom: string) => pom.split(`<id>${DEV_DB_PROFILE_ID}</id>`).length - 1;

test("a database-backed Spring service is generated with the development database, kept out of the normal build", async () => {
  const ws = join(tmp(), "ws");
  assert.equal((await pso(join(ws, ".."), "create", "workspace", "ws")).code, 0);
  assert.equal((await pso(ws, "create", "service", "shop")).code, 0);
  assert.equal((await pso(ws, "create", "service", "plain", "--template", "empty")).code, 0);

  const shop = join(ws, "services", "shop");
  const pom = readFileSync(join(shop, "pom.xml"), "utf8");
  assert.equal(profileCount(pom), 1);
  // the embedded PostgreSQL of pso dev is declared inside the profile only: the main dependency list keeps it in test scope
  const main = pom.slice(0, pom.indexOf("<profiles>"));
  assert.match(main, /<artifactId>embedded-postgres<\/artifactId>\s*<version>[^<]+<\/version>\s*<scope>test<\/scope>/);
  const profile = pom.slice(pom.indexOf(`<id>${DEV_DB_PROFILE_ID}</id>`));
  assert.match(profile, /<source>src\/dev\/java<\/source>/);
  assert.ok(!pom.includes("{{"), "every placeholder is rendered");

  const cfg = readFileSync(devConfig(shop), "utf8");
  assert.match(cfg, /^package com\.pso\.shop;/);
  assert.match(cfg, /@Profile\("pso-dev-db"\)/);
  assert.match(cfg, /setCleanDataDirectory\(false\)/);
  assert.ok(!existsSync(join(shop, "src", "main", "java", "com", "pso", "shop", "DevDatabaseConfig.java")));

  const plain = join(ws, "services", "plain");
  assert.equal(profileCount(readFileSync(join(plain, "pom.xml"), "utf8")), 0, "a service without a database gets nothing");
  assert.ok(!existsSync(join(plain, "src", "dev")));

  // database:enable gives a service made without one (or before 0.3.2) the same, once
  const first = await pso(ws, "database:enable", "postgresql", "--service", "plain");
  assert.equal(first.code, 0, first.err);
  assert.match(first.out, /profile pso-dev-db/);
  assert.equal(profileCount(readFileSync(join(plain, "pom.xml"), "utf8")), 1);
  assert.match(readFileSync(devConfig(plain), "utf8"), /^package com\.pso\.plain;/);
  await pso(ws, "database:enable", "postgresql", "--service", "plain");
  assert.equal(profileCount(readFileSync(join(plain, "pom.xml"), "utf8")), 1, "running it again changes nothing");
});

test("pso dev uses the development database only when nothing points at a real one and nothing says production", () => {
  const svc = tmp();
  writeFileSync(join(svc, "pom.xml"), `<project><profiles><profile><id>${DEV_DB_PROFILE_ID}</id></profile></profiles></project>`);
  mkdirSync(join(svc, "src", "dev", "java"), { recursive: true });

  assert.deepEqual(planDevDatabase(svc, {}), { use: true, profiles: "local,pso-dev-db" });
  assert.deepEqual(planDevDatabase(svc, { SPRING_PROFILES_ACTIVE: "local, dev" }), { use: true, profiles: "local,dev,pso-dev-db" });
  assert.deepEqual(planDevDatabase(svc, { SPRING_PROFILES_ACTIVE: "local,pso-dev-db" }), { use: true, profiles: "local,pso-dev-db" });
  assert.deepEqual(planDevDatabase(svc, { DB_URL: "jdbc:postgresql://db:5432/shop" }), { use: false });
  for (const env of [{ PSO_ENV: "production" }, { PSO_ENV: "Staging" }, { SPRING_PROFILES_ACTIVE: "prod" }, { SPRING_PROFILES_ACTIVE: "local,STAGING" }]) {
    const p = planDevDatabase(svc, env);
    assert.equal(p.use, false, JSON.stringify(env));
    assert.match((p as { note: string }).note, /development database not used/);
  }

  // a service made before 0.3.2: told how to get it, never started half-configured
  const old = tmp();
  writeFileSync(join(old, "pom.xml"), "<project></project>");
  const p = planDevDatabase(old, {});
  assert.equal(p.use, false);
  assert.match((p as { note: string }).note, /pso database:enable postgresql --service <service>/);
  // the profile without its source folder is not enough
  writeFileSync(join(old, "pom.xml"), `<project><id>${DEV_DB_PROFILE_ID}</id></project>`);
  assert.equal(planDevDatabase(old, {}).use, false);
});

test("stopping a development database touches only a postgres process running on that exact folder", () => {
  const dir = tmp();
  assert.equal(stopDevDatabase(dir), false, "no postmaster.pid: nothing runs");
  // this test's own process is alive but is not postgres: it must survive
  writeFileSync(join(dir, "postmaster.pid"), `${process.pid}\n${dir}\n0\n5432\n`);
  assert.equal(stopDevDatabase(dir), false);
  // a pid file that names another folder is not this database's
  writeFileSync(join(dir, "postmaster.pid"), `${process.pid}\n${join(dir, "elsewhere")}\n`);
  assert.equal(stopDevDatabase(dir), false);
  writeFileSync(join(dir, "postmaster.pid"), `not-a-pid\n${dir}\n`);
  assert.equal(stopDevDatabase(dir), false);
});
