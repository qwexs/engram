import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { defineCanaryQmdRuntimeResolver } from "../src/memory-observation/qmd-binding-preflight.ts";
import { resolveQmdContext } from "../src/qmd/context.ts";
import { readQmdMaintenanceState } from "../src/qmd/maintenance.ts";

const roots: string[] = [];
const repo = resolve(import.meta.dir, "..");
afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "daily-handoff-"));
  roots.push(root);
  const workspace = join(root, "workspace"), state = join(root, "state");
  const session = "telegram-direct-100000001";
  const dir = join(workspace, "memory/agent-main", session);
  const primary = join(workspace, "memory/agent-main/main");
  const queue = join(workspace, "memory-state/daily-handoff-v1");
  const file = join(workspace, "registry.json");
  const env = { PATH: process.env.PATH, HOME: root, OPENCLAW_STATE_DIR: state,
    XDG_CACHE_HOME: join(root, "cache"), ENGRAM_TZ: "UTC", FAKE_QMD_LOG: join(root, "log") };
  const collections = ["primary", "exact"];
  const put = (path: string, value: unknown) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
  };
  mkdirSync(dir, { recursive: true });
  mkdirSync(primary);
  const fake = join(root, "fixture.ts");
  put(fake, 'if(process.argv[2]==="--max-docs-per-batch")process.argv.splice(2,2);await import(' +
    JSON.stringify(join(repo, "tests/fixtures/fake-qmd.js")) + ');');
  put(join(workspace, "engram.json"), { agent: "agent-main", workspace: { id: "main" },
    qmd: { index: "global", collection: "primary", collections, maintenance: { mode: "coordinated" },
      command: process.execPath, commandArgs: [fake] } });
  const ctx = () => resolveQmdContext({ value: workspace, source: "explicit" },
    { env, homedir: () => root, platform: process.platform });
  const db = ctx().physicalIndex.path;
  if (!db.startsWith(root + "/")) throw Error("non-fixture path");
  put(db, "");
  const context = ctx();
  const registry = { schema: "engram.qmd.global-registry.v1", index: { name: "global" },
    collections: [{ name: "primary", owner: "main", path: primary, mask: "*.md" },
      { name: "exact", owner: "main", path: dir, mask: "*.md" }],
    workspaces: [{ id: "main", path: workspace, kind: "technical", parents: [], readableCollections: [...collections] }] };
  put(file, registry);
  const at = "2026-01-01T00:00:00.000Z";
  const hash = "sha256:" + "a".repeat(64);
  const projection = join(workspace, "memory-state/memory-observation/projection.json");
  put(projection, { schema: "engram.memory-observation-rollout.v1", workspaceId: "main",
    mode: "canary", enabled: true, pluginDigest: hash, approvedBy: "fixture", approvedAt: at,
    bindings: [{ runtimeSessionKey: "agent:main:telegram:direct:100000001", scopeClass: "self",
      scopeId: "workspace:main", requireOwner: true, allowedChannels: ["telegram"] }],
    inference: { provider: "test", model: "test/model", evaluateAfter: at },
    limits: { evidenceTtlHours: 72, maxJobs: 100, maxBytes: 65536, maxQueueAgeHours: 24,
      maxAttempts: 2, claimTtlSeconds: 30, maxInferenceCalls: 1 },
    consumers: { dailyNote: { mode: "canary", applyAfter: at, timezone: "UTC",
      allowedObservationClasses: ["episodic.event"], maxAppliesPerWake: 1,
      qmdBinding: defineCanaryQmdRuntimeResolver({ workspace, workspaceId: "main", manifestPath: file, context }) } } });
  const fault = join(root, "fault.ts");
  put(fault, 'import {mock} from "bun:test";const path=' +
    JSON.stringify(join(repo, "src/qmd/maintenance-integration.ts")) +
    ';const actual={...await import(path)};mock.module(path,()=>({...actual,markWorkspaceQmdDirty:()=>process.exit(86)}));');
  const args = (id = "alpha", text = "E1-marker", preload = "") => [process.execPath,
    ...(preload ? ["--preload", preload] : []), join(repo, "scripts/daily-note-append.js"),
    "--workspace", workspace, "--session", session, "--section", "learnings", "--text", text,
    ...(id ? ["--operation-id", id] : [])];
  const options = { cwd: workspace, env };
  const write = (id?: string, text?: string, preload?: string) => Bun.spawnSync(args(id, text, preload), options);
  const pass = (code = 0) => {
    const p = Bun.spawnSync([process.execPath, join(repo, "scripts/qmd-maintenance-coordinator.ts"),
      "--workspace", workspace, "--manifest", file], options);
    if (p.exitCode !== code) throw Error(p.stderr.toString() + p.stdout.toString());
    return JSON.parse(p.stdout.toString());
  };
  const note = () => join(dir, readdirSync(dir).find(s => s.endsWith(".md"))!);
  const count = () => readFileSync(note(), "utf8").split("E1-marker").length - 1;
  const dirty = () => readQmdMaintenanceState(join(state, "engram/qmd-maintenance"), context.physicalIndex.key);
  return { write, pass, count, note, dirty, root, queue, dir, state, registry, file, put, fault, args, options, projection };
}

for (const crash of [true, false]) test(crash ? "exit before dirty" : "dirty failure is pending", () => {
  const f = fixture();
  if (!crash) f.put(f.state, "unavailable");
  const result = f.write("alpha", undefined, crash ? f.fault : "");
  if (result.exitCode !== (crash ? 86 : 2)) throw Error(result.stderr.toString());
  if (!crash) {
    expect(JSON.parse(result.stdout.toString()).status).toBe("pending");
    rmSync(f.state);
  }
  expect(f.count()).toBe(1);
  expect(f.dirty().generation).toBe(0);
  expect(f.pass()).toMatchObject({ status: "ok", daily: { recovered: 1, failures: [] } });
  expect(f.pass().status).toBe("clean");
  expect(f.write().exitCode).toBe(0);
  expect(f.dirty().generation).toBe(1);
  expect(f.count()).toBe(1);
});

test("no durable intent means no note", () => {
  const f = fixture();
  f.put(f.queue, "blocked");
  expect(f.write().exitCode).toBe(1);
  expect(readdirSync(f.dir)).toEqual([]);
  expect(f.dirty().generation).toBe(0);
});

test("exact not primary, ID conflict, same text distinct IDs, legacy invocation", () => {
  const f = fixture();
  const first = f.write();
  if (first.exitCode) throw Error(first.stderr.toString());
  expect(f.dirty().dirty.collections).toEqual(["exact"]);
  expect(f.write().exitCode).toBe(0);
  expect(f.write("alpha", "different").exitCode).toBe(1);
  expect(f.write("beta").exitCode).toBe(0);
  const noId = JSON.parse(f.write("").stdout.toString());
  expect(noId.operationId).toBeTruthy();
  expect(f.write(noId.operationId).exitCode).toBe(0);
  expect(f.count()).toBe(3);
});

test("concurrent processes, same and different IDs", async () => {
  const f = fixture();
  const children = ["a","a","a","b","b","c"].map(id => Bun.spawn(f.args(id), f.options));
  for (const child of children) expect(await child.exited).toBe(0);
  expect(f.count()).toBe(3);
  expect(readdirSync(join(f.queue, "done"))).toHaveLength(3);
});

test("next day retry retains original note", () => {
  const f = fixture();
  const fixed = join(f.root, "clock.ts");
  f.put(fixed, 'Date.prototype.toLocaleDateString = () => "2001-02-03";');
  expect(f.write("alpha", undefined, fixed).exitCode).toBe(0);
  expect(f.write().exitCode).toBe(0);
  expect(readdirSync(f.dir)).toEqual(["2001-02-03.md"]);
  expect(f.count()).toBe(1);
});

for (const change of ["mask", "root", "owner", "foreign", "index", "markdown"]) test("reject " + change, () => {
  const f = fixture();
  rmSync(f.projection);
  expect(f.write().exitCode).toBe(2);
  const entry = f.registry.collections[1]!;
  if (change === "mask") entry.mask = "**/*.md";
  if (change === "root") entry.path += "-other";
  if (change === "owner") {
    f.registry.workspaces[0]!.id = "other";
    for (const c of f.registry.collections) c.owner = "other";
  }
  if (change === "foreign") {
    entry.name = "foreign";
    f.registry.workspaces[0]!.readableCollections[1] = "foreign";
  }
  if (change === "index") f.registry.index.name = "elsewhere";
  if (change === "markdown") f.put(f.note(), readFileSync(f.note(), "utf8").replace("E1-marker", "changed"));
  f.put(f.file, f.registry);
  if (change === "index") expect(() => f.pass()).toThrow("index mismatch");
  else expect(f.pass(1).status).toBe("partial");
  expect(f.dirty().generation).toBe(0);
  expect(readdirSync(join(f.queue, "pending"))).toHaveLength(1);
});

test("dirty published, receipt rename failed: retry does not append twice", () => {
  const f = fixture();
  // First establish the pending operation without a writer-side resolver.
  const projection = readFileSync(f.projection, "utf8");
  rmSync(f.projection);
  expect(f.write().exitCode).toBe(2);
  f.put(f.projection, projection);
  const done = join(f.queue, "done");
  const name = readdirSync(join(f.queue, "pending"))[0]!;
  // Simulate interrupted acknowledgment by deleting the empty destination directory.
  rmSync(done, { recursive: true });
  const result = f.pass(1);
  expect(result.status).toBe("partial");
  expect(f.dirty().generation).toBe(1);
  mkdirSync(done);
  expect(f.pass().status).toBe("ok");
  expect(f.pass().status).toBe("clean");
  expect(readdirSync(done)).toEqual([name]);
  expect(f.write().exitCode).toBe(0);
  expect(f.count()).toBe(1);
});

test("coordinator and foreground retry overlap without losing the handoff", async () => {
  const f = fixture();
  expect(f.write("alpha", undefined, f.fault).exitCode).toBe(86);
  const retry = Bun.spawn(f.args(), f.options);
  f.pass();
  expect(await retry.exited).toBe(0);
  f.pass();
  expect(f.pass().status).toBe("clean");
  expect(f.dirty().generation).toBeGreaterThan(0);
  expect(f.count()).toBe(1);
});

test("pending without Markdown cannot produce clean or invent an entry", () => {
  const f = fixture();
  expect(f.write("alpha", undefined, f.fault).exitCode).toBe(86);
  rmSync(f.note());
  expect(f.pass(1).status).toBe("partial");
  expect(f.dirty().generation).toBe(0);
  expect(readdirSync(f.dir)).toEqual([]);
  expect(f.write().exitCode).toBe(0);
  expect(f.count()).toBe(1);
});

test("failed QMD retains exact dirty until coordinator retries", () => {
  const f = fixture();
  expect(f.write("alpha", undefined, f.fault).exitCode).toBe(86);
  Object.assign(f.options.env, { FAKE_QMD_MODE: "non-zero" });
  expect(f.pass(1).status).toBe("partial");
  expect(f.dirty().dirty).toMatchObject({ bm25: true, vectors: true, collections: ["exact"] });
  Object.assign(f.options.env, { FAKE_QMD_MODE: "" });
  expect(f.pass().status).toBe("ok");
  expect(f.pass().status).toBe("clean");
  expect(f.count()).toBe(1);
});

for (const mode of ["legacy", "shadow"]) test("old CLI remains usable: " + mode, () => {
  const f = fixture();
  const file = join(f.options.cwd, "engram.json");
  const config = JSON.parse(readFileSync(file, "utf8"));
  config.qmd.maintenance.mode = mode;
  f.put(file, config);
  expect(f.write("").exitCode).toBe(0);
  expect(f.count()).toBe(1);
  expect(f.dirty().generation).toBe(mode === "legacy" ? 0 : 1);
  expect(readFileSync(f.note(), "utf8")).not.toContain("engram-daily:");
});

test("no caller ID means independent appends", () => {
  const f = fixture();
  expect(f.write("").exitCode).toBe(0);
  expect(f.write("").exitCode).toBe(0);
  expect(f.count()).toBe(2);
});
