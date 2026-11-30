#!/usr/bin/env node
// The redis-volume init container, in a real container with the exact settings the infrastructure engine renders: what it can do (give
// the Redis volume to the user Redis runs as) and everything it cannot (any other owner value, writing data, writing its file system, the
// network, any capability but CHOWN, more processes or memory than a chown needs). Then Redis itself writes to the volume as that user.
//   node support/scripts/reference/validate-redis-volume-init.mjs [evidence.json]
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { REDIS_VOLUME_SCRIPT } from "../../../packages/infra/dist/render.js";
import { DEFAULT_IMAGES } from "../../../packages/infra/dist/contract.js";

const image = DEFAULT_IMAGES.redis;
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok, ...(ok ? {} : { detail: String(detail).slice(0, 400) }) }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  (${String(detail).slice(0, 300)})`}`); };
const docker = (...a) => { const r = spawnSync("docker", a, { encoding: "utf8", env: { ...process.env, MSYS_NO_PATHCONV: "1" } }); return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() }; };
const vol = `pso-redis-init-check-${randomBytes(4).toString("hex")}`;
const MOUNT = ["--mount", `type=volume,src=${vol},dst=/data,volume-nocopy`]; // both rendered mounts are nocopy (see render.ts)
// the confinement of the rendered service (render.ts): root with CHOWN only, no network, read-only root, no new privileges, limits
const CONFINED = ["--rm", "--user", "0:0", "--network", "none", "--read-only", "--cap-drop", "ALL", "--cap-add", "CHOWN", "--security-opt", "no-new-privileges:true",
  "--memory", "16m", "--cpus", "0.10", "--pids-limit", "8", ...MOUNT];
const init = (runAs) => docker("run", ...CONFINED, "-e", `PSO_RUN_AS=${runAs}`, "--entrypoint", "/bin/sh", image, "-c", REDIS_VOLUME_SCRIPT);
const inside = (cmd) => docker("run", ...CONFINED, "--entrypoint", "/bin/sh", image, "-c", cmd);
const owner = () => docker("run", "--rm", "--network", "none", ...MOUNT, "--entrypoint", "stat", image, "-c", "%u:%g", "/data").out;

try {
  check(`the image is the pinned Redis image (${image})`, docker("image", "inspect", image).code === 0 || docker("pull", image).code === 0);
  // why both mounts are nocopy: without it Docker copies the image's /data ownership into an EMPTY volume at every mount
  const probe = `${vol}-copy`;
  docker("volume", "create", probe);
  docker("run", "--rm", "--user", "0:0", "--cap-drop", "ALL", "--cap-add", "CHOWN", "-v", `${probe}:/data`, "--entrypoint", "chown", image, "1234:1234", "/data");
  const reverted = docker("run", "--rm", "-v", `${probe}:/data`, "--entrypoint", "stat", image, "-c", "%u:%g", "/data").out;
  docker("volume", "rm", "-f", probe);
  check(`without nocopy a later mount undoes the chown of an empty volume (Docker ${docker("version", "--format", "{{.Server.Version}}").out}: ${reverted})`, reverted === "999:1000", reverted);
  docker("volume", "create", vol);
  check("a new volume mounted nocopy is root's (0:0) until the init container gives it away", owner() === "0:0", owner());
  let r = init("1234:1234");
  check("a numeric <uid>:<gid> is applied to the volume root, and stays across mounts", r.code === 0 && owner() === "1234:1234" && owner() === "1234:1234", `${r.code} ${r.out} -> ${owner()}`);
  for (const bad of ["-R", "--reference=/etc/passwd", "0:0", "1234", "1234:", ":1234", "1:2:3", "abc:def", "1234:1234 /etc", "$(id)", ""]) {
    r = init(bad);
    check(`refused, nothing changed: PSO_RUN_AS=${JSON.stringify(bad)}`, r.code === 64 && owner() === "1234:1234", `${r.code} ${r.out} -> ${owner()}`);
  }
  r = inside("grep CapEff /proc/self/status");
  check("its only effective capability is CHOWN (CapEff 0x1)", /CapEff:\s+0000000000000001$/.test(r.out), r.out);
  r = inside("ls /sys/class/net");
  check("no network: only the loopback interface", r.code === 0 && r.out.split(/\s+/).join(",") === "lo", r.out);
  r = inside("touch /etc/pso-x 2>&1; echo rc=$?");
  check("its file system is read-only", /rc=1/.test(r.out) && /Read-only/i.test(r.out), r.out);
  r = inside("touch /data/pso-x 2>&1; echo rc=$?");
  check("root without DAC_OVERRIDE cannot write data into the volume", /rc=1/.test(r.out), r.out);
  r = inside("cat /proc/self/status | grep NoNewPrivs");
  check("no new privileges (setuid binaries gain nothing)", /NoNewPrivs:\s+1/.test(r.out), r.out);
  r = inside("for i in 1 2 3 4 5 6 7 8 9 10; do sleep 2 & done 2>&1; wait; echo done");
  check("the process limit holds (8)", /can't fork|Resource temporarily unavailable|fork/i.test(r.out), r.out);
  // Redis as the volume's new owner: it persists its append-only file
  r = docker("run", "--rm", "--user", "1234:1234", "--network", "none", "--read-only", "--tmpfs", "/tmp", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", ...MOUNT,
    "--entrypoint", "/bin/sh", image, "-c", "redis-server --dir /data --appendonly yes --port 6390 --daemonize yes --pidfile /tmp/r.pid --logfile /tmp/r.log && sleep 1 && redis-cli -p 6390 set k v && redis-cli -p 6390 shutdown && ls -ln /data");
  check("Redis running as the new owner writes its data to the volume", r.code === 0 && /appendonly/.test(r.out) && /1234\s+1234/.test(r.out), r.out);
} finally {
  docker("volume", "rm", "-f", vol);
}
const failed = results.filter((x) => !x.ok).length;
const ev = process.argv[2];
if (ev) writeFileSync(resolve(ev), JSON.stringify({ date: new Date().toISOString(), image, script: REDIS_VOLUME_SCRIPT, confinement: CONFINED.filter((x) => !x.includes(vol)), checks: results.length, passed: results.length - failed, results }, null, 2) + "\n");
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
