import { afterEach, expect, test } from "bun:test";
import { existsSync, readdirSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { MemoryObservationLedger, sha256 } from "../src/memory-observation/ledger.ts";
import { RUNTIME_POLICY, RUNTIME_AUTHORITY, RUNTIME_REGISTRY } from "../src/memory-observation/runtime-authority.ts";
import { memoryObservationBinding, resolveMemoryObservationProjection } from "../src/memory-observation/projection.ts";
import { resolveDeliveryScope } from "../src/context-delivery/contracts.ts";
import { resolveDomainFromEvent } from "../hooks/_lib/domain-resolve.ts";
import { markQmdDirty, readQmdMaintenanceState } from "../src/qmd/maintenance.ts";
import { inspectQmdMaintenancePayload } from "./_lib/qmd-scheduler.js";
import { enrollSession } from "../src/memory-observation/enroll-session.ts";

const repository = resolve(import.meta.dir, ".."), roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
const put = (path: string, value: unknown) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, JSON.stringify(value)); };

async function hostFixture() {
  const workspace = mkdtempSync(join(tmpdir(), "engram-rollout-transition-")); roots.push(workspace);
  put(join(workspace, "engram.json"), { workspace: { id: "main" } });
  const build = await Bun.build({ entrypoints: [join(repository, "integrations/openclaw-memory-observation/index.ts")],
    target: "node", format: "esm", external: ["openclaw/plugin-sdk/core", "openclaw/plugin-sdk/session-transcript-runtime"],
    minify: false, sourcemap: "none" });
  expect(build.success).toBe(true);
  const plugin = join(workspace, "plugin.js"), bytes = Buffer.from(await build.outputs[0]!.arrayBuffer());
  writeFileSync(plugin, bytes);
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const model = "openai/gpt-6-luna", bin = join(workspace, "bin"); mkdirSync(bin);
  writeFileSync(join(bin, "openclaw"), `#!${process.execPath}\nconst args=process.argv.slice(2);\n`
    + `if(args[0]==="plugins"&&args[1]==="inspect")console.log(JSON.stringify({plugin:{source:${JSON.stringify(plugin)},enabled:true,status:"loaded"},diagnostics:[]}));\n`
    + `else if(args[0]==="config"&&args[1]==="get"&&args[2]==="agents.entries.main.model")console.log(JSON.stringify(${JSON.stringify(model)}));\n`
    + `else if(args[0]==="config"&&args[1]==="get"&&args[2]==="plugins.entries.engram-memory-observation.llm")console.log(JSON.stringify({allowModelOverride:true,allowedModels:[${JSON.stringify(model)}]}));\n`
    + `else if(args[2]==="agents.entries")console.log(JSON.stringify({team:{workspace:${JSON.stringify(workspace)}},main:{workspace:${JSON.stringify(workspace)}}}));\n`
    + `else if(args[2]==="bindings")console.log(JSON.stringify([...JSON.parse(process.env.FIXTURE_PEERS || "[]"),{type:"route",agentId:"main",match:{channel:"telegram",peer:{kind:"group",id:"-100123"}}}]));\n`
    + `else if(args[2]==="channels.telegram.groups")console.log(JSON.stringify({"-100123":{enabled:!process.env.FIXTURE_NO_GROUP}}));\n`
    + `else if(args[0]==="infer"){const sources=JSON.parse(args.at(-1)).task.sources;
       const text=JSON.stringify({schema:"engram.memory-batch-shadow-output.v1",groups:[{groupId:"one",decision:"skip",
         sourceRefs:sources.map(s=>s.sourceRef.traceId),reason:"social_noise"}]});
       const source=sources[0];
       const decision=process.env.FIXTURE_PEERS && JSON.stringify({schema:"engram.memory-batch-shadow-output.v1",
         groups:[{groupId:"one",decision:"write",sourceRefs:[source.sourceRef.traceId],assertions:[{section:"decisions",
           text:JSON.stringify(sources).includes("Amberquartz")?"Amberquartz":"Indigocedar", actorRef:"user",outcomeStatus:"decided",
           confidence:1,reasonCodes:["explicit_decision"],citations:[{traceId:source.sourceRef.traceId,evidenceRef:source.evidenceRefs[0]}]}]}]});
       console.log(JSON.stringify({ok:true,capability:"model.run",transport:"gateway",provider:"openai",model:"gpt-6-luna",
         attempts:[],outputs:[{text:decision||text,mediaUrl:null}]}));}\n`
    + `else { console.error("unexpected host call"); process.exit(91); }\n`, { mode: 0o755 });
  const common = ["--workspace", workspace, "--session-key", "agent:main:telegram:direct:123", "--scope-id", "telegram:123",
    "--approved-by", "operator", "--approved-at", "2026-10-01T00:00:00.000Z", "--effective-after", "2026-10-01T00:00:00.000Z",
    "--inference-model", model, "--max-inference-calls", "1", "--scheduler-id", "fixture"];
  const env: Record<string, string | undefined> = { ...process.env, PATH: bin + ":" + process.env.PATH, XDG_CACHE_HOME: join(workspace, "cache"), TMPDIR: workspace };
  const run = (command: string, flags = common) => Bun.spawnSync([process.execPath, join(repository, "scripts/memory-observation-rollout.ts"), command, ...flags,
    ...(command.startsWith("enable") ? ["--ack-loaded-plugin-readback", "--ack-canary", "--ack-foreground-offload",
      "--ack-decision-sidecars", "--ack-batch-cron", "--ack-immediate-evaluator-off", "--ack-kill-switch"] : [])],
    { cwd: repository, env });
  return { workspace, run, env, digest };
}

async function fixture() {
  const { workspace, run, digest } = await hostFixture();
  const plan = run("plan-batch-canary"); expect(plan.exitCode, plan.stderr.toString()).toBe(0);
  const current = JSON.parse(plan.stdout.toString()).projection;
  expect(current.pluginDigest).toBe(digest);
  // Simulate an installed-byte refresh after the Luna migration had drained.
  const before = structuredClone(current); before.pluginDigest = sha256("prior-plugin"); before.evaluation.policyDigest = sha256("prior-policy");
  const previous = structuredClone(before); previous.inference.model = "openai/gpt-5.6-terra"; previous.evaluation.policyDigest = sha256("old-policy");
  const root = join(workspace, "memory-state/memory-observation");
  put(join(root, "projection.json"), before);
  const body = { schema: "engram.memory-model-transition.v1", targetProjectionDigest: sha256(before), previousProjection: previous,
    previousQuality: null, approvedBy: "operator", approvedAt: before.approvedAt };
  const transition = { ...body, digest: sha256(body) }; put(join(root, "model-transition.json"), transition);
  const quality = { schema: "engram.memory-quality-rollout.v1", mode: "active", workspaceId: "main", pluginDigest: before.pluginDigest,
    baseEvaluationPolicyDigest: before.evaluation.policyDigest, sourcePolicyDigest: before.evaluation.batch.sourcePolicyDigest,
    applyAfter: before.consumers.dailyNote.applyAfter, exactScopes: [{ workspaceId: "main", runtimeSessionKey: current.bindings[0].runtimeSessionKey,
      scopeId: current.bindings[0].scopeId, scopeClass: current.bindings[0].scopeClass }],
    preparedAt: before.approvedAt, inventoryDigest: sha256("inventory") };
  put(join(root, "quality-rollout.json"), { ...quality, digest: sha256(quality) });
  return { root, run, current, before, transition };
}

test("canonical enable-batch-canary retires a drained migration and rebinds the quality sidecar", async () => {
  const f = await fixture(), result = f.run("enable-batch-canary");
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toMatchObject({ status: "enabled-batch-canary", qualityRolloutRebound: true, readBack: true });
  expect(JSON.parse(readFileSync(join(f.root, "projection.json"), "utf8"))).toEqual(f.current);
  expect(JSON.parse(readFileSync(join(f.root, "model-transition-history", f.transition.digest.slice(7) + ".json"), "utf8"))).toEqual(f.transition);
  expect(JSON.parse(readFileSync(join(f.root, "quality-rollout.json"), "utf8")).pluginDigest).toBe(f.current.pluginDigest);
  expect(f.run("enable-batch-canary").exitCode).toBe(0);
});

test("canonical rollout refuses outstanding work without changing the projection, sidecar or transition", async () => {
  const f = await fixture();
  put(join(f.root, "v1/queues/evaluator/pending.json"), { traceId: sha256("source"), status: "queued" });
  const paths = ["projection.json", "quality-rollout.json", "model-transition.json"];
  const before = paths.map(path => readFileSync(join(f.root, path), "utf8"));
  const result = f.run("enable-batch-canary");
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toString()).toContain("MODEL_TRANSITION_DRAIN_REQUIRED");
  expect(paths.map(path => readFileSync(join(f.root, path), "utf8"))).toEqual(before);
});

test("extend a shared v8 Worker without losing queued work or approving stale assignments", async () => {
  const { workspace, run, env } = await hostFixture();
  const file = (name: string) => join(workspace, name);
  const read = (name: string) => readFileSync(file(name), "utf8");
  const registry = "memory/domains/registry.json", projection = "memory-state/memory-observation/projection.json";
  const alpha = { sender: "space", ref: "a".repeat(32) }, beta = { sender: "space", ref: "b".repeat(32) };
  const key = "agent:team:dashboard:" + crypto.randomUUID();
  const domains = { alpha: { type: "dev-project", sessionRoute: alpha, sessionKeys: [key] },
    beta: { type: "dev-project", sessionRoute: beta, sessionKeys: [] as string[] } };
  put(file(registry), { domains });
  for (const name of Object.keys(domains)) mkdirSync(file("memory/domains/" + name));
  put(file("cache/qmd/lab.sqlite"), {});
  const config = (names: string[]) => put(file("engram.json"), {
    workspace: { id: "team" }, qmd: { index: "lab", collections: names.map(n => "domain-" + n) },
  });
  const snapshot = (name: string, names: string[]) => put(file(name), {
    schema: "engram.qmd.global-registry.v1", index: { name: "lab" },
    workspaces: [{ id: "team", path: workspace, kind: "technical", parents: [], readableCollections: names.map(n => "domain-" + n) }],
    collections: names.map(n => ({name: "domain-" + n, path: file("memory/domains/" + n), owner: "team", mask: "**/*.md"})),
  });
  config(["alpha"]);
  snapshot("one.json", ["alpha"]);
  snapshot("two.json", ["alpha", "beta"]);
  const base = ["--workspace", workspace, "--approved-by", "operator"];
  const first = [...base, "--approved-at", "2026-01-01T00:00:00Z", "--session-domains", "alpha",
    "--qmd-manifest", file("one.json"), "--inference-model", "openai/gpt-6-luna", "--scheduler-id", "fixture", "--max-inference-calls", "1"];
  const success = (result: ReturnType<typeof run>) => {
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return JSON.parse(result.stdout.toString());
  };
  success(run("enable-batch-canary", first));
  if (process.platform !== "win32") expect(statSync(dirname(file(projection))).mode & 0o777).toBe(0o700);
  const before = read(projection);
  const second = "agent:team:dashboard:" + crypto.randomUUID();
  const ledger = new MemoryObservationLedger({ workspace, workspaceId: "team", exactSessionKeys: [key, second],
    producerRegistry: RUNTIME_REGISTRY, authorityPolicy: RUNTIME_POLICY, limits: { evidenceTtlMs: 72 * 3600000, maxJobs: 1000,
      maxBytes: 67108864, maxQueueAgeMs: 168 * 3600000, maxAttempts: 2, claimTtlMs: 300000, maxInferenceCalls: 0 } });
  const admit = (runtimeSessionKey: string, slug: string, admitted: Date) => {
    const sourceTurnId = "channel-user:v1:" + slug[0].repeat(64);
    ledger.admit({ sourceTurnId, scope: { workspaceId: "team", runtimeSessionKey, scopeClass: "project", scopeId: "domain:team:" + slug },
      sourceCompletedAt: admitted.toISOString(), authority: RUNTIME_AUTHORITY,
      evidenceRefs: [{ kind: "source-turn", ref: sourceTurnId, digest: sha256("evidence") }],
      redactedEvidence: { source: { role: "user", text: "ping" }, outcome: { role: "assistant", text: "pong" } },
      trustedInputs: ["completed-source-turn", "runtime-session-key", "workspace-binding", "source-completion-time"] }, admitted);
  };
  admit(key, "alpha", new Date(Date.now() - 1200000));
  const queue = ledger.listQueue();
  expect(queue[0].status).toBe("queued");
  const add = [...base, "--approved-at", new Date(Date.now() - 900000).toISOString(), "--add-session-domain", "beta", "--qmd-manifest", file("two.json")];
  const plan = (...extra: string[]) => run("plan-batch-canary", [...add, ...extra]);
  expect(plan().stderr.toString()).toContain("unowned or unreadable");
  config(["alpha", "beta"]);
  const { planDigest } = success(plan());
  const apply = () => run("enable-batch-canary", [...add, "--plan-digest", planDigest]);
  expect(plan("--scheduler-id", "replace").exitCode).not.toBe(0);
  expect(plan("--add-session-domain", "alpha").exitCode).not.toBe(0);
  expect(run("enable-batch-canary", add).exitCode).not.toBe(0);
  expect(run("enable-batch-canary", first.map(v => v === "alpha" ? "alpha,beta" : v === file("one.json") ? file("two.json") : v))
    .stderr.toString()).toContain("different authority");
  put(file(registry), { domains: { ...domains, alpha: { ...domains.alpha, sessionRoute: { ...alpha, ref: "c".repeat(32) } } } });
  expect(apply().stderr.toString()).toContain("plan changed");
  put(file(registry), { domains: { ...domains, beta: { ...domains.beta, sessionKeys: ["agent:team:dashboard:" + crypto.randomUUID()] } } });
  expect(plan().exitCode).not.toBe(0);
  put(file(registry), { domains: { ...domains, beta: { ...domains.beta, sessionRoute: { ...beta, sender: "another" } } } });
  expect(plan().exitCode).not.toBe(0);
  put(file(registry), { domains });
  snapshot("two.json", ["beta"]);
  expect(apply().exitCode).not.toBe(0);
  mkdirSync(file("memory/domains/gamma"));
  snapshot("two.json", ["alpha", "beta", "gamma"]);
  expect(plan().stderr.toString()).toContain("changes existing workspace assignments");
  snapshot("two.json", ["alpha", "beta"]);
  expect(read(projection)).toBe(before);
  expect(success(apply())).toMatchObject({ unchanged: false, readBack: true });
  const after = read(projection), current = JSON.parse(after);
  expect(current.sessionDomains).toEqual(["alpha", "beta"]);
  expect(current.bindings).toEqual([]);
  for (const field of ["limits","inference","evaluation","captureOwnership"]) expect(current[field]).toEqual(JSON.parse(before)[field]);
  expect(current.consumers.dailyNote.applyAfter).toBe(JSON.parse(before).consumers.dailyNote.applyAfter);
  expect(ledger.listQueue()).toEqual(queue);
  enrollSession({ workspace, agentId:"team", domainName:"beta", sessionKey:second, profileId:beta.sender, routeRef:beta.ref }, () => {});
  expect(success(apply()).unchanged).toBe(true);
  expect(read(projection)).toBe(after);
  const active = resolveMemoryObservationProjection({ workspace, workspaceId: "team" });
  expect(memoryObservationBinding(active, second)?.scopeId).toBe("domain:team:beta");
  admit(second, "beta", new Date(Date.now() - 600000));
  const worker = Bun.spawnSync([process.execPath, join(repository, "scripts/memory-observation-batch-worker.ts"),
    "--workspace", workspace], { cwd: repository, env });
  expect(worker.exitCode, worker.stderr.toString() + worker.stdout.toString()).toBe(0);
  expect(ledger.listQueue()).toHaveLength(2);
  for (const item of ledger.listQueue()) expect(item).toMatchObject({ status: "terminal", reasonCode: "semantic_batch_skip" });
}, 30000);

test("add one group to v2 exact main without widening the owner or replacing the evaluation policy", async () => {
  const { workspace, run, env } = await hostFixture();
  const file = (name: string) => join(workspace, name);
  const marker = file("memory-state/memory-observation/projection.json");
  const success = (result: ReturnType<typeof run>) => {
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return JSON.parse(result.stdout.toString());
  };
  const manifest = file("qmd.json"), collections = ["main-memory", "group-memory", "domain-general"];
  put(file("engram.json"), { workspace: { id: "main" }, qmd: { index: "lab", collections } });
  put(file("memory/domains/registry.json"), { domains: { general: { type: "group-direct", group: { chatId: "-100123" } } } });
  mkdirSync(file("memory/domains/general"));
  put(file("cache/qmd/lab.sqlite"), {});
  const paths = ["main", "telegram-group--100123"].map(key => file("memory/agent-main/" + key));
  paths.push(file("memory/domains/general"));
  for (const path of paths) mkdirSync(path, {recursive:true});
  put(manifest, { schema: "engram.qmd.global-registry.v1", index: { name: "lab" },
    workspaces: [{ id: "main", path: workspace, kind: "technical", parents: [], readableCollections: collections }],
    collections: collections.map((name, i) => ({ name, path: paths[i], owner: "main", mask: i === 2 ? "**/*.md" : "*.md" })) });
  const base = ["--workspace", workspace, "--approved-by", "operator", "--qmd-manifest", manifest];
  const owner = "agent:main:main", group = "agent:main:telegram:group:-100123";
  success(run("enable-batch-canary", [...base, "--session-key", owner, "--scope-id", "workspace:main",
    "--approved-at", "2026-10-01T00:00:00Z", "--inference-model", "openai/gpt-6-luna", "--scheduler-id", "fixture",
    "--max-inference-calls", "1", "--qmd-collection", collections[0]!]));
  const before = JSON.parse(readFileSync(marker, "utf8"));
  const flags = [...base, "--add-group-domain", "general", "--approved-at", "2026-10-02T00:00:00Z"];
  const plan = () => success(run("plan-batch-canary", flags));
  const activate = (digest: string) => run("enable-batch-canary", [...flags, "--plan-digest", digest]);
  const registry = JSON.parse(readFileSync(manifest, "utf8"));
  put(manifest, { ...registry, collections: registry.collections.slice(0, 2),
    workspaces: [{ ...registry.workspaces[0], readableCollections: collections.slice(0, 2) }] });
  expect(run("plan-batch-canary", flags).stderr.toString()).toContain("one exact owned QMD collection");
  put(manifest, registry);
  const { planDigest } = plan();
  env.FIXTURE_NO_GROUP = "1";
  expect(activate(planDigest).exitCode).not.toBe(0);
  delete env.FIXTURE_NO_GROUP;
  put(marker, { ...before, bindings: [{ ...before.bindings[0], allowedChannels: ["openclaw"] }] });
  expect(activate(planDigest).exitCode).not.toBe(0);
  put(marker, before);
  success(activate(planDigest));
  const current = resolveMemoryObservationProjection({workspace, workspaceId:"main"});
  expect(current.bindings[0]).toEqual(before.bindings[0]);
  expect(current.evaluation).toEqual(before.evaluation);
  expect(current.captureOwnership).toEqual(before.captureOwnership);
  expect(memoryObservationBinding(current, group)?.scopeId).toBe("domain:main:general");
  expect(memoryObservationBinding(current, group + ":topic:1")).toBeNull();
  expect(memoryObservationBinding(current, "agent:main:telegram:direct:12")).toBeNull();
  expect(plan().unchanged).toBe(true);
  for (const change of [{ requireOwner: false }, { runtimeSessionKey: "agent:main:*", allowedChannels: ["telegram", "openclaw"] }]) {
    put(marker, { ...current, bindings: [{ ...current.bindings[0], ...change }, current.bindings[1]] });
    expect(() => resolveMemoryObservationProjection({ workspace, workspaceId: "main" })).toThrow();
  }
});

for (const moved of [false, true]) test("main v6 opts in to two verified peers with one Worker and independent daily receipts, moved=" + moved, async () => {
  const { workspace, env, run } = await hostFixture();
  const file = (name: string) => join(workspace, name);
  const read = (name: string) => JSON.parse(readFileSync(file(name), "utf8"));
  const success = (result: ReturnType<typeof run>) => {
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return JSON.parse(result.stdout.toString());
  };
  const marker = "memory-state/memory-observation/projection.json";
  const keys = ["41", "42"].map(id => "agent:main:telegram:default:direct:" + id);
  const routes = keys.map(key => ({ type: "route", agentId: "main", match: { channel: "telegram", accountId: "default",
    peer: { kind: "direct", id: key.split(":").at(-1) } }, session: { dmScope: "per-account-channel-peer" } }));
  const domains = { general: { type: "group-direct", group: { chatId: "-100123" } },
    alpha: { type: "peer-direct", peer: { chatId: "41" } }, beta: { type: "peer-direct", peer: { chatId: "42" } } };
  put(file("memory/domains/registry.json"), { domains });
  const dailyRoots = ["main", "telegram-group--100123", "telegram-default-direct-41", "telegram-default-direct-42"];
  const cols = [...dailyRoots.map((id, i) => ({ name: "notes-" + i, path: file("memory/agent-main/" + id), owner: "main", mask: "*.md" })),
    ...Object.keys(domains).map(id => ({ name: "domain-" + id, path: file("memory/domains/" + id), owner: "main", mask: "**/*.md" }))];
  for (const col of cols) mkdirSync(col.path, { recursive: true });
  const names = cols.map(c => c.name);
  const config = { workspace: { id: "main" }, qmd: { index: "lab", collections: names, maintenance: { mode: "coordinated" } } };
  put(file("engram.json"), config);
  const indexPath = file("cache/qmd/lab.sqlite");
  mkdirSync(dirname(indexPath), { recursive: true });
  writeFileSync(indexPath, "");
  const snapshot = (name: string, collections: typeof cols) => put(file(name), {
    schema: "engram.qmd.global-registry.v1", index: { name: "lab" }, collections,
    workspaces: [{ id: "main", path: workspace, kind: "technical", parents: [], readableCollections: collections.map(c => c.name) }],
  });
  snapshot("old.json", [cols[0]!, cols[1]!, cols[4]!]);
  snapshot("new.json", cols);
  const base = ["--workspace", workspace, "--approved-by", "operator", "--approved-at", "2026-10-01T00:00:00Z"];
  const old = [...base, "--qmd-manifest", file("old.json")];
  success(run("enable-batch-canary", [...old, "--session-key", "agent:main:main", "--scope-id", "workspace:main",
    "--inference-model", "openai/gpt-6-luna", "--scheduler-id", "fixture", "--max-inference-calls", "1", "--qmd-collection", names[0]!]));
  const add = (args: string[]) => [...args, "--plan-digest", success(run("plan-batch-canary", args)).planDigest];
  success(run("enable-batch-canary", add([...old, "--add-group-domain", "general"])));
  const before = read(marker);
  const args = [...base, "--qmd-manifest", file("new.json"), "--add-main-peers"];
  env.FIXTURE_PEERS = JSON.stringify(routes);
  expect(run("plan-batch-canary", args).exitCode).not.toBe(0);
  const enable = (list: string[]) => put(file("engram.json"), { ...config, memoryObservation: { mainPeerSessionKeys: list } });
  enable([keys[0]!, keys[0]!]);
  expect(run("plan-batch-canary", args).exitCode).not.toBe(0);
  enable(keys);
  const activation = add(args);
  for (const bad of [[...routes, routes[0]], [routes[1]], routes.map(r => ({ ...r, match: { ...r.match, accountId: "other" } }))]) {
    env.FIXTURE_PEERS = JSON.stringify(bad);
    expect(run("enable-batch-canary", activation).exitCode).not.toBe(0);
    expect(read(marker)).toEqual(before);
  }
  env.FIXTURE_PEERS = JSON.stringify(routes);
  success(run("enable-batch-canary", activation));
  const load = () => resolveMemoryObservationProjection({ workspace, workspaceId: "main" });
  const active = load();
  expect(active.bindings.slice(0, 2)).toEqual(before.bindings);
  expect(active.evaluation).toEqual(before.evaluation);
  expect(active.captureOwnership).toEqual(before.captureOwnership);
  expect(success(run("plan-batch-canary", args)).unchanged).toBe(true);
  put(file("engram.json"), config);
  expect(load).toThrow();
  enable(keys);
  const ledger = new MemoryObservationLedger({ workspace, workspaceId: "main", exactSessionKeys: keys,
    producerRegistry: RUNTIME_REGISTRY, authorityPolicy: RUNTIME_POLICY, limits: { evidenceTtlMs: 72 * 3600000, maxJobs: 1000,
      maxBytes: 67108864, maxQueueAgeMs: 168 * 3600000, maxAttempts: 2, claimTtlMs: 300000, maxInferenceCalls: 0 } });
  const stateDir = mkdtempSync(join(tmpdir(), "engram-peer-state-"));
  roots.push(stateDir);
  env.OPENCLAW_STATE_DIR = moved ? file(".openclaw") : stateDir;
  const key = createHash("sha256").update(indexPath).digest("hex");
  if (moved) {
    await markQmdDirty(join(env.OPENCLAW_STATE_DIR, "engram/qmd-maintenance"), {
      indexKey: key, collections: ["notes-2"], reason: "pending-before-move",
    });
    const move = Bun.spawnSync([process.execPath, join(repository, "scripts/qmd-maintenance-root.ts"),
      "--workspace", workspace, "--manifest", file("new.json"), "--state-root", stateDir,
      "--apply", "--ack-quiescent"], { env });
    expect(success(move).generation).toBe(1);
  }
  const words = ["Amberquartz", "Indigocedar"];
  for (const [i, runtimeSessionKey] of keys.entries()) {
    const { scopeId, scopeClass, requireOwner } = memoryObservationBinding(active, runtimeSessionKey)!;
    expect(scopeId).toBe("domain:main:" + ["alpha", "beta"][i]);
    expect(requireOwner).toBe(false);
    const identity = { runId: "review", sessionKey: runtimeSessionKey, agentId: "main", workspaceDir: workspace,
      expectedWorkspaceDir: workspace, channel: "telegram", accountId: "default", senderId: routes[i]!.match.peer.id };
    expect(resolveDeliveryScope(identity)?.actorId).toBe(identity.senderId);
    expect(resolveDeliveryScope({ ...identity, accountId: "other" })).toBeNull();
    expect(resolveDeliveryScope({ ...identity, senderId: "43" })).toBeNull();
    expect(resolveDomainFromEvent({ type: "agent", action: "bootstrap", sessionKey: runtimeSessionKey,
      context: { workspaceDir: workspace } }, { kinds: ["peer-direct"] })?.domainName).toBe(["alpha", "beta"][i]);
    const received = { type: "message", action: "received", sessionKey: runtimeSessionKey,
      context: { workspaceDir: workspace, chatId: identity.senderId } };
    expect(resolveDomainFromEvent(received)?.sessionSegment).toBe("telegram-default-direct-" + identity.senderId);
    expect(resolveDomainFromEvent({ ...received, sessionKey: runtimeSessionKey.replace(":default:", ":other:") })).toBeNull();
    expect(resolveDomainFromEvent({ ...received, context: { ...received.context, chatId: routes[1-i]!.match.peer.id } })).toBeNull();
    expect(resolveDomainFromEvent({ ...received, type: "agent", action: "bootstrap",
      context: { ...received.context, accountId: "other" } })).toBeNull();
    const sourceTurnId = "channel-user:v1:" + String(i+1).repeat(64);
    const admitted = new Date(Date.now() - 1200000);
    for (let retry = 0; retry < 2; retry++) ledger.admit({ sourceTurnId,
      scope: { workspaceId: "main", runtimeSessionKey, scopeClass, scopeId }, sourceCompletedAt: admitted.toISOString(),
      authority: RUNTIME_AUTHORITY, evidenceRefs: [{ kind: "source-turn", ref: sourceTurnId, digest: sha256(words[i]!) }],
      redactedEvidence: { source: { role: "user", text: words[i]! }, outcome: { role: "assistant", text: "Confirmed" } },
      trustedInputs: ["completed-source-turn", "runtime-session-key", "workspace-binding", "source-completion-time"] }, admitted);
  }
  expect(ledger.listQueue()).toHaveLength(2);
  const worker = () => Bun.spawnSync([process.execPath, join(repository, "scripts/memory-observation-batch-worker.ts"),
    "--workspace", workspace], { cwd: repository, env });
  for (let n = 0; n < 3; n++) success(worker());
  const state = "memory-state/memory-observation/v1/";
  for (const dir of ["receipts/by-operation", "qmd/index-handoffs"]) expect(readdirSync(file(state + dir))).toHaveLength(2);
  for (const [i, word] of words.entries()) {
    const root = cols[i + 2]!.path;
    const notes = readdirSync(root);
    expect(notes).toHaveLength(1);
    const note = readFileSync(join(root, notes[0]!), "utf8");
    expect(note).toContain(word);
    expect(note).not.toContain(words[1-i]!);
    expect(note.match(/<!-- engram-entry:/g)).toHaveLength(1);
  }
  // The SDK is installed separately. Use its real CLI and no model downloads.
  const cli = join(repository, "qmd-sdk/node_modules/.bin/qmd");
  if (moved) {
    expect(readQmdMaintenanceState(stateDir, key)).toMatchObject({ generation: 3,
      dirty: { collections: ["notes-2", "notes-3"] } });
    if (!existsSync(cli)) return;
    const sdk = Bun.spawnSync([process.execPath, join(repository, "qmd-sdk/peer-maintenance.fixture.ts"), workspace], { env });
    expect(success(sdk).completed).toBe(3);
    delete env.OPENROUTER_API_KEY;
    // Execute exactly the shell command generated for managed Gateway exec.
    mkdirSync(file("skills"), { recursive: true });
    symlinkSync(repository, file("skills/engram"));
    const spec = success(Bun.spawnSync([process.execPath, join(repository, "scripts/install-qmd-maintenance-cron.js"),
      "--workspace", workspace, "--manifest", file("new.json"), "--dry-run"], { env }));
    const { execArgs, report } = inspectQmdMaintenancePayload(spec.payload)!;
    const scheduled = Bun.spawnSync(["sh", "-c", execArgs.command], { env, cwd: execArgs.workdir });
    expect(scheduled.exitCode, scheduled.stderr.toString()).toBe(0);
    expect(JSON.parse(readFileSync(report, "utf8"))).toMatchObject({ stateRoot: stateDir, indexKey: key,
      status: "clean", currentGeneration: 3 });
    expect(readQmdMaintenanceState(stateDir, key)).toMatchObject({ updateCompletedGeneration: 3, embedCompletedGeneration: 3 });
    expect(readdirSync(file(state + "qmd/index-generations"))).toHaveLength(2);
  } else if (existsSync(cli)) {
    const qmd = (...args: string[]) => Bun.spawnSync([cli, "--index", "peer-check", ...args], {
      env: { ...env, HOME: stateDir, QMD_CONFIG_DIR: join(stateDir, "config"), QMD_AUTO_UPDATE: "0" },
    });
    for (const c of cols.slice(2, 4))
      expect(qmd("collection", "add", c.path, "--name", c.name, "--mask", c.mask).exitCode).toBe(0);
    for (const [i, word] of words.entries()) for (const [j, c] of cols.slice(2, 4).entries()) {
      const hits = success(qmd("search", word, "-c", c.name, "-n", "2", "--json"));
      expect(hits).toHaveLength(i === j ? 1 : 0);
    }
  }
}, 30000);
