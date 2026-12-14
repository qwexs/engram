import { afterEach, expect, test } from "bun:test";
import { symlinkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { defineCanaryQmdRuntimeResolver, preflightCanaryQmdBinding } from "../src/memory-observation/qmd-binding-preflight.ts";
import { resolveQmdContext } from "../src/qmd/context.ts";
import { readQmdMaintenanceState } from "../src/qmd/maintenance.ts";

const roots: string[] = [];
const repo = resolve(import.meta.dir, "..");
afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });

function fixture(primaryMask = "*.md", directMask = "*.md", project = false) {
  const root = mkdtempSync(join(tmpdir(), "daily-handoff-"));
  roots.push(root);
  const workspace = join(root, "workspace"), state = join(root, "state");
  const session = project ? "agent:main:thread:one" : "telegram-direct-100000001";
  const dir = project ? join(workspace, "memory/domains/alpha") : join(workspace, "memory/agent-main", session);
  const primary = join(workspace, "memory/agent-main/main");
  const queue = join(workspace, "memory-state/daily-handoff-v1");
  const file = join(workspace, "registry.json");
  const env = { PATH: process.env.PATH, HOME: root, OPENCLAW_STATE_DIR: state,
    XDG_CACHE_HOME: join(root, "cache"), ENGRAM_TZ: "UTC", FAKE_QMD_LOG: join(root, "log") };
  const exact = project ? "domain-alpha" : "exact";
  const collections = ["primary", exact];
  const put = (path: string, value: unknown) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
  };
  mkdirSync(dir, { recursive: true });
  mkdirSync(primary, { recursive: true });
  if (project) put(join(workspace, "memory/domains/registry.json"), {
    domains: { alpha: { type: "dev-project", sessionKeys: [session, "agent:main:thread:two"] } },
  });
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
    collections: [{ name: "primary", owner: "main", path: primary, mask: primaryMask },
      { name: exact, owner: "main", path: dir, mask: directMask }],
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
  return { context, write, pass, count, note, dirty, root, queue, dir, state, registry, file, put, fault, args, options, projection };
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

function intentFault(f: ReturnType<typeof fixture>, hold = false) {
  const preload = join(f.root, hold ? "hold.ts" : "kill.ts");
  f.put(preload, `
    import {mock} from "bun:test";
    import {writeFileSync, existsSync} from "node:fs";
    const path = ${JSON.stringify(join(repo,"src/qmd/daily-handoff.ts"))};
    const actual = {...await import(path)};
    mock.module(path, () => ({ ...actual, prepareDaily(input) {
      const op = actual.prepareDaily(input);
      if (!${hold}) process.kill(process.pid, "SIGKILL");
      writeFileSync("ready", op.key);
      const deadline = Date.now()+10000;
      while (!existsSync("release") && Date.now()<deadline) Bun.sleepSync(10);
      return op;
    }}));
  `);
  return preload;
}

function interrupted(f: ReturnType<typeof fixture>, id = "") {
  const result = f.write(id, undefined, intentFault(f));
  expect(result.signalCode).toBe("SIGKILL");
  expect(result.stdout.length).toBe(0);
  expect(readdirSync(f.dir)).toEqual([]);
  const pending = readdirSync(join(f.queue, "pending")).filter(s => s.endsWith(".json"));
  expect(pending).toHaveLength(1);
  return pending[0]!.slice(0, -5);
}

test("anonymous crash after intent leaves persistent partial despite independent progress", () => {
  const f = fixture();
  const key = interrupted(f);
  expect(f.write("").exitCode).toBe(0);
  const other = f.args("other", "healthy", f.fault);
  other[other.indexOf("--session")+1] = "main";
  expect(Bun.spawnSync(other, f.options).exitCode).toBe(86);
  const pass = f.pass(1);
  expect(pass.daily).toEqual({ recovered: 1, failures: ["main:" + key] });
  expect(pass.status).toBe("partial");
  expect(f.dirty().dirty.bm25).toBe(false);
  expect(f.count()).toBe(1);
  expect(f.pass(1).status).toBe("partial");
});

function retire(f: ReturnType<typeof fixture>, key: string, token?: string, owner = "main", failure = false) {
  const result = Bun.spawnSync([process.execPath, join(repo, "scripts/daily-note-retire.ts"),
    "--workspace", f.options.cwd, "--owner", owner, "--key", key,
    ...(token ? ["--apply", token] : ["--dry-run"])], f.options);
  if (failure) {
    expect(result.exitCode).toBe(1);
    return result.stderr.toString();
  }
  if (result.exitCode !== 0) throw Error(result.stderr.toString());
  return JSON.parse(result.stdout.toString());
}

test("retire exact dead anonymous writer only; preserve history and unaffected operations", () => {
  const f = fixture();
  const key = interrupted(f);
  const pending = join(f.queue, "pending", key + ".json");
  const original = readFileSync(pending, "utf8");
  expect(original).not.toContain("E1-marker");
  retire(f, key, undefined, "wrong", true);
  retire(f, "0".repeat(64), undefined, "main", true);
  const dry = retire(f, key);
  expect(dry.status).toBe("dry-run");
  expect(readFileSync(pending, "utf8")).toBe(original);
  expect(f.pass(1).status).toBe("partial");
  expect(f.write("").exitCode).toBe(0);
  expect(retire(f, key, dry.token, "main", true)).toContain("stale");
  const before = readFileSync(f.note(), "utf8");
  const token = retire(f, key).token;
  const lock = f.note() + ".engram-write-lock";
  mkdirSync(lock);
  expect(retire(f, key, token, "main", true)).toContain("lock timed out");
  rmSync(lock, { recursive: true });
  const result = retire(f, key, token);
  expect(result.status).toBe("retired");
  expect(JSON.parse(readFileSync(result.receipt, "utf8"))).toMatchObject({ owner: "main", key, token });
  expect(readFileSync(join(dirname(result.receipt), "intent.json"), "utf8")).toBe(original);
  expect(readFileSync(f.note(), "utf8")).toBe(before);
  expect(readdirSync(join(f.queue, "done"))).toHaveLength(1);
  expect(f.pass().status).toBe("ok");
  expect(f.pass().status).toBe("clean");
});

test("live anonymous writer paused after publish cannot be retired", async () => {
  const f = fixture();
  const child = Bun.spawn(f.args("", undefined, intentFault(f, true)), f.options);
  try {
    const ready = join(f.options.cwd, "ready");
    for (let i=0; i<100 && !Bun.file(ready).size; i++) await Bun.sleep(15);
    const key = readFileSync(ready, "utf8");
    expect(retire(f, key, undefined, "main", true)).toContain("alive");
    expect(retire(f, key, "0".repeat(64), "main", true)).toContain("alive");
    expect(f.pass(1).status).toBe("partial");
  } finally {
    f.put(join(f.options.cwd, "release"), "go");
    await child.exited;
  }
  expect(child.exitCode).toBe(0);
  expect(f.count()).toBe(1);
  expect(f.pass().status).toBe("ok");
});

test("explicit ID cannot be retired; original retry still works", () => {
  const f = fixture();
  const key = interrupted(f, "alpha");
  expect(retire(f,key,undefined,"main",true)).toContain("not provably unstarted");
  expect(f.write().exitCode).toBe(0);
  expect(f.count()).toBe(1);
});

test("started anonymous write cannot be retired before dirty", () => {
  const f = fixture();
  expect(f.write("", undefined, f.fault).exitCode).toBe(86);
  const key = readdirSync(join(f.queue, "pending"))[0]!.slice(0,-5);
  expect(retire(f,key,undefined,"main",true)).toContain("not provably unstarted");
  expect(f.count()).toBe(1);
  expect(f.pass().status).toBe("ok");
});

test("one confirmation cannot consume a second orphan or evidence of writing", () => {
  const f = fixture();
  const first = interrupted(f);
  expect(f.write("", undefined, intentFault(f)).signalCode).toBe("SIGKILL");
  const second = readdirSync(join(f.queue, "pending")).find(n => n !== first + ".json")!.slice(0,-5);
  const plan = retire(f, first);
  expect(retire(f, second, plan.token, "main", true)).toContain("invalid confirmation");
  retire(f, first, plan.token);
  expect(f.pass(1).daily.failures).toEqual(["main:" + second]);
  const next = retire(f, second);
  f.put(join(f.dir, next.day + ".md"), "<!-- engram-daily:" + second + " -->");
  expect(retire(f, second, next.token, "main", true)).toContain("operation evidence");
  expect(readdirSync(join(f.queue, "pending"))).toEqual([second + ".json"]);
});

// Compatibility boundary: pin the real mask shape before computing the resolver digest.
function writeMain(f: ReturnType<typeof fixture>) {
  const args = f.args("main-record");
  args[args.indexOf("--session") + 1] = "main";
  return Bun.spawnSync(args, f.options);
}

test("mixed pinned masks: coordinator recovers recursive main, exact DM stays strict", () => {
  const f = fixture("**/*.md");
  const first = writeMain(f);
  expect(first.exitCode).toBe(2);
  expect(first.stderr.toString()).toContain("missing exact-session collection");
  const record = JSON.parse(first.stdout.toString());
  expect(record.status).toBe("pending");
  expect(f.dirty().generation).toBe(0);
  expect(f.write("direct-record").exitCode).toBe(0);
  expect(f.dirty().dirty.collections).toEqual(["exact"]);
  expect(f.pass()).toMatchObject({ status: "ok", daily: { recovered: 1, failures: [] } });
  expect(f.dirty().dirty.bm25).toBe(false);
  expect(f.pass().status).toBe("clean");
  const retry = writeMain(f);
  expect(retry.exitCode).toBe(0);
  expect(JSON.parse(retry.stdout.toString()).replay).toBe(true);
  expect(readFileSync(record.file, "utf8").split("E1-marker")).toHaveLength(2);
  expect(f.dirty().generation).toBe(2);
});

test("recursive primary alone marks only primary and retains nested files", () => {
  const f = fixture("**/*.md");
  const nested = join(f.registry.collections[0]!.path, "retrieval/card.md");
  f.put(nested, "nested");
  expect(writeMain(f).exitCode).toBe(2);
  Object.assign(f.options.env, { FAKE_QMD_MODE: "non-zero" });
  expect(f.pass(1).daily.recovered).toBe(1);
  expect(f.dirty().dirty.collections).toEqual(["primary"]);
  expect(readFileSync(nested, "utf8")).toBe("nested");
  Object.assign(f.options.env, { FAKE_QMD_MODE: "" });
  expect(f.pass().status).toBe("ok");
  expect(f.pass().status).toBe("clean");
});

for (const change of ["primary", "owner", "mask", "parent", "duplicate", "index", "session", "pin", "file"]) {
  test("recursive recovery rejects " + change, () => {
    const f = fixture("**/*.md", "**/*.md");
    const result = change === "session" ? f.write() : writeMain(f);
    expect(result.exitCode).toBe(2);
    const entry = f.registry.collections[0]!;
    if (change === "primary" || change === "session") {
      const file = join(f.options.cwd, "engram.json");
      const cfg = JSON.parse(readFileSync(file, "utf8"));
      cfg.qmd.collection = "exact";
      f.put(file, cfg);
    }
    if (change === "owner") {
      f.registry.workspaces[0]!.id = "foreign";
      for (const c of f.registry.collections) c.owner = "foreign";
    }
    if (change === "mask") entry.mask = "**/*";
    if (change === "parent") entry.path = dirname(entry.path);
    if (change === "duplicate") f.registry.collections[1]!.path = entry.path;
    if (change === "index") f.registry.index.name = "foreign";
    if (change === "pin") {
      const p = JSON.parse(readFileSync(f.projection, "utf8"));
      p.consumers.dailyNote.qmdBinding.workspaceRegistryDigest = "sha256:" + "0".repeat(64);
      f.put(f.projection, p);
    }
    if (change === "file") {
      const path = JSON.parse(result.stdout.toString()).file;
      const nested = join(dirname(path), "nested", "copy.md");
      f.put(nested, readFileSync(path, "utf8"));
      rmSync(path);
      symlinkSync(nested, path);
    }
    f.put(f.file, f.registry);
    if (change === "index") expect(() => f.pass()).toThrow("index mismatch");
    else if (change === "duplicate") expect(() => f.pass()).toThrow("registry is invalid");
    else expect(f.pass(1).status).toBe("partial");
    expect(f.dirty().generation).toBe(0);
    expect(readdirSync(join(f.queue, "pending"))).toHaveLength(1);
  });
}

test("recursive primary remains forbidden to the Worker for the very same main session", () => {
  const f = fixture("**/*.md");
  expect(() => preflightCanaryQmdBinding({
    workspace: f.options.cwd, context: f.context, manifest: JSON.parse(readFileSync(f.file, "utf8")),
    runtimeSessionKey: "agent:main:main", qmdCollection: "primary",
    timezone: "UTC", applyAfter: "2026-01-01T00:00:00.000Z",
  })).toThrow("wrong mask");
});

test("recursive main requires agreement between separate pinned and coordinator manifests", () => {
  const f = fixture("**/*.md");
  const pinned = join(f.options.cwd, "pinned.json");
  f.put(pinned, f.registry);
  const projection = JSON.parse(readFileSync(f.projection, "utf8"));
  projection.consumers.dailyNote.qmdBinding.manifestPath = pinned;
  f.put(f.projection, projection);
  expect(writeMain(f).exitCode).toBe(2);
  const drift = structuredClone(f.registry);
  drift.workspaces[0]!.kind = "business";
  f.put(f.file, drift);
  expect(f.pass(1).daily.failures).toHaveLength(1);
  expect(f.dirty().generation).toBe(0);
  f.put(f.file, f.registry);
  expect(f.pass().daily.recovered).toBe(1);
  expect(f.pass().status).toBe("clean");
});

test("one project collection recovers a pending note without replaying it into a second session", () => {
  const f = fixture("*.md", "**/*.md", true);
  expect(f.write("alpha", undefined, f.fault).exitCode).toBe(86);
  expect(f.pass()).toMatchObject({ status: "ok", daily: { recovered: 1, failures: [] } });
  expect(f.write().exitCode).toBe(0);
  expect(f.count()).toBe(1);
  const second = (id: string) => Bun.spawnSync(f.args(id).map(v =>
    v === "agent:main:thread:one" ? "agent:main:thread:two" : v), f.options);
  expect(second("alpha").stderr.toString()).toContain("operation ID conflict");
  expect(second("beta").exitCode).toBe(0);
  expect(f.count()).toBe(2);
  expect(f.dirty().generation).toBe(2);
});
