import { RUNTIME_POLICY } from "../src/memory-observation/runtime-authority.ts";
import { configuredGroupDirectBindings } from "../src/memory-observation/group-bindings.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { BATCH_EVALUATOR_AUTHORITY, deriveBatchObservationId } from "../src/memory-observation/batch-observation.ts";
import { MemoryObservationLedger, sha256, deriveTraceId, type JsonValue } from "../src/memory-observation/ledger.ts";
import { classifyFleetWorkerOutput } from "../src/memory-observation/fleet-isolation.ts";
import { configuredTopicBindings } from "../src/memory-observation/topic-bindings.ts";

const roots: string[] = [];
const repository = resolve(import.meta.dir, "..");

test.each([
  ["stale transition", "MODEL_TRANSITION_IDENTITY_CHANGED", "idle"],
  ["incomplete producer migration", "PRODUCER_MIGRATION_INCOMPLETE", "blocked"],
  ["invalid producer migration", "PRODUCER_MIGRATION_INVALID", "blocked"],
  ["historical source age", "SOURCE_AGE_EXCEEDED", "blocked"],
] as const)("%s reports its precise blocker without inference or queue mutation", async (kind,reason,status) => {
  const workspace = mkdtempSync(join(tmpdir(), "memory-batch-transition-blocker-")); roots.push(workspace);
  const put = (relative: string, value: unknown) => {
    const path = join(workspace, relative); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, JSON.stringify(value));
  };
  const registry = JSON.parse(readFileSync(join(repository, "contracts/memory-observation/v1/producer-registry.json"), "utf8"));
  const scope = { workspaceId: "main", runtimeSessionKey: "agent:main:telegram:direct:100000001", scopeClass: "self" as const, scopeId: "telegram:100000001" };
  const at = "2026-09-01T00:00:00.000Z";
  put("engram.json", { workspace: { id: "main" } });
  put("memory-state/memory-observation/projection.json", {
    schema: "engram.memory-observation-rollout.v2", workspaceId: "main", enabled: true, mode: "canary",
    bindings: [{ runtimeSessionKey: scope.runtimeSessionKey, scopeClass: scope.scopeClass, scopeId: scope.scopeId, requireOwner: true, allowedChannels: ["telegram"] }],
    pluginDigest: await sourcePluginDigest(), inference: { provider: "openai", model: "openai/gpt-6-luna", evaluateAfter: at },
    evaluation: { mode: "batch-cron", policyDigest: sha256("evaluation"), batch: { sourcePolicyDigest: sha256(RUNTIME_POLICY),
      inactivityGapSeconds: 300, maxTurns: 8, maxEvidenceBytes: 262144, maxAgeSeconds: 900, maxInferenceCallsPerRun: 1, schedulerId: "fixture" } },
    limits: { evidenceTtlHours: 72, maxJobs: 1000, maxBytes: 67108864, maxQueueAgeHours: 168, maxAttempts: 2, claimTtlSeconds: 300, maxInferenceCalls: 1 },
    consumers: { dailyNote: { mode: "canary", applyAfter: at, timezone: "UTC", allowedObservationClasses: ["episodic.event", "episodic.decision"], maxAppliesPerWake: 1 } },
    captureOwnership: { owner: "observer", effectiveAfter: at, foregroundDailyNoteCapture: "disabled" }, approvedBy: "operator", approvedAt: at,
  });
  const ledger = new MemoryObservationLedger({ workspace, workspaceId: "main", exactSessionKeys: [scope.runtimeSessionKey], producerRegistry: registry,
    authorityPolicy: RUNTIME_POLICY, limits: { evidenceTtlMs: 72 * 3600000, maxJobs: 1000, maxBytes: 67108864,
      maxQueueAgeMs: 168 * 3600000, maxAttempts: 2, claimTtlMs: 300000, maxInferenceCalls: 0 } });
  const now = new Date(), sourceTurnId = `channel-user:v1:${"d".repeat(64)}`;
  const historical = kind === "historical source age";
  const admitted = ledger.admit({ sourceTurnId, scope,
    sourceCompletedAt: new Date(now.getTime() - (historical ? 73 * 3600000 : 0)).toISOString(),
    authority: registry.producers.find((entry: any) => entry.id === "openclaw-runtime"),
    evidenceRefs: [{ kind: "source-turn", ref: sourceTurnId, digest: sha256("evidence") }],
    redactedEvidence: { source: { role: "user", text: "request" }, outcome: { role: "assistant", text: "completion" } },
    trustedInputs: ["completed-source-turn", "runtime-session-key", "workspace-binding", "source-completion-time"] }, now);
  const queuePath = join(workspace, "memory-state/memory-observation/v1/queues/evaluator", admitted.envelope.traceId.slice(7) + ".json");
  const queueBefore = readFileSync(queuePath, "utf8");
  if(kind==="stale transition")put("memory-state/memory-observation/model-transition.json", { schema: "engram.memory-model-transition.v1", digest: sha256("stale") });
  else if (!historical) mkdirSync(join(workspace,"memory-state/memory-observation/batch-live-store/memory-batch-live/v1/producer-migrations",sha256(scope).slice(7),kind==="incomplete producer migration"?sha256("migration").slice(7):"invalid-record-name"),{recursive:true});
  const bin = join(workspace, "bin"); mkdirSync(bin);
  writeFileSync(join(bin, "openclaw"), "#!/bin/sh\nexit 91\n", { mode: 0o755 });
  const run = () => Bun.spawnSync([process.execPath, join(repository, "scripts/memory-observation-batch-worker.ts"), "--workspace", workspace],
    { cwd: repository, env: { ...process.env, PATH: bin + ":" + process.env.PATH } });
  const result = run();
  expect(result.exitCode, result.stderr.toString()).toBe(historical ? 0 : 1);
  const report = JSON.parse(result.stdout.toString());
  if (historical) {
    expect(report.execution).toEqual({ status: "ok", exitCode: 0, errors: [], warnings: ["blocked:"+reason] });
    expect(report.qualityBlockers).toEqual([]);
    expect(report.historicalBlockers).toEqual([{ runtimeSessionKey: scope.runtimeSessionKey, reason }]);
    expect(report.health.status).toBe("degraded");
    expect(report.health.reasons).not.toContain("quality_pending_bundle_requires_reconciliation");
    // Same retained queue on the next real CLI pass must not recreate the
    // scheduler failure streak or be mistaken for completed memory.
    const repeated = run(); expect(repeated.exitCode, repeated.stderr.toString()).toBe(0);
    expect(JSON.parse(repeated.stdout.toString()).execution.warnings).toEqual(report.execution.warnings);
  } else {
    expect(report.execution.errors).toContain("blocked:"+reason);
    expect(report.qualityBlockers).toEqual([{ runtimeSessionKey: scope.runtimeSessionKey, reason }]);
    expect(report.historicalBlockers).toEqual([]);
  }
  expect(report.health.reasons).toContain(reason);
  expect(report.evaluation.status).toBe(status);
  const fleet=classifyFleetWorkerOutput("main",{exitCode:result.exitCode,output:result.stdout.toString()});
  expect(fleet.semanticStatus).toBe(historical ? "ok" : "blocked");
  expect(fleet.blockedReasons).toEqual(historical ? [] : [reason]);
  expect(readFileSync(queuePath, "utf8")).toBe(queueBefore);
});

test.each(["pre-activation", "revoked route"])("batch worker accounts %s without model calls", async (kind) => {
  const revoked = kind === "revoked route";
  const workspace = mkdtempSync(join(tmpdir(), "memory-batch-pre-activation-")); roots.push(workspace);
  const put = (relative: string, value: unknown) => {
    const path = join(workspace, relative); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, JSON.stringify(value));
  };
  const registry = JSON.parse(readFileSync(join(repository, "contracts/memory-observation/v1/producer-registry.json"), "utf8"));
  const policy = RUNTIME_POLICY;
  expect(sha256(policy)).not.toBe(sha256(JSON.parse(readFileSync(join(repository, "contracts/memory-observation/v1/authority-policy.json"), "utf8"))));
  const authority = registry.producers.find((entry: any) => entry.id === "openclaw-runtime");
  const sessionKey = revoked ? "agent:fixture-main:dashboard:00000000-0000-4000-8000-000000000001" : "agent:fixture-main:telegram:direct:100000001";
  const scope = { workspaceId: "fixture-main", runtimeSessionKey: sessionKey, scopeClass: revoked ? "project" as const : "self" as const, scopeId: revoked ? "domain:fixture-main:alpha" : "telegram:100000001" };
  const at = "2026-08-25T00:00:00.000Z", before = revoked ? new Date().toISOString() : "2026-08-24T18:00:00.000Z";
  put("engram.json", { workspace: { id: "fixture-main" } });
  put("memory-state/memory-observation/projection.json", {
    workspaceId: "fixture-main", enabled: true, mode: "canary",
    ...(revoked ? { schema: "engram.memory-observation-rollout.v8", sessionDomains: ["alpha"], bindings: [] }
      : { schema: "engram.memory-observation-rollout.v2", bindings: [{ runtimeSessionKey: sessionKey, scopeClass: scope.scopeClass, scopeId: scope.scopeId, requireOwner: true, allowedChannels: ["telegram"] }] }),
    pluginDigest: await sourcePluginDigest(), inference: { provider: "openai", model: "openai/gpt-5.6-terra", evaluateAfter: at },
    evaluation: { mode: "batch-cron", policyDigest: sha256("evaluation"), batch: { sourcePolicyDigest: sha256(policy),
      inactivityGapSeconds: 300, maxTurns: 8, maxEvidenceBytes: 262144, maxAgeSeconds: 900, maxInferenceCallsPerRun: 1, schedulerId: "fixture-batch" } },
    limits: { evidenceTtlHours: 72, maxJobs: 1000, maxBytes: 67108864, maxQueueAgeHours: 168, maxAttempts: 2, claimTtlSeconds: 300, maxInferenceCalls: 1 },
    consumers: { dailyNote: { mode: "canary", applyAfter: at, timezone: "UTC", allowedObservationClasses: ["episodic.event", "episodic.decision"], maxAppliesPerWake: 1,
      ...(revoked ? { qmdBinding: { resolver: "exact-session-registry", manifestPath: join(workspace, "manifest.json"), workspaceRegistryDigest: sha256("manifest") } } : {}) } },
    captureOwnership: { owner: "observer", effectiveAfter: at, foregroundDailyNoteCapture: "disabled" }, approvedBy: "operator", approvedAt: at,
  });
  const ledger = new MemoryObservationLedger({ workspace, workspaceId: "fixture-main", exactSessionKeys: [sessionKey], producerRegistry: registry,
    authorityPolicy: policy, limits: { evidenceTtlMs: 72 * 3600000, maxJobs: 1000, maxBytes: 67108864,
      maxQueueAgeMs: 168 * 3600000, maxAttempts: 2, claimTtlMs: 300000, maxInferenceCalls: 0 } });
  const sourceTurnId = `channel-user:v1:${"a".repeat(64)}`;
  ledger.admit({ sourceTurnId, scope, sourceCompletedAt: before, authority,
    evidenceRefs: [{ kind: "source-turn", ref: sourceTurnId, digest: sha256("evidence") }],
    redactedEvidence: { source: { role: "user", text: "old request" }, outcome: { role: "assistant", text: "old completion" } },
    trustedInputs: ["completed-source-turn", "runtime-session-key", "workspace-binding", "source-completion-time"] }, new Date(before));
  if (revoked) {
    put("memory/domains/registry.json", { domains: { alpha: { type: "dev-project", enabled: false,
      sessionRoute: { sender: "space", ref: "a".repeat(32) }, sessionKeys: [sessionKey] } } });
    expect(ledger.listQueue()[0].status).toBe("queued");
  }
  const bin = join(workspace, "bin"); mkdirSync(bin);
  const host = revoked ? `[ "$*" = "config get agents.entries" ] || exit 91
echo '${JSON.stringify({ "fixture-main": { workspace } })}'` : "exit 91";
  writeFileSync(join(bin, "openclaw"), `#!/bin/sh\n${host}\n`, { mode: 0o755 });
  const run = () => Bun.spawnSync([process.execPath, join(repository, "scripts/memory-observation-batch-worker.ts"), "--workspace", workspace],
    { cwd: repository, env: { ...process.env, PATH: bin + ":" + process.env.PATH } });
  const result = run(); expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toMatchObject({ evaluation: { status: "idle" }, health: { pending: 0, terminalFailures: revoked ? 1 : 0 } });
  expect(ledger.listQueue()[0]).toMatchObject({ status: "terminal", attempt: 0, reasonCode: revoked ? "session_unbound_not_evaluated" : "pre_activation_not_evaluated" });
  expect(run().exitCode).toBe(0);
});

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function sourcePluginDigest(): Promise<`sha256:${string}`> {
  const build = await Bun.build({
    entrypoints: [join(repository, "integrations", "openclaw-memory-observation", "index.ts")],
    target: "node",
    format: "esm",
    external: ["openclaw/plugin-sdk/core", "openclaw/plugin-sdk/session-transcript-runtime"],
    minify: false,
    sourcemap: "none",
    write: false,
  });
  if (!build.success || build.outputs.length !== 1) throw new Error("memory observation plugin build failed");
  return `sha256:${createHash("sha256").update(Buffer.from(await build.outputs[0]!.arrayBuffer())).digest("hex")}`;
}

describe("memory observation batch worker CLI", () => {
  test("empty topics skip host calls, but unfinished work still checks host routes", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "memory-batch-worker-idle-topic-")); roots.push(workspace);
    const put = (relative: string, value: unknown) => {
      const path = join(workspace, relative); mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(value));
    };
    put("engram.json", { workspace: { id: "project" } });
    put("memory/domains/registry.json", { domains: { smm: { type: "topic-thread", topic: { chatId: "-100123", topicId: "2" } } } });
    mkdirSync(join(workspace, "memory/domains/smm"), { recursive: true });
    const bindings = configuredTopicBindings({ agents: { entries: { project: { workspace } } },
      channels: { telegram: { groups: { "-100123": { enabled: true, topics: { "2": { enabled: true, agentId: "project" } } } } } } }, workspace, "project", ["smm"]);
    const hash = sha256("policy"), at = "2026-09-01T00:00:00.000Z";
    put("memory-state/memory-observation/projection.json", {
      schema: "engram.memory-observation-rollout.v4", workspaceId: "project", enabled: true, mode: "canary", bindings,
      pluginDigest: await sourcePluginDigest(), inference: { provider: "openai", model: "openai/gpt-5.6-terra", evaluateAfter: at },
      evaluation: { mode: "batch-cron", policyDigest: hash, batch: { sourcePolicyDigest: hash, inactivityGapSeconds: 300,
        maxTurns: 8, maxEvidenceBytes: 262144, maxAgeSeconds: 900, maxInferenceCallsPerRun: 1, schedulerId: "group-worker" } },
      limits: { evidenceTtlHours: 72, maxJobs: 1000, maxBytes: 67108864, maxQueueAgeHours: 168, maxAttempts: 2, claimTtlSeconds: 300, maxInferenceCalls: 1 },
      consumers: { dailyNote: { mode: "canary", applyAfter: at, timezone: "UTC", allowedObservationClasses: ["episodic.event", "episodic.decision"],
        maxAppliesPerWake: 1, qmdBinding: { resolver: "exact-session-registry", manifestPath: join(workspace, "manifest.json"), workspaceRegistryDigest: hash } } },
      captureOwnership: { owner: "observer", effectiveAfter: at, foregroundDailyNoteCapture: "disabled" }, approvedBy: "operator", approvedAt: at,
    });
    // Fail any host config or inference invocation. The empty path must not call it.
    const bin = join(workspace, "bin"); mkdirSync(bin);
    writeFileSync(join(bin, "openclaw"), "#!/bin/sh\nexit 91\n", { mode: 0o755 });
    const run = () => Bun.spawnSync([process.execPath, join(repository, "scripts/memory-observation-batch-worker.ts"), "--workspace", workspace],
      { cwd: repository, env: { ...process.env, PATH: bin + ":" + process.env.PATH } });
    const idle = run(); expect(idle.exitCode).toBe(0);
    expect(JSON.parse(idle.stdout.toString())).toMatchObject({ fastPath: "no_pending_work", evaluation: { status: "idle" } });
    // The same unresolved historical gap must remain visible without making
    // every empty pass fail and eventually auto-disabling the entire fleet.
    const gapPath = "memory-state/memory-observation/v1/pre-admission/checkpoints/" + "b".repeat(64) + ".json";
    const gapBody={schema:"engram.memory-admission-checkpoint.v1",candidateId:sha256("historical-gap"),scope:{workspaceId:"project",runtimeSessionKey:bindings[0]!.runtimeSessionKey,scopeClass:bindings[0]!.scopeClass,scopeId:bindings[0]!.scopeId},stage:"terminal_gap",createdAt:"2026-08-01T00:00:00.000Z",updatedAt:"2026-08-01T00:00:00.000Z"};
    put(gapPath,{...gapBody,checkpointDigest:sha256(gapBody)});
    const gapBefore = readFileSync(join(workspace, gapPath), "utf8");
    for (let pass = 0; pass < 2; pass++) {
      const historical = run(); expect(historical.exitCode).toBe(0);
      expect(JSON.parse(historical.stdout.toString())).toMatchObject({
        fastPath: "no_pending_work", health: { status: "degraded", admissionGaps: 1 },
        execution: { status: "ok", exitCode: 0, errors: [] },
      });
    }
    expect(readFileSync(join(workspace, gapPath), "utf8")).toBe(gapBefore);
    put("memory-state/memory-observation/v1/queues/evaluator/" + "a".repeat(64) + ".json",
      { schema: "engram.memory-observation-ledger-queue.v1", traceId:sha256("pending"),status: "queued" });
    const pending = run(); expect(pending.exitCode).not.toBe(0);
    expect(pending.stderr.toString()).toContain("topic host route read-back failed");
  });

  test("empty group-direct shares the worker fast path, but unfinished work still checks host routes", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "memory-batch-worker-idle-group-")); roots.push(workspace);
    const put = (relative: string, value: unknown) => {
      const path = join(workspace, relative); mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(value));
    };
    put("engram.json", { workspace: { id: "project" } });
    put("memory/domains/registry.json", { domains: { smm: { type: "group-direct", group: { chatId: "-100123" } } } });
    mkdirSync(join(workspace, "memory/domains/smm"), { recursive: true });
    const bindings = configuredGroupDirectBindings({ agents: { entries: { project: { workspace } } },
      channels: { telegram: { groups: { "-100123": { enabled: true } } } },
      bindings: [{ type: "route", agentId: "project", match: { channel: "telegram", peer: { kind: "group", id: "-100123" } } }] }, workspace, "project", ["smm"]);
    const hash = sha256("policy"), at = "2026-09-01T00:00:00.000Z";
    put("memory-state/memory-observation/projection.json", {
      schema: "engram.memory-observation-rollout.v5", workspaceId: "project", enabled: true, mode: "canary", bindings,
      pluginDigest: await sourcePluginDigest(), inference: { provider: "openai", model: "openai/gpt-5.6-terra", evaluateAfter: at },
      evaluation: { mode: "batch-cron", policyDigest: hash, batch: { sourcePolicyDigest: hash, inactivityGapSeconds: 300,
        maxTurns: 8, maxEvidenceBytes: 262144, maxAgeSeconds: 900, maxInferenceCallsPerRun: 1, schedulerId: "group-worker" } },
      limits: { evidenceTtlHours: 72, maxJobs: 1000, maxBytes: 67108864, maxQueueAgeHours: 168, maxAttempts: 2, claimTtlSeconds: 300, maxInferenceCalls: 1 },
      consumers: { dailyNote: { mode: "canary", applyAfter: at, timezone: "UTC", allowedObservationClasses: ["episodic.event", "episodic.decision"],
        maxAppliesPerWake: 1, qmdBinding: { resolver: "exact-session-registry", manifestPath: join(workspace, "manifest.json"), workspaceRegistryDigest: hash } } },
      captureOwnership: { owner: "observer", effectiveAfter: at, foregroundDailyNoteCapture: "disabled" }, approvedBy: "operator", approvedAt: at,
    });
    // Fail any host config or inference invocation. The empty path must not call it.
    const bin = join(workspace, "bin"); mkdirSync(bin);
    writeFileSync(join(bin, "openclaw"), "#!/bin/sh\nexit 91\n", { mode: 0o755 });
    const run = () => Bun.spawnSync([process.execPath, join(repository, "scripts/memory-observation-batch-worker.ts"), "--workspace", workspace],
      { cwd: repository, env: { ...process.env, PATH: bin + ":" + process.env.PATH } });
    const idle = run(); expect(idle.exitCode).toBe(0);
    expect(JSON.parse(idle.stdout.toString())).toMatchObject({ fastPath: "no_pending_work", evaluation: { status: "idle" } });
    // The same unresolved historical gap must remain visible without making
    // every empty pass fail and eventually auto-disabling the entire fleet.
    const gapPath = "memory-state/memory-observation/v1/pre-admission/checkpoints/" + "b".repeat(64) + ".json";
    const gapBody={schema:"engram.memory-admission-checkpoint.v1",candidateId:sha256("historical-gap"),scope:{workspaceId:"project",runtimeSessionKey:bindings[0]!.runtimeSessionKey,scopeClass:bindings[0]!.scopeClass,scopeId:bindings[0]!.scopeId},stage:"terminal_gap",createdAt:"2026-08-01T00:00:00.000Z",updatedAt:"2026-08-01T00:00:00.000Z"};
    put(gapPath,{...gapBody,checkpointDigest:sha256(gapBody)});
    const gapBefore = readFileSync(join(workspace, gapPath), "utf8");
    for (let pass = 0; pass < 2; pass++) {
      const historical = run(); expect(historical.exitCode).toBe(0);
      expect(JSON.parse(historical.stdout.toString())).toMatchObject({
        fastPath: "no_pending_work", health: { status: "degraded", admissionGaps: 1 },
        execution: { status: "ok", exitCode: 0, errors: [] },
      });
    }
    expect(readFileSync(join(workspace, gapPath), "utf8")).toBe(gapBefore);
    put("memory-state/memory-observation/v1/queues/evaluator/" + "a".repeat(64) + ".json",
      { schema: "engram.memory-observation-ledger-queue.v1", traceId:sha256("pending"),status: "queued" });
    const pending = run(); expect(pending.exitCode).not.toBe(0);
    expect(pending.stderr.toString()).toContain("topic host route read-back failed");
  });

  test("treats an absent or disabled projection as an idle rollback state", () => {
    for (const projection of [null, { enabled: false }]) {
      const workspace = mkdtempSync(join(tmpdir(), "memory-batch-worker-disabled-"));
      roots.push(workspace);
      writeFileSync(join(workspace, "engram.json"), JSON.stringify({ workspace: { id: "main" } }));
      if (projection) {
        const path = join(workspace, "memory-state", "memory-observation", "projection.json");
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, JSON.stringify(projection));
      }
      const result = Bun.spawnSync([
        process.execPath,
        join(repository, "scripts", "memory-observation-batch-worker.ts"),
        "--workspace",
        workspace,
      ], { cwd: repository });
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout.toString())).toEqual({
        status: "disabled",
        reason: "projection_inactive",
        workspaceId: "main",
      });
    }
  });

  test("fails closed when projection is not pinned to the exact source plugin bytes", () => {
    const workspace = mkdtempSync(join(tmpdir(), "memory-batch-worker-digest-"));
    roots.push(workspace);
    writeFileSync(join(workspace, "engram.json"), JSON.stringify({ workspace: { id: "fixture-main" } }));
    const projectionPath = join(workspace, "memory-state", "memory-observation", "projection.json");
    mkdirSync(dirname(projectionPath), { recursive: true });
    writeFileSync(projectionPath, JSON.stringify({
      schema: "engram.memory-observation-rollout.v2", workspaceId: "fixture-main", enabled: true, mode: "canary",
      bindings: [{ runtimeSessionKey: "agent:fixture-main:telegram:direct:100000001", scopeClass: "self", scopeId: "telegram:100000001", requireOwner: true, allowedChannels: ["telegram"] }],
      pluginDigest: `sha256:${"0".repeat(64)}`,
      inference: { provider: "openai", model: "openai/gpt-5.6-sol", evaluateAfter: "2026-08-24T00:00:00.000Z" },
      evaluation: { mode: "batch-cron", policyDigest: `sha256:${"1".repeat(64)}`, batch: { sourcePolicyDigest: `sha256:${"2".repeat(64)}`, inactivityGapSeconds: 60, maxTurns: 10, maxEvidenceBytes: 65536, maxAgeSeconds: 600, maxInferenceCallsPerRun: 1, schedulerId: "fixture-batch" } },
      limits: { evidenceTtlHours: 72, maxJobs: 100, maxBytes: 1048576, maxQueueAgeHours: 168, maxAttempts: 2, claimTtlSeconds: 300, maxInferenceCalls: 1 },
      consumers: { dailyNote: { mode: "canary", applyAfter: "2026-08-24T00:00:00.000Z", timezone: "UTC", allowedObservationClasses: ["episodic.event", "episodic.decision"], maxAppliesPerWake: 1 } },
      captureOwnership: { owner: "observer", effectiveAfter: "2026-08-24T00:00:00.000Z", foregroundDailyNoteCapture: "disabled" },
      approvedBy: "operator", approvedAt: "2026-08-24T00:00:00.000Z",
    }));
    const result = Bun.spawnSync([process.execPath, join(repository, "scripts", "memory-observation-batch-worker.ts"), "--workspace", workspace], { cwd: repository });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain("plugin digest mismatch");
  });

  test("reconciles a queued daily-note observation from a superseded exact scope", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "memory-batch-worker-reconcile-"));
    roots.push(workspace);
    writeFileSync(join(workspace, "engram.json"), JSON.stringify({ workspace: { id: "main" } }));
    const projectionPath = join(workspace, "memory-state", "memory-observation", "projection.json");
    mkdirSync(dirname(projectionPath), { recursive: true });
    writeFileSync(projectionPath, JSON.stringify({
      schema: "engram.memory-observation-rollout.v3", workspaceId: "main", enabled: true, mode: "canary",
      bindings: [{ runtimeSessionKey: "agent:main:*", scopeClass: "self", scopeId: "workspace:main", requireOwner: true, allowedChannels: ["telegram", "openclaw"] }],
      pluginDigest: await sourcePluginDigest(),
      inference: { provider: "openai", model: "openai/gpt-5.6-terra", evaluateAfter: "2026-09-02T11:28:00.000Z" },
      evaluation: { mode: "batch-cron", policyDigest: sha256("current-batch-policy"), batch: { sourcePolicyDigest: sha256("source-policy"), inactivityGapSeconds: 300, maxTurns: 8, maxEvidenceBytes: 262144, maxAgeSeconds: 900, maxInferenceCallsPerRun: 1, schedulerId: "engram-memory-batch-main" } },
      limits: { evidenceTtlHours: 72, maxJobs: 1000, maxBytes: 67108864, maxQueueAgeHours: 168, maxAttempts: 2, claimTtlSeconds: 300, maxInferenceCalls: 1 },
      consumers: { dailyNote: { mode: "canary", applyAfter: "2026-09-03T19:26:12.000Z", timezone: "Europe/Moscow", allowedObservationClasses: ["episodic.event", "episodic.decision"], maxAppliesPerWake: 1, qmdBinding: { resolver: "exact-session-registry", manifestPath: join(workspace, "ops", "qmd-migration.json"), workspaceRegistryDigest: sha256("workspace-registry") } } },
      captureOwnership: { owner: "observer", effectiveAfter: "2026-09-03T19:26:12.000Z", foregroundDailyNoteCapture: "disabled" },
      approvedBy: "operator", approvedAt: "2026-09-03T19:26:12.000Z",
    }));
    const sourceTurnId = `channel-user:v1:${"d".repeat(64)}`;
    const traceId=deriveTraceId("main","agent:main:telegram:direct:100000001",sourceTurnId);
    const identity = {
      bundleId: sha256("superseded-scope-bundle"),
      groupId: "group-1",
      assertionIndex: 0,
      observationClass: "episodic.decision" as const,
      evaluationPolicyDigest: sha256("superseded-batch-policy"),
    };
    const observationBase = {
      schema: "engram.memory-batch-observation.v1" as const,
      observationId: deriveBatchObservationId(identity),
      bundleId: identity.bundleId,
      groupId: identity.groupId,
      assertionIndex: identity.assertionIndex,
      scope: { workspaceId: "main", runtimeSessionKey: "agent:main:telegram:direct:100000001", scopeClass: "self" as const, scopeId: "telegram:100000001" },
      sourceRefs: [{ traceId, sourceTurnId, sourceDigest: sha256("source"), evidenceDigest: sha256("evidence"), sourceCompletedAt: "2026-09-02T11:20:00.000Z" }],
      producer: BATCH_EVALUATOR_AUTHORITY,
      observationClass: identity.observationClass,
      targetConsumer: "daily-note" as const,
      payload: { section: "decisions" as const, text: "Superseded scope must terminate.", actorRef: "user" as const, outcomeStatus: "decided" as const },
      citations: [{ traceId, evidenceRef: { kind: "source-turn" as const, ref: sourceTurnId, digest: sha256("citation") } }],
      sourceCompletedAt: "2026-09-02T11:20:00.000Z",
      confidence: 0.99,
      reasonCodes: ["explicit_decision"],
      evaluationPolicyDigest: identity.evaluationPolicyDigest,
      completedAt: "2026-09-02T11:22:35.729Z",
    };
    const envelopePath=join(workspace,"memory-state/memory-observation/v1/envelopes",traceId.slice(7)+".json");mkdirSync(dirname(envelopePath),{recursive:true});
    writeFileSync(envelopePath,JSON.stringify({schema:"engram.memory-observation-job.v1",traceId,sourceTurnId,scope:observationBase.scope,sourceDigest:sha256("source"),evidenceDigest:sha256("evidence"),policyDigest:sha256("source-policy"),sourceCompletedAt:observationBase.sourceCompletedAt,admittedAt:observationBase.completedAt}));
    const observation = { ...observationBase, observationDigest: sha256(observationBase as unknown as JsonValue) };
    const observationPath = join(workspace, "memory-state", "memory-observation", "v1", "observations", "batch", `${observation.observationId.slice(7)}.json`);
    mkdirSync(dirname(observationPath), { recursive: true });
    writeFileSync(observationPath, JSON.stringify(observation));
    const queuePath = join(workspace, "memory-state", "memory-observation", "v1", "consumers", "daily-note", "queue", `${observation.observationId.slice(7)}.json`);
    mkdirSync(dirname(queuePath), { recursive: true });
    writeFileSync(queuePath, JSON.stringify({
      schema: "engram.memory-observation-consumer-queue.v1", consumer: "daily-note", observationId: observation.observationId,
      traceId, status: "queued", attempt: 0, maxAttempts: 3, createdAt: observation.completedAt, updatedAt: observation.completedAt,
      claimedAt: null, claimToken: null, terminalAt: null, reasonCode: null,
    }));

    const result = Bun.spawnSync([process.execPath, join(repository, "scripts", "memory-observation-batch-worker.ts"), "--workspace", workspace], { cwd: repository });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toMatchObject({ evaluation: { status: "idle" }, apply: { status: "idle" } });
    expect(JSON.parse(readFileSync(queuePath, "utf8"))).toMatchObject({
      status: "terminal",
      reasonCode: "policy_superseded_before_apply",
    });
  });
});

test('v2 sidecar admits existing contextual effects through CLI and producer rollback without inference',async()=>{
 const {fixture,now}=await import('../tests/fixtures/memory-observation/contextual/bundle.ts');
 const {contextualBatchObservations}=await import('../src/memory-observation/contextual-batch-observation.ts');
 const {contextualEvaluationDigest,qualityTransitionInventory}=await import('../src/memory-observation/quality-rollout.ts');
 for(const mode of ['active','drain'] as const){
  const workspace=mkdtempSync(join(tmpdir(),'quality-cli-'));roots.push(workspace);
  const put=(path:string,v:unknown)=>{const f=join(workspace,path);mkdirSync(dirname(f),{recursive:true});writeFileSync(f,JSON.stringify(v));};
  put('engram.json',{workspace:{id:'alpha'}});
  const bundle=fixture(['Save the timer fix.'],['actor-a'],['Timer fix saved.']);
  const scope={workspaceId:'alpha',runtimeSessionKey:bundle.partition.runtimeSessionKey,scopeClass:'self' as const,scopeId:'workspace:alpha'};
  const basePolicy=sha256('cli-base'),pluginDigest=await sourcePluginDigest(),at='2026-09-01T00:00:00.000Z';
  put('memory-state/memory-observation/projection.json',{
    schema:'engram.memory-observation-rollout.v2',workspaceId:'alpha',enabled:true,mode:'canary',
    bindings:[{...scope,workspaceId:undefined,requireOwner:true,allowedChannels:['telegram']}],pluginDigest,
    inference:{provider:'openai',model:'openai/gpt-5.6-terra',evaluateAfter:at},
    evaluation:{mode:'batch-cron',policyDigest:basePolicy,batch:{sourcePolicyDigest:sha256('source-policy'),inactivityGapSeconds:300,maxTurns:8,maxEvidenceBytes:262144,maxAgeSeconds:900,maxInferenceCallsPerRun:1,schedulerId:'fixture-quality'}},
    limits:{evidenceTtlHours:72,maxJobs:100,maxBytes:10485760,maxQueueAgeHours:168,maxAttempts:2,claimTtlSeconds:300,maxInferenceCalls:1},
    consumers:{dailyNote:{mode:'canary',applyAfter:at,timezone:'UTC',allowedObservationClasses:['episodic.event','episodic.decision'],maxAppliesPerWake:1}},
    captureOwnership:{owner:'observer',effectiveAfter:at,foregroundDailyNoteCapture:'disabled'},approvedBy:'operator',approvedAt:at});
  const traceId=bundle.inputs[0]!.traceId;
  const observation=contextualBatchObservations({schema:'engram.memory-contextual-output.v2',assertions:[{id:'timer',section:'decisions',text:'The user requested saving the timer fix.',subject:'timer fix',resolution:'explicit',actorRef:'user',status:'requested',spans:[{traceId,role:'user',purpose:'assertion',quote:'Save the timer fix.'}]}],dispositions:[{traceId,kind:'asserted',assertionIds:['timer'],reason:'Explicit instruction.'}]},bundle,contextualEvaluationDigest(basePolicy),now)[0]!;
  put('memory-state/memory-observation/v1/observations/batch/'+observation.observationId.slice(7)+'.json',observation);
  const rollout={schema:'engram.memory-quality-rollout.v1',mode,workspaceId:'alpha',pluginDigest,baseEvaluationPolicyDigest:basePolicy,sourcePolicyDigest:sha256('source-policy'),applyAfter:at,exactScopes:[scope],preparedAt:now.toISOString(),inventoryDigest:qualityTransitionInventory(workspace).inventoryDigest};
  put('memory-state/memory-observation/quality-rollout.json',{...rollout,digest:sha256(rollout)});
  const bin=join(workspace,'bin');mkdirSync(bin);writeFileSync(join(bin,'openclaw'),'#!/bin/sh\nexit 79\n',{mode:0o755});
  const run=()=>Bun.spawnSync([process.execPath,join(repository,'scripts/memory-observation-batch-worker.ts'),'--workspace',workspace],{cwd:repository,env:{...process.env,PATH:bin+':'+process.env.PATH}});
  const result=run();expect(result.stderr.toString()).toBe('');expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString()).apply.status).toBe('applied');
  const note=readFileSync(join(workspace,'memory/agent-alpha/telegram-direct-100000001/2026-09-01.md'),'utf8');
  expect(note).toContain('Поручено');expect(note).toContain('The user requested saving the timer fix.');
  expect(run().exitCode).toBe(0);
  expect(readFileSync(join(workspace,'memory/agent-alpha/telegram-direct-100000001/2026-09-01.md'),'utf8')).toBe(note);
 }
});
