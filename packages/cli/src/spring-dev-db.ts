/**
 * Level 0 for a Spring service's database (0.3.2): a real PostgreSQL for local development without Docker.
 *
 * A database-backed service gets a Maven profile, `pso-dev-db`, that adds the embedded PostgreSQL (the native binaries its own tests already
 * use, downloaded once by Maven) and the source folder `src/dev/java` to `spring-boot:run`. `src/dev/java` holds DevDatabaseConfig, active
 * only with the Spring profile of the same name. A normal build (`mvn package`, the container image) never contains either.
 *
 * `pso dev` activates both when the service has a database, receives no DB_URL and the workspace has no pso.infra.json; the data lives in
 * .infra/work/db/<service> and survives restarts.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const DEV_DB_PROFILE_ID = "pso-dev-db";
export const DEV_DB_SOURCE_DIR = "src/dev/java";

export const DEV_DB_PROFILE = `    <!--
      ${DEV_DB_PROFILE_ID}: a real PostgreSQL for local development without Docker (level 0). \`pso dev\` activates it, together with the Spring
      profile of the same name, when this service receives no DB_URL and the workspace has no pso.infra.json. It adds the embedded PostgreSQL
      and ${DEV_DB_SOURCE_DIR} (DevDatabaseConfig) to spring-boot:run only; a normal build (mvn package, the container image) contains neither.
    -->
    <profile>
      <id>${DEV_DB_PROFILE_ID}</id>
      <dependencies>
        <dependency>
          <groupId>io.zonky.test</groupId>
          <artifactId>embedded-postgres</artifactId>
          <version>2.1.0</version>
        </dependency>
      </dependencies>
      <build>
        <plugins>
          <plugin>
            <groupId>org.codehaus.mojo</groupId>
            <artifactId>build-helper-maven-plugin</artifactId>
            <version>3.6.0</version>
            <executions>
              <execution>
                <id>pso-dev-sources</id>
                <phase>generate-sources</phase>
                <goals>
                  <goal>add-source</goal>
                </goals>
                <configuration>
                  <sources>
                    <source>${DEV_DB_SOURCE_DIR}</source>
                  </sources>
                </configuration>
              </execution>
            </executions>
          </plugin>
        </plugins>
      </build>
    </profile>
`;

/** Whether a service's pom.xml and sources carry the development database (a service made before 0.3.2 does not). */
export const hasDevDbProfile = (pom: string): boolean => pom.includes(`<id>${DEV_DB_PROFILE_ID}</id>`);

/** Whether a Spring service carries the development database of level 0 (pom profile and src/dev/java), or lacks it (made before 0.3.2). */
export function devDatabase(dir: string): "available" | "missing" {
  let pom = "";
  try { pom = readFileSync(join(dir, "pom.xml"), "utf8"); } catch { return "missing"; }
  return hasDevDbProfile(pom) && existsSync(join(dir, ...DEV_DB_SOURCE_DIR.split("/"))) ? "available" : "missing";
}

const PRODUCTION_PROFILES = new Set(["prod", "production", "staging"]);

/**
 * What `pso dev` does about the database of a database-backed Spring service at level 0, given the environment the service will receive.
 * It uses the development database only when nothing points the service at a real one (DB_URL) and nothing says production or staging.
 * `note` (with "<service>" for the service's name) says why it is not used, when that needs saying.
 */
export function planDevDatabase(dir: string, env: Record<string, string | undefined>): { use: true; profiles: string } | { use: false; note?: string } {
  if (env["DB_URL"]) return { use: false };
  const penv = (env["PSO_ENV"] ?? "development").toLowerCase();
  if (penv === "production" || penv === "staging") return { use: false, note: `development database not used: PSO_ENV is "${penv}"` };
  const profiles = (env["SPRING_PROFILES_ACTIVE"] ?? "local").split(",").map((p) => p.trim()).filter(Boolean);
  if (profiles.some((p) => PRODUCTION_PROFILES.has(p.toLowerCase()))) return { use: false, note: "development database not used: a production or staging Spring profile is active" };
  if (devDatabase(dir) === "missing") return { use: false, note: "no DB_URL and no development database: run `pso database:enable postgresql --service <service>` (adds an embedded PostgreSQL for pso dev), or set DB_URL" };
  return { use: true, profiles: [...new Set([...profiles, DEV_DB_PROFILE_ID])].join(",") };
}

/**
 * Stops the embedded PostgreSQL that runs on a service's development data folder, if one is still running.
 *
 * `pso dev` ends a Java service by force on Windows (taskkill /F), so the service's own shutdown never stops the database it started: without
 * this the server would keep running, hold the data folder and make the next start fail. A session that crashed leaves the same orphan; it is
 * stopped before the service starts again. Only a process named postgres that runs on exactly this folder (postmaster.pid says so) is stopped.
 */
export function stopDevDatabase(dataDir: string): boolean {
  let lines: string[];
  try { lines = readFileSync(join(dataDir, "postmaster.pid"), "utf8").split(/\r?\n/); } catch { return false; }
  const pid = Number(lines[0]);
  if (!Number.isInteger(pid) || pid <= 0 || !sameDir(lines[1] ?? "", dataDir) || !isPostgres(pid)) return false;
  if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
  else { try { process.kill(pid, "SIGINT"); } catch { return false; } } // fast shutdown: active transactions roll back, the data stays consistent
  if (!waitGone(pid, 10_000) && process.platform !== "win32") { try { process.kill(pid, "SIGQUIT"); } catch { /* gone */ } waitGone(pid, 5_000); }
  return true;
}

function sameDir(a: string, b: string): boolean {
  const norm = (p: string) => resolve(p.trim()).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
}

function isPostgres(pid: number): boolean {
  const r = process.platform === "win32"
    ? spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8" })
    : spawnSync("ps", ["-p", String(pid), "-o", "comm="], { encoding: "utf8" });
  return r.status === 0 && /(^|[\\/"])postgres(\.exe)?("|\s|$)/i.test(r.stdout.trim());
}

function waitGone(pid: number, ms: number): boolean {
  const until = Date.now() + ms;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() < until) {
    try { process.kill(pid, 0); } catch { return true; }
    Atomics.wait(pause, 0, 0, 200);
  }
  return false;
}
