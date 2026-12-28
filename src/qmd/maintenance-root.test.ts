import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resolveQmdContext } from "./context.ts";
import { holdQmdIndexLease, markQmdDirty, qmdMaintenancePaths, readQmdMaintenanceState } from "./maintenance.ts";
import { markWorkspaceQmdDirty } from "./maintenance-integration.ts";
import { maintenanceLocation, maintenanceRoot } from "./maintenance-root.ts";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

async function fixture() {
  const home = mkdtempSync(join(tmpdir(), "qmd-root-")); roots.push(home);
  const env = { ...process.env, OPENCLAW_STATE_DIR: join(home, "state"), XDG_CACHE_HOME: join(home, "cache") };
  const runtime = { env, platform: process.platform, homedir: () => home, markDirty: markQmdDirty, warn() {} };
  const ws = ["one", "two"].map(id => ({ id, kind: "technical", parents: [], readableCollections: [id], path: join(home, id) }));
  const external = join(home, "external");
  const manifest = join(home, "registry.json");
  const put = (path: string, data: object) => writeFileSync(path, JSON.stringify(data));
  mkdirSync(external, { mode: 0o700 });
  mkdirSync(join(home, "cache/qmd"), { recursive: true });
  put(join(home, "cache/qmd/shared.sqlite"), {});
  for (const w of ws) {
    mkdirSync(w.path);
    put(join(w.path, "engram.json"), { workspace: { id: w.id }, qmd: {
      index: "shared", collection: w.id, collections: [w.id], maintenance: { mode: "coordinated" },
    } });
  }
  put(manifest, { schema: "engram.qmd.global-registry.v1", index: { name: "shared" }, workspaces: ws,
    collections: ws.map(w => ({ owner: w.id, path: w.path, name: w.id, mask: "*.md" })) });
  const workspace = ws[0]!.path;
  const index = resolveQmdContext({ value: workspace, source: "explicit" }, runtime).physicalIndex;
  const { base, slot, marker } = maintenanceLocation(index, runtime);
  const run = (target = external, ...args: string[]) => Bun.spawnSync([process.execPath,
    join(import.meta.dir, "../../scripts/qmd-maintenance-root.ts"), "--workspace", workspace, "--manifest", manifest,
    "--state-root", target, ...args], { env });
  const apply = ["--apply", "--ack-quiescent"];
  const dirty = (i: number) => markWorkspaceQmdDirty({ workspace: ws[i]!.path, reason: "fixture" }, runtime);
  expect((await dirty(0)).generation).toBe(1);
  const resolve = () => maintenanceRoot(index, ws.map(w => w.path), runtime);
  return { home, workspace, external, index, base, slot, marker, run, apply, dirty, resolve, runtime, env, manifest };
}

test("offline move keeps bytes, identity, generation debt and one lease for every writer, including reverse move", async () => {
  const f = await fixture();
  const origin = qmdMaintenancePaths(f.base, f.index.key);
  const moved = qmdMaintenancePaths(f.external, f.index.key);
  const bytes = readFileSync(origin.state);
  expect(f.resolve()).toBe(f.base);
  const lock = f.index.path + ".engram-provision.lock";
  writeFileSync(lock, "");
  expect(f.run(f.external, ...f.apply).exitCode).not.toBe(0);
  renameSync(lock, lock + ".done");
  const registry = JSON.parse(readFileSync(f.manifest, "utf8"));
  writeFileSync(f.manifest, JSON.stringify({ schema: "engram.qmd.global-migration.v1", registry, indexPath: "/wrong" }));
  expect(f.run(f.external, ...f.apply).exitCode).not.toBe(0);
  for (const [script, ...extra] of [["qmd-maintenance-coordinator.ts"], ["install-qmd-maintenance-cron.js", "--dry-run"]]) {
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "../../scripts", script!),
      "--workspace", f.workspace, "--manifest", f.manifest, ...extra], { env: f.env });
    expect(result.stderr.toString()).toContain("does not identify this physical index");
  }
  writeFileSync(f.manifest, JSON.stringify(registry));
  for (const path of [f.external, origin.directory, origin.state]) {
    const mode = statSync(path).mode;
    chmodSync(path, mode | 0o022);
    expect(f.run(f.external, ...f.apply).exitCode).not.toBe(0);
    chmodSync(path, mode);
  }
  const release = holdQmdIndexLease(f.base, f.index.key);
  try { expect(f.run(f.external, ...f.apply).exitCode).not.toBe(0); } finally { release(); }
  expect(f.run().exitCode).toBe(0);
  expect(f.run(f.external, "--apply").exitCode).not.toBe(0);
  expect(f.resolve()).toBe(f.base);
  const move = f.run(f.external, ...f.apply);
  expect(move.exitCode, move.stderr.toString()).toBe(0);
  expect(f.resolve()).toBe(f.external);
  expect(readFileSync(moved.state)).toEqual(bytes);
  expect(statSync(f.marker).ino).toBe(statSync(f.slot).ino);
  expect((await f.dirty(1)).generation).toBe(2);
  expect((await f.dirty(0)).generation).toBe(3);
  const backup = join(f.home, "provision.json");
  const rollback = (targetExisted: boolean) => {
    writeFileSync(backup, JSON.stringify({ schema: "engram.qmd.global-provision-backup.v1", index: "shared",
      indexPath: f.index.path, targetExisted, status: "prepared", snapshot: null }));
    return Bun.spawnSync([process.execPath, join(import.meta.dir, "../../scripts/qmd-global-provision.ts"),
      "--rollback", backup, "--confirm-index", "shared", "--recover-incomplete"], { env: f.env });
  };
  expect(rollback(false).stderr.toString()).toContain("Restore the external QMD queue");
  const second = holdQmdIndexLease(f.resolve(), f.index.key);
  try {
    expect(rollback(true).stderr.toString()).toContain("maintenance lease held");
    expect(() => holdQmdIndexLease(f.resolve(), f.index.key)).toThrow();
    expect(f.run(f.external, "--restore-default", ...f.apply).exitCode).not.toBe(0);
  } finally { second(); }
  const other = join(f.home, "cache/qmd/other.sqlite");
  expect(maintenanceRoot({ path: other, key: "b".repeat(64) }, [f.workspace], f.runtime)).toBe(f.base);
  expect(f.run(f.external, "--restore-default", ...f.apply).exitCode).toBe(0);
  expect(f.resolve()).toBe(f.base);
  expect(readQmdMaintenanceState(f.base, f.index.key)).toMatchObject({ generation: 3,
    updateCompletedGeneration: 0, embedCompletedGeneration: 0, dirty: { collections: ["one", "two"] } });
});

test("a queue cannot be moved into itself, even when private", async () => {
  const f = await fixture();
  chmodSync(f.slot, 0o700);
  const state = qmdMaintenancePaths(f.base, f.index.key).state;
  const bytes = readFileSync(state);
  for (const args of [[], f.apply]) {
    expect(f.run(f.slot, ...args).exitCode).not.toBe(0);
    expect(existsSync(f.marker)).toBe(false);
    expect(readFileSync(state)).toEqual(bytes);
  }
  expect((await f.dirty(0)).generation).toBe(2);
});

test("invalid roots, symlinks, a competing CLI root and missing route or state never create a second queue", async () => {
  const f = await fixture();
  const alias = join(f.home, "alias");
  symlinkSync(f.external, alias);
  for (const target of ["relative", f.workspace, join(f.home,"two"), alias, f.base]) {
    expect(f.run(target, ...f.apply).exitCode).not.toBe(0);
  }
  expect(f.run(alias, "--state-root", f.external, ...f.apply).exitCode).not.toBe(0);
  const target = qmdMaintenancePaths(f.external, f.index.key);
  mkdirSync(target.directory);
  expect(f.run(f.external, ...f.apply).exitCode).not.toBe(0);
  renameSync(target.directory, target.directory + ".saved");
  expect(f.run(f.external, ...f.apply).exitCode).toBe(0);
  expect(() => maintenanceRoot(f.index, [], { ...f.runtime, env: {
    ...f.env, OPENCLAW_STATE_DIR: join(f.home, "wrong-home"),
  } })).toThrow();
  const run = Bun.spawnSync([process.execPath, join(import.meta.dir, "../../scripts/qmd-maintenance-coordinator.ts"),
    "--workspace", f.workspace, "--manifest", f.manifest, "--state-root", f.base, "--initial-sync", "--collections", "one"], { env: f.env });
  expect(run.stderr.toString()).toContain("conflicts");
  expect(readQmdMaintenanceState(f.external, f.index.key).generation).toBe(1);
  const state = qmdMaintenancePaths(f.external, f.index.key).state;
  for (const file of [f.marker, f.slot, state]) {
    renameSync(file, file + ".out");
    expect((await f.dirty(1)).status).toBe("error");
    renameSync(file + ".out", file);
  }
  renameSync(f.external, f.external + ".out");
  symlinkSync(f.external + ".out", f.external);
  expect((await f.dirty(0)).status).toBe("error");
});
