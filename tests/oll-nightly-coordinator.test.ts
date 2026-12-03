import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { NightlySpawnRequestV1, RegistrySnapshotV1, WorkspaceRegistryAdapter } from "../src/oll/contracts";
import { canonicalizeJcs, computeHandoffDigest, sha256Digest } from "../src/oll/handoff-v2";
import { computeActionIdV3, computeHandoffDigestV3, type RethinkHandoffV3 } from "../src/oll/handoff-v3";
import { runNightlyCoordinator } from "../src/oll/nightly-coordinator";
import { DurableTrustedNightlyRuntime, FileDispatchTransport, NightlyDispatchPendingError } from "../src/oll/deployment-runtime";
import { nightlyBatchDirectory } from "../src/oll/nightly-state-store";
import { readCandidateProjectionV1 } from "../src/oll/memory-candidate-store-v2";
import { candidateRuntimePathsV1 } from "../src/oll/memory-candidate-runtime-v2";
import {
  MEMORY_CANDIDATE_POLICY_V2_SCHEMA,
  MEMORY_CANDIDATE_RANKING_POLICY_V1_SCHEMA,
  MEMORY_CANDIDATE_SCOPE_REGISTRY_V1_SCHEMA,
  candidateScopeRegistryDigestV1,
  type CandidateScopeRegistryV1,
} from "../src/oll/memory-candidate-contracts-v2";
import { readNightlyRuleActivations } from "../src/oll/nightly-rule-activations";
import { nightlyRunResult } from "../src/oll/nightly-run-result";
import { acknowledgeRuleActivationNotification, listPendingRuleActivationNotifications } from "../src/oll/adaptation-store";
import { FakeNightlyRuntime } from "./fixtures/oll-nightly/fake-runtime";

const roots: string[] = [];
const NOW = "2026-08-11T00:40:00.000Z";

function write(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n");
}

function createWorkspace(parent: string, id: string, actionable = true): string {
  const root = join(parent, id);
  write(join(root, "engram.json"), {
    schemaVersion: 1,
    workspace: { id },
    oll: {
      scheduleOwner: "nightly",
      nightly: {
        enabled: true, timezone: "UTC", weekStart: "monday",
        coordinatorStateRoot: "${ENGRAM_STATE_ROOT}/oll-nightly", workspaceStateDir: "memory-state/oll",
        leaseTtlSeconds: 600, leaseRenewSeconds: 60, handoffTimeoutSeconds: 1,
        batchTimeoutSeconds: 21600, maxSpawnAttempts: 2, retryBackoffSeconds: [0, 0],
      },
      weeklyMode: { enabled: false, day: "monday" },
      adaptation: {
        enabled: true, mode: "observe-only", autoApplyMaxRisk: "low",
        actorRegistry: "${ENGRAM_STATE_ROOT}/oll/actors.v1.json",
        companyRuleStore: "${ENGRAM_STATE_ROOT}/oll/company-rules",
        maxHandoffBytes: 262144, maxActionsPerHandoff: 50, maxInjectedRuleBytes: 8192,
      },
    },
    models: { heartbeat: { subagents: { "hb-rethink": "deployment/full-reasoning" } } },
  });
  write(join(root, "memory-state", "oll", "state.json"), {
    schema: "oll-nightly-state.v1", schemaVersion: 1, workspaceId: id, scheduleOwner: "nightly", nightlyEnabled: true,
    legacyHeartbeat: { admission: "disabled", application: "disabled", disabledAt: NOW },
    memoryReconciliation: { weeklyWindowStart: null, lastCompletedAt: null },
    capture: { lastObservedAt: null },
    evaluation: { lastCompletedAt: null, lastSnapshotAt: null, signalRevisions: {}, lastScore: null, completedCount: 0 },
    migration: { id: "legacy-heartbeat-v1", sourceDigest: sha256Digest("fixture"), mappingVersion: 1, backupManifest: "fixture", quarantineManifest: "fixture", completedAt: NOW },
  });
  write(join(root, "memory-state", "oll", "rollout.json"), {
    schema: "oll.workspace-rollout-state.v1", workspaceId: id, releaseId: "fixture-release",
    rolloutBatchId: "fixture-batch", targetMode: "observe-only", status: "observe_only_canary",
    schedulerJobId: "fixture-nightly", schedulerPayloadRevision: sha256Digest("fixture-payload"), updatedAt: NOW, revision: 1,
  });
  if (actionable) {
    const signalId = id === "alpha" ? "11111111-1111-4111-8111-111111111111" : "22222222-2222-4222-8222-222222222222";
    write(join(root, "memory-state", "oll", "signals", `${signalId}.json`), {
      schema: "oll.adaptation-signal.v1", id: signalId, workspaceId: id, type: "correction",
      scope: { level: "workspace", subject: id, domain: null },
      statement: "Use the approved report format", expectedBehavior: "Use it in the next report",
      evidence: [], capturedBy: "fixture", authorizationDecision: {
        status: "review_required", resolverVersion: 1, principalId: null, grantId: null,
        registryRevision: 1, registryDigest: sha256Digest(""),
        requestedScope: { level: "workspace", subject: id, domain: null },
        reason: "fixture requires review",
      },
      dedupKey: sha256Digest(id), confidence: 1, status: "review_required", createdAt: "2026-08-11T00:30:00.000Z", reviewedAt: null, revision: 1,
    });
  }
  for (const directory of ["rules", "reviews", "operations", "audit", "handoffs/incoming", "handoffs/applied", "handoffs/rejected", "apply-journal"]) {
    mkdirSync(join(root, "memory-state", "oll", directory), { recursive: true });
  }
  mkdirSync(join(root, "ops", "observations"), { recursive: true });
  mkdirSync(join(root, "ops", "tensions"), { recursive: true });
  return root;
}

class Registry implements WorkspaceRegistryAdapter {
  constructor(readonly entries: RegistrySnapshotV1["entries"]) {}
  async snapshot(): Promise<RegistrySnapshotV1> {
    return { schema: "oll.workspace-registry-snapshot.v1", capturedAt: NOW, entries: this.entries };
  }
}

function registryEntry(id: string, workspacePath: string) {
  return { workspaceId: id, workspacePath, registryRevision: 1, registryDigest: sha256Digest("registry"), configDigest: sha256Digest("ignored") } as const;
}

function configureCandidateCompiler(workspacePath: string, workspaceId: string, mode: "disabled" | "shadow" | "materialize", options: { missingRegistry?: boolean; evidence?: boolean } = {}): void {
  const configPath = join(workspacePath, "engram.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  if (mode === "disabled") {
    config.oll.candidateCompiler = { mode: "disabled" };
    write(configPath, config);
    return;
  }
  config.oll.candidateCompiler = {
    schema: MEMORY_CANDIDATE_POLICY_V2_SCHEMA,
    mode,
    forwardOnlySince: "2026-08-10T00:00:00Z",
    workspaceTimezone: "UTC",
    legacyTimestampParser: { version: "legacy-local-v1", daylightSavingAmbiguity: "reject" },
    daily: [{ session: "main", sections: ["decisions"], scopeCeiling: { level: "workspace", subject: workspaceId } }],
    domains: [],
    kg: [],
    limits: {
      maxCandidatesPerRun: 20,
      maxContextBytes: 65_536,
      maxOccurrencesPerCluster: 8,
      sourceQuotas: {
        "daily-decision": 8, "daily-learning": 0, "retrieval-card": 0,
        "domain-decision": 0, "domain-proposal": 0, "kg-assertion": 0,
      },
    },
    decayPolicy: {
      schema: "oll.memory-candidate-decay-policy.v1", hotDays: 7, warmDays: 30,
      accessCountCap: 10, warmScorePenalty: 12, coldKgContribution: "provenance-only",
      trustedAccessEventSchema: "engram.kg-v3-access-event.v1",
    },
    rankingPolicy: {
      schema: MEMORY_CANDIDATE_RANKING_POLICY_V1_SCHEMA,
      eligibilityThreshold: 55,
      baseScores: { decision: 70, learning: 55, preference: 78, constraint: 74, proposal: 68 },
      recencyBoostMax: 10, recencyBoostPerDay: 2, distinctRootBoostPerRoot: 3, distinctRootBoostMax: 12,
    },
    sensitiveTextPolicyVersion: "privacy-v1",
  };
  if (!options.missingRegistry) {
    const base: Omit<CandidateScopeRegistryV1, "digest"> = {
      schema: MEMORY_CANDIDATE_SCOPE_REGISTRY_V1_SCHEMA,
      workspaceId,
      revision: 1,
      selfToDomain: {},
      domainToWorkspace: {},
      sourceAuthorities: {
        daily: { main: { level: "workspace", subject: workspaceId } },
        domains: {},
        kgScopes: {},
      },
    };
    config.oll.candidateScopeRegistry = { ...base, digest: candidateScopeRegistryDigestV1(base) };
  }
  write(configPath, config);
  if (!options.missingRegistry) {
    write(join(workspacePath, "memory-state", "oll", "candidate-rollout.json"), {
      schema: "oll.memory-candidate-rollout-projection.v1",
      workspaceId,
      releaseId: "11111111-1111-4111-8111-111111111111",
      planId: sha256Digest(`shadow-plan:${workspaceId}`),
      mode,
      status: mode === "shadow" ? "shadow_canary" : "materialize_review_only",
      policyDigest: sha256Digest(canonicalizeJcs(config.oll.candidateCompiler)),
      scopeRegistryDigest: config.oll.candidateScopeRegistry.digest,
      evidenceDigest: sha256Digest("phase4-evidence"),
      approvedBy: "test-operator",
      revision: 2,
      updatedAt: NOW,
    });
  }
  mkdirSync(join(workspacePath, "memory", `agent-${workspaceId}`, "main"), { recursive: true });
  if (options.evidence !== false) {
    write(join(workspacePath, "memory", `agent-${workspaceId}`, "main", "2026-08-11.md"), [
      "# 2026-08-11", "", "## Decisions", "", "### 2026-08-11T00:35:00Z — decision", "", "- Candidate-only shadow statement.", "",
    ].join("\n"));
  }
}

function batchArtifact(stateRoot: string, batchId: string, ...parts: string[]): string {
  return join(nightlyBatchDirectory(join(stateRoot, "oll-nightly"), batchId), ...parts);
}

function validEmptyHandoff(request: NightlySpawnRequestV1) {
  const withoutDigest = {
    schema: "oll.rethink-handoff.v2" as const,
    batchId: request.batchId,
    workspaceId: request.workspaceId,
    evaluationId: request.evaluationId,
    runId: request.runId,
    phase: "hb-rethink" as const,
    attempt: request.attempt,
    policyVersion: 1 as const,
    contextDigest: request.contextDigest,
    createdAt: NOW,
    actions: [],
  };
  return { ...withoutDigest, handoffDigest: computeHandoffDigest(withoutDigest) };
}

function environment(ids: Array<{ id: string; actionable?: boolean }> = [{ id: "alpha" }, { id: "beta" }]) {
  const root = mkdtempSync(join(tmpdir(), "engram-nightly-coordinator-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "engram-nightly-coordinator-state-"));
  roots.push(root, stateRoot);
  write(join(stateRoot, "oll/actors.v1.json"), { schema: "oll.actor-registry.v1", revision: 1, principals: [] });
  const workspaces = Object.fromEntries(ids.map(({ id, actionable = true }) => [id, createWorkspace(root, id, actionable)]));
  const registry = new Registry(Object.entries(workspaces).reverse().map(([id, path]) => registryEntry(id, path)));
  return { root, stateRoot, workspaces, registry };
}

function coordinatorOptions(env: ReturnType<typeof environment>, runtime: FakeNightlyRuntime, faultInjector?: any) {
  return {
    stateRoot: env.stateRoot,
    registryAdapter: env.registry,
    allowedWorkspaceRoots: [env.root],
    runtime,
    scriptsDir: "/canonical/scripts",
    resolveModel: () => "deployment/full-reasoning",
    now: () => NOW,
    sleep: async () => {},
    reconcile: async (workspace: any) => ({ workspace: workspace.workspacePath, status: "ok" as const }),
    faultInjector,
  };
}

function successRuntime(predicate: (request: NightlySpawnRequestV1) => boolean = () => true): FakeNightlyRuntime {
  return new FakeNightlyRuntime((request, runtime) => {
    if (!predicate(request)) return;
    write(request.expectedHandoffPath, validEmptyHandoff(request));
    runtime.queueHandoff(request.expectedHandoffPath);
  });
}

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("PR 5 strict FIFO nightly coordinator", () => {
  test("resumes a pre-spawn refusal, preserves completed neighbors and finishes partially", async () => {
    const env = environment([{ id: "alpha" }, { id: "beta" }, { id: "gamma" }]);
    const transport = new FileDispatchTransport(env.stateRoot, () => NOW);
    const durable = new DurableTrustedNightlyRuntime(transport, () => NOW);
    const runtime = successRuntime();
    const spawnSuccessful = runtime.spawn.bind(runtime);
    runtime.spawn = request => request.workspaceId === "beta" ? durable.spawn(request) : spawnSuccessful(request);
    const markActiveFailed = runtime.markTerminalFailed.bind(runtime);
    runtime.markTerminalFailed = runId => {
      if (runtime.activeRequest) markActiveFailed(runId);
    };
    const options = coordinatorOptions(env, runtime);
    let pending;
    try {
      await runNightlyCoordinator(options);
    } catch (error) {
      if (!(error instanceof NightlyDispatchPendingError)) throw error;
      pending = error.request;
    }
    expect(pending?.workspacePath).toBe(env.workspaces.beta);
    const refusal = {
      runtimeLabel: pending!.runtimeLabel, accepted: false, dispatchRef: "", resolvedModel: "",
      error: "PreToolUse blocked the spawn",
    };
    const receipt = transport.acknowledge(refusal);

    const report = await runNightlyCoordinator(options);
    expect(report).toMatchObject({
      resumed: true, status: "completed", completed: ["alpha", "gamma"], failed: ["beta"],
      failureDetails: [{ workspaceId: "beta", reason: "dispatch_error", attempt: 1 }],
    });
    expect(nightlyRunResult(report)).toMatchObject({ exitCode: 1, result: { status: "incomplete" } });
    expect(runtime.events.filter(event => event.type === "spawn").map(event => event.workspaceId)).toEqual(["alpha", "gamma"]);
    expect(runtime.events.filter(event => event.type === "handoff").map(event => event.workspaceId)).toEqual(["alpha", "gamma"]);
    expect(transport.acknowledge(refusal)).toEqual(receipt);
  });

  test("processes two workspaces through terminal apply in deterministic order with max concurrency one", async () => {
    const env = environment();
    const runtime = successRuntime();
    const report = await runNightlyCoordinator(coordinatorOptions(env, runtime));
    expect(report).toMatchObject({ status: "completed", completed: ["alpha", "beta"], failed: [], processingOrder: ["alpha", "beta"], spawned: 2, maxConcurrentRethinkRuns: 1 });
    expect(runtime.events.map((event) => `${event.type}:${event.workspaceId || ""}`)).toEqual([
      "spawn:alpha", "handoff:alpha", "terminal_apply:alpha",
      "spawn:beta", "handoff:beta", "terminal_apply:beta",
    ]);
  });

  test("empty preflight is durably skipped with zero model calls", async () => {
    const env = environment([{ id: "alpha", actionable: false }]);
    const runtime = successRuntime();
    const report = await runNightlyCoordinator(coordinatorOptions(env, runtime));
    expect(report).toMatchObject({ status: "completed", completed: ["alpha"], skipped: ["alpha"], spawned: 0 });
    expect(runtime.events).toEqual([]);
    expect(readNightlyRuleActivations(env.stateRoot, report.batchId)).toEqual({ status: "confirmed", count: 0 });
  });

  test("runtime-path quarantine stays visible in the report while healthy idle workspaces continue", async () => {
    const env = environment([{ id: "alpha", actionable: false }, { id: "beta", actionable: false }]);
    const configPath = join(env.workspaces.alpha!, "engram.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    config.oll.adaptation.actorRegistry = join(env.workspaces.alpha!, "ops/actors.v1.json");
    write(config.oll.adaptation.actorRegistry, { schema: "oll.actor-registry.v1", revision: 1, principals: [] });
    write(configPath, config);
    const runtime = new FakeNightlyRuntime();
    const report = await runNightlyCoordinator(coordinatorOptions(env, runtime));
    expect(report.completed).toEqual(["beta"]);
    expect(report.quarantined).toEqual([expect.objectContaining({ workspaceId: "alpha", reason: expect.stringContaining("actorRegistry escapes") })]);
    expect(report.spawned).toBe(0);
  });

  test("materialize fails closed on a missing Worker bridge instead of reporting an empty successful preflight", async () => {
    const env = environment([{ id: "alpha", actionable: false }]);
    const workspace = env.workspaces.alpha;
    configureCandidateCompiler(workspace, "alpha", "materialize", { evidence: false });
    write(join(workspace, "memory-state/memory-observation/projection.json"), {
      schema: "engram.memory-observation-rollout.v2", workspaceId: "alpha", enabled: true, mode: "canary",
      bindings: [{ runtimeSessionKey: "agent:alpha:main", scopeClass: "self", scopeId: "workspace:alpha", requireOwner: false, allowedChannels: ["openclaw"] }],
      pluginDigest: sha256Digest("plugin"), inference: { provider: "openai", model: "openai/test", evaluateAfter: "2026-08-10T00:00:00Z" },
      evaluation: { mode: "batch-cron", policyDigest: sha256Digest("evaluation"), batch: { sourcePolicyDigest: sha256Digest("source"), inactivityGapSeconds: 60, maxTurns: 20, maxEvidenceBytes: 32768, maxAgeSeconds: 3600, maxInferenceCallsPerRun: 1, schedulerId: "worker" } },
      limits: { evidenceTtlHours: 72, maxJobs: 1000, maxBytes: 10000, maxQueueAgeHours: 168, maxAttempts: 2, claimTtlSeconds: 300, maxInferenceCalls: 1 },
      consumers: { dailyNote: { mode: "canary", applyAfter: "2026-08-10T00:00:00Z", timezone: "UTC", allowedObservationClasses: ["episodic.event", "episodic.decision"], maxAppliesPerWake: 1 } },
      captureOwnership: { owner: "observer", effectiveAfter: "2026-08-10T00:00:00Z", foregroundDailyNoteCapture: "disabled" }, approvedBy: "operator", approvedAt: "2026-08-10T00:00:00Z",
    });
    const runtime = successRuntime(), report = await runNightlyCoordinator(coordinatorOptions(env, runtime));
    expect(report.failed).toEqual(["alpha"]); expect(report.completed).toEqual([]);
    expect(report.skipped).toEqual([]); expect(report.spawned).toBe(0); expect(runtime.events).toEqual([]);
    const events = readdirSync(join(nightlyBatchDirectory(env.stateRoot + "/oll-nightly", report.batchId), "events"))
      .map(name => JSON.parse(readFileSync(join(nightlyBatchDirectory(env.stateRoot + "/oll-nightly", report.batchId), "events", name), "utf8")));
    expect(events.some(event => event.errorClass === "observer_bridge_invalid")).toBe(true);
  });

  test("missing and explicit disabled candidate config preserve the legacy context and v2 handoff path", async () => {
    const missing = environment([{ id: "alpha" }]);
    let missingRequest: NightlySpawnRequestV1 | null = null;
    const missingRuntime = new FakeNightlyRuntime((request, runtime) => {
      missingRequest = request;
      write(request.expectedHandoffPath, validEmptyHandoff(request));
      runtime.queueHandoff(request.expectedHandoffPath);
    });
    const missingReport = await runNightlyCoordinator(coordinatorOptions(missing, missingRuntime));

    const disabled = environment([{ id: "alpha" }]);
    configureCandidateCompiler(disabled.workspaces.alpha, "alpha", "disabled");
    let disabledRequest: NightlySpawnRequestV1 | null = null;
    const disabledRuntime = new FakeNightlyRuntime((request, runtime) => {
      disabledRequest = request;
      write(request.expectedHandoffPath, validEmptyHandoff(request));
      runtime.queueHandoff(request.expectedHandoffPath);
    });
    const disabledReport = await runNightlyCoordinator(coordinatorOptions(disabled, disabledRuntime));

    const missingContext = readFileSync(batchArtifact(missing.stateRoot, missingReport.batchId, "contexts", "alpha.json"), "utf8");
    const disabledContext = readFileSync(batchArtifact(disabled.stateRoot, disabledReport.batchId, "contexts", "alpha.json"), "utf8");
    expect(disabledContext).toBe(missingContext);
    expect(JSON.parse(missingContext).schema).toBe("oll.nightly-context.v1");
    expect(missingRequest).not.toBeNull();
    expect(disabledRequest).not.toBeNull();
    expect((missingRequest as NightlySpawnRequestV1).prompt).toContain("oll.rethink-handoff.v2");
    expect((disabledRequest as NightlySpawnRequestV1).prompt).toContain("oll.rethink-handoff.v2");
    expect((missingRequest as NightlySpawnRequestV1).prompt).not.toContain("oll.rethink-handoff.v3");
    expect((disabledRequest as NightlySpawnRequestV1).prompt).not.toContain("oll.rethink-handoff.v3");
    expect(missingReport.candidateShadow).toBeUndefined();
    expect(disabledReport.candidateShadow).toBeUndefined();
    expect(existsSync(batchArtifact(missing.stateRoot, missingReport.batchId, "candidate-reports"))).toBe(false);
    expect(existsSync(batchArtifact(disabled.stateRoot, disabledReport.batchId, "candidate-reports"))).toBe(false);
  });

  test("shadow report stays outside model context and does not add a spawn, transition, review, or action", async () => {
    const env = environment([{ id: "alpha" }]);
    configureCandidateCompiler(env.workspaces.alpha, "alpha", "shadow");
    let request: NightlySpawnRequestV1 | null = null;
    const runtime = new FakeNightlyRuntime((spawnRequest, current) => {
      request = spawnRequest;
      write(spawnRequest.expectedHandoffPath, validEmptyHandoff(spawnRequest));
      current.queueHandoff(spawnRequest.expectedHandoffPath);
    });
    const report = await runNightlyCoordinator(coordinatorOptions(env, runtime));
    expect(report).toMatchObject({ status: "completed", spawned: 1, candidateShadow: { attempted: 1, succeeded: 1, failed: 0 } });
    const contextText = readFileSync(batchArtifact(env.stateRoot, report.batchId, "contexts", "alpha.json"), "utf8");
    const context = JSON.parse(contextText);
    expect(context.schema).toBe("oll.nightly-context.v1");
    expect(context).not.toHaveProperty("memoryCandidates");
    expect(context).not.toHaveProperty("candidateRevisions");
    expect(contextText).not.toContain("Candidate-only shadow statement");
    expect((request as unknown as NightlySpawnRequestV1).prompt).not.toContain("Candidate-only shadow statement");
    expect((request as unknown as NightlySpawnRequestV1).prompt).toContain("oll.rethink-handoff.v2");
    const candidateReport = JSON.parse(readFileSync(batchArtifact(env.stateRoot, report.batchId, "candidate-reports", "alpha.json"), "utf8"));
    expect(candidateReport).toMatchObject({ schema: "oll.memory-candidate-report.v2", executionMode: "shadow", selected: 1, projectedModelSpawns: 1, projectedReviews: 1 });
    const candidateRoot = join(env.workspaces.alpha, "memory-state", "oll", "candidates");
    expect(existsSync(candidateRoot)).toBe(false);
    expect(readdirSync(join(env.workspaces.alpha, "memory-state", "oll", "reviews"))).toEqual([]);
    expect(runtime.events.filter((event) => event.type === "spawn")).toHaveLength(1);
  });

  test("shadow candidates alone persist metrics but cannot trigger a model spawn", async () => {
    const env = environment([{ id: "alpha", actionable: false }]);
    configureCandidateCompiler(env.workspaces.alpha, "alpha", "shadow");
    const runtime = successRuntime();
    const report = await runNightlyCoordinator(coordinatorOptions(env, runtime));
    expect(report).toMatchObject({ status: "completed", skipped: ["alpha"], spawned: 0, candidateShadow: { attempted: 1, succeeded: 1, failed: 0 } });
    const candidateReport = JSON.parse(readFileSync(batchArtifact(env.stateRoot, report.batchId, "candidate-reports", "alpha.json"), "utf8"));
    expect(candidateReport.selected).toBe(1);
    expect(runtime.events).toEqual([]);
  });

  test("shadow compiler failure is content-free and cannot block an ordinary behavioral rethink", async () => {
    const env = environment([{ id: "alpha" }]);
    configureCandidateCompiler(env.workspaces.alpha, "alpha", "shadow", { missingRegistry: true });
    let request: NightlySpawnRequestV1 | null = null;
    const runtime = new FakeNightlyRuntime((spawnRequest, current) => {
      request = spawnRequest;
      write(spawnRequest.expectedHandoffPath, validEmptyHandoff(spawnRequest));
      current.queueHandoff(spawnRequest.expectedHandoffPath);
    });
    const report = await runNightlyCoordinator(coordinatorOptions(env, runtime));
    expect(report).toMatchObject({ status: "completed", completed: ["alpha"], failed: [], spawned: 1, candidateShadow: { attempted: 1, succeeded: 0, failed: 1 } });
    expect((request as unknown as NightlySpawnRequestV1).prompt).toContain("oll.rethink-handoff.v2");
    const terminalText = readFileSync(batchArtifact(env.stateRoot, report.batchId, "candidate-compilation-attempts", "alpha.terminal.json"), "utf8");
    expect(JSON.parse(terminalText)).toMatchObject({ status: "failed", errorClass: "scope_registry_invalid" });
    expect(terminalText).not.toContain(env.workspaces.alpha);
    expect(terminalText).not.toContain("Candidate-only shadow statement");
  });

  test("shadow report publication conflict is isolated from the legacy model path", async () => {
    const env = environment([{ id: "alpha" }]);
    configureCandidateCompiler(env.workspaces.alpha, "alpha", "shadow");
    const batchId = `nightly-${NOW}`;
    write(batchArtifact(env.stateRoot, batchId, "candidate-reports", "alpha.json"), { conflict: true });
    let request: NightlySpawnRequestV1 | null = null;
    const runtime = new FakeNightlyRuntime((spawnRequest, current) => {
      request = spawnRequest;
      write(spawnRequest.expectedHandoffPath, validEmptyHandoff(spawnRequest));
      current.queueHandoff(spawnRequest.expectedHandoffPath);
    });
    const report = await runNightlyCoordinator(coordinatorOptions(env, runtime));
    expect(report).toMatchObject({ status: "completed", spawned: 1, candidateShadow: { attempted: 1, succeeded: 0, failed: 1 } });
    expect((request as unknown as NightlySpawnRequestV1).prompt).toContain("oll.rethink-handoff.v2");
    const terminal = JSON.parse(readFileSync(batchArtifact(env.stateRoot, batchId, "candidate-compilation-attempts", "alpha.terminal.json"), "utf8"));
    expect(terminal).toMatchObject({ status: "failed", errorClass: "artifact_failed" });
  });

  test("materialize builds v2 context, dispatches v3, and records candidate disposition without auto-activation", async () => {
    const env = environment([{ id: "alpha", actionable: false }]);
    configureCandidateCompiler(env.workspaces.alpha, "alpha", "materialize");
    let request: NightlySpawnRequestV1 | null = null;
    const runtime = new FakeNightlyRuntime((spawnRequest, current) => {
      request = spawnRequest;
      const context = JSON.parse(readFileSync(spawnRequest.contextSnapshotPath, "utf8"));
      const withoutDigest: Omit<RethinkHandoffV3, "handoffDigest"> = {
        schema: "oll.rethink-handoff.v3",
        batchId: spawnRequest.batchId,
        workspaceId: spawnRequest.workspaceId,
        evaluationId: spawnRequest.evaluationId,
        runId: spawnRequest.runId,
        phase: "hb-rethink",
        attempt: spawnRequest.attempt,
        policyVersion: 1,
        contextDigest: spawnRequest.contextDigest,
        createdAt: NOW,
        actions: [],
        candidateDispositions: Object.entries(context.candidateRevisions).map(([candidateId, revision]) => ({
          candidateId: candidateId as `sha256:${string}`,
          expectedRevision: Number(revision),
          disposition: "deferred" as const,
          rationale: "needs more evidence",
        })),
      };
      write(spawnRequest.expectedHandoffPath, { ...withoutDigest, handoffDigest: computeHandoffDigestV3(withoutDigest) });
      current.queueHandoff(spawnRequest.expectedHandoffPath);
    });

    const report = await runNightlyCoordinator(coordinatorOptions(env, runtime));

    expect(report).toMatchObject({ status: "completed", completed: ["alpha"], failed: [], spawned: 1 });
    expect((request as unknown as NightlySpawnRequestV1).prompt).toContain("oll.rethink-handoff.v3");
    const context = JSON.parse(readFileSync(batchArtifact(env.stateRoot, report.batchId, "contexts", "alpha.json"), "utf8"));
    expect(context).toMatchObject({ schema: "oll.nightly-context.v2", candidateCompiler: { mode: "materialize" } });
    expect(context.memoryCandidates).toHaveLength(1);
    const candidateId = context.memoryCandidates[0].candidateId;
    expect(readCandidateProjectionV1({ workspace: env.workspaces.alpha, workspaceId: "alpha", candidateId })?.cluster.lifecycle.status).toBe("deferred");
    expect(readdirSync(join(candidateRuntimePathsV1(env.workspaces.alpha).root, "rule-proposals"))).toEqual([]);
  });

  test.each([false, true])("topic-local rules survive a partial night (neighbor timeout: %s)", async (partial) => {
    const env = environment([{ id: "alpha", actionable: false }, ...(partial ? [{ id: "beta" }] : [])]);
    const workspace = env.workspaces.alpha;
    const oll = join(workspace, "memory-state", "oll");
    const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
    configureCandidateCompiler(workspace, "alpha", "materialize", { evidence: false });
    const configPath = join(workspace, "engram.json");
    const config = read(configPath);
    const registry = config.oll.candidateScopeRegistry;
    const policy = config.oll.candidateCompiler;
    const topics = [
      { subject: "general", session: "telegram-group--100123-topic-1", statements: partial ? ["Record meeting decisions."] : ["Record meeting decisions.", "Publish the weekly schedule."] },
      { subject: "design", session: "telegram-group--100123-topic-7", statements: ["Record meeting decisions."] },
    ];
    policy.daily = [];
    registry.sourceAuthorities.daily = {};
    for (const { subject, session, statements } of topics) {
      const scope = { level: "domain", subject };
      mkdirSync(join(workspace, "memory", "domains", subject), { recursive: true });
      registry.domainToWorkspace[subject] = "alpha";
      registry.sourceAuthorities.daily[session] = scope;
      policy.daily.push({ session, sections: ["decisions"], scopeCeiling: scope });
      const entries = statements.map((text, i) => `### 2026-08-11T00:3${i}:00Z — decision\n\n- ${text}\n`);
      write(join(workspace, "memory", "agent-alpha", session, "2026-08-11.md"), ["# Daily", "## Decisions", ...entries].join("\n\n"));
    }
    registry.digest = candidateScopeRegistryDigestV1(registry);
    config.oll.adaptation.mode = "active";
    write(configPath, config);
    const rolloutPath = join(oll, "rollout.json");
    write(rolloutPath, { ...read(rolloutPath), targetMode: "active", status: "active" });
    const compilerPath = join(oll, "candidate-rollout.json");
    write(compilerPath, { ...read(compilerPath), scopeRegistryDigest: registry.digest, policyDigest: sha256Digest(canonicalizeJcs(policy)) });

    const existingId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const existing = { schema: "oll.adaptation-rule.v1", workspaceId: "alpha", id: existingId, rule: topics[0].statements[0],
      scope: { level: "domain", subject: "general" }, status: "active", risk: "low", revision: 1, activatedAt: NOW, expiresAt: null,
      supersededBy: null, contentDigest: sha256Digest("original") };
    write(join(oll, "rules", existingId + ".json"), existing);
    const runtime = new FakeNightlyRuntime((request, current) => {
      if (request.workspaceId === "beta") return; // Accepted, but no handoff in either attempt.
      const context = read(request.contextSnapshotPath);
      const actions: RethinkHandoffV3["actions"] = [];
      const dispositions: RethinkHandoffV3["candidateDispositions"] = [];
      expect(context.memoryCandidates).toHaveLength(partial ? 2 : 3);
      for (const candidate of context.memoryCandidates) {
        const base = { candidateId: candidate.candidateId, expectedRevision: candidate.revision };
        if (candidate.effectiveScope.subject === existing.scope.subject && candidate.canonicalStatement === existing.rule) {
          expect(candidate.topicRuleIds).toContain(existingId);
          dispositions.push({ ...base, disposition: "ignored", ignoreReason: "duplicate", duplicateRuleId: existingId, rationale: "Already active in General" });
          continue;
        }
        const action = { type: "propose_rule" as const, payload: {
          ruleId: null, rule: candidate.canonicalStatement, sourceSignals: [], sourceCandidates: [candidate.candidateId],
          scope: candidate.effectiveScope, risk: "low" as const, rationale: "Explicit topic decision",
          expectedImprovement: "Consistent delivery", costOfInaction: "Repeated omissions", rollbackRef: "suspend:generated",
          expectedRuleRevision: null, policyVersion: 1 as const, reviewDisposition: "review_required" as const,
          authorizationResult: { status: "review_required" as const, principalId: null, grantId: null, registryRevision: 1,
            registryDigest: sha256Digest("fixture"), reason: "Candidate evidence only" },
        } };
        actions.push({ ...action, actionId: computeActionIdV3(request.evaluationId, actions.length, action) });
        dispositions.push({ ...base, disposition: "consumed", rationale: "Proposed in its source topic" });
      }
      const handoff = { ...validEmptyHandoff(request), schema: "oll.rethink-handoff.v3" as const, actions, candidateDispositions: dispositions };
      write(request.expectedHandoffPath, { ...handoff, handoffDigest: computeHandoffDigestV3(handoff) });
      current.queueHandoff(request.expectedHandoffPath);
    });
    const result = await runNightlyCoordinator(coordinatorOptions(env, runtime));
    expect(result).toMatchObject({ completed: ["alpha"], failed: partial ? ["beta"] : [], spawned: partial ? 3 : 1 });
    const rules = readdirSync(join(oll, "rules")).map(name => read(join(oll, "rules", name)));
    expect(rules).toHaveLength(partial ? 2 : 3);
    expect(read(join(oll, "rules", existingId + ".json"))).toEqual(existing);
    const outbox = join(oll, "notifications", "outbox");
    const notifications = readdirSync(outbox).map(name => read(join(outbox, name)));
    if (partial) {
      expect(nightlyRunResult(result).exitCode).toBe(1);
      expect(readNightlyRuleActivations(env.stateRoot, result.batchId)).toMatchObject({ status: "unconfirmed", count: null });
      expect(result.failureDetails).toEqual([{ workspaceId: "beta", reason: "handoff_timeout", attempt: 2, runId: expect.any(String) }]);
      expect(notifications).toHaveLength(1);
      expect(notifications[0].targetSession).toBe(topics[1].session);
      acknowledgeRuleActivationNotification({ workspace, notificationId: notifications[0].notificationId, messageId: "fixture-123" });
      expect(listPendingRuleActivationNotifications({ workspace })).toHaveLength(0);
      return;
    }
    expect(notifications).toHaveLength(2);
    expect(readNightlyRuleActivations(env.stateRoot, result.batchId)).toEqual({ status: "confirmed", count: 2 });
    const auditDir = join(oll, "audit");
    const activationReceipt = readdirSync(auditDir).find(name => read(join(auditDir, name)).type === "rule_optimistic_activated")!;
    rmSync(join(auditDir, activationReceipt));
    expect(readNightlyRuleActivations(env.stateRoot, result.batchId)).toMatchObject({ status: "unconfirmed", count: null });
    for (const topic of topics) {
      const rule = rules.find(rule => rule.scope.subject === topic.subject && rule.rule === topic.statements.at(-1));
      expect(rule).toMatchObject({ status: "active", scope: { level: "domain", subject: topic.subject } });
      expect(notifications.find(n => n.targetSession === topic.session)?.items.map((item: {ruleId: string}) => item.ruleId)).toEqual([rule.id]);
    }
  });

  test("materialize routes a signal-only v3 action through the adaptation applicator after candidate dispositions", async () => {
    const env = environment([{ id: "alpha" }]);
    configureCandidateCompiler(env.workspaces.alpha, "alpha", "materialize");
    const runtime = new FakeNightlyRuntime((spawnRequest, current) => {
      const context = JSON.parse(readFileSync(spawnRequest.contextSnapshotPath, "utf8"));
      const signal = context.signals[0];
      const actionWithoutId = {
        type: "propose_rule" as const,
        payload: {
          ruleId: null,
          rule: "Use the approved report format",
          sourceSignals: [signal.id],
          sourceCandidates: [],
          scope: { level: "workspace" as const, subject: "alpha" },
          risk: "medium" as const,
          rationale: "Preserve the approved report workflow",
          expectedImprovement: "Consistent report structure",
          costOfInaction: "Repeated formatting drift",
          rollbackRef: "suspend:generated",
          expectedRuleRevision: null,
          authorizationResult: {
            status: signal.authorizationDecision.status,
            principalId: signal.authorizationDecision.principalId,
            grantId: signal.authorizationDecision.grantId,
            registryRevision: signal.authorizationDecision.registryRevision,
            registryDigest: signal.authorizationDecision.registryDigest,
            reason: signal.authorizationDecision.reason,
          },
          policyVersion: 1 as const,
          reviewDisposition: "review_required" as const,
        },
      };
      const action = { ...actionWithoutId, actionId: computeActionIdV3(spawnRequest.evaluationId, 0, actionWithoutId) };
      const withoutDigest: Omit<RethinkHandoffV3, "handoffDigest"> = {
        schema: "oll.rethink-handoff.v3",
        batchId: spawnRequest.batchId,
        workspaceId: spawnRequest.workspaceId,
        evaluationId: spawnRequest.evaluationId,
        runId: spawnRequest.runId,
        phase: "hb-rethink",
        attempt: spawnRequest.attempt,
        policyVersion: 1,
        contextDigest: spawnRequest.contextDigest,
        createdAt: NOW,
        actions: [action],
        candidateDispositions: Object.entries(context.candidateRevisions).map(([candidateId, revision]) => ({
          candidateId: candidateId as `sha256:${string}`,
          expectedRevision: Number(revision),
          disposition: "deferred" as const,
          rationale: "needs more evidence",
        })),
      };
      write(spawnRequest.expectedHandoffPath, { ...withoutDigest, handoffDigest: computeHandoffDigestV3(withoutDigest) });
      current.queueHandoff(spawnRequest.expectedHandoffPath);
    });

    const report = await runNightlyCoordinator(coordinatorOptions(env, runtime));

    expect(report).toMatchObject({ status: "completed", completed: ["alpha"], failed: [], spawned: 1 });
    const rulesDir = join(env.workspaces.alpha, "memory-state", "oll", "rules");
    expect(readdirSync(rulesDir)).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(rulesDir, readdirSync(rulesDir)[0]), "utf8"))).toMatchObject({ status: "proposed" });
    expect(readdirSync(join(env.workspaces.alpha, "memory-state", "oll", "reviews"))).toHaveLength(1);
    expect(readNightlyRuleActivations(env.stateRoot, report.batchId)).toEqual({ status: "confirmed", count: 0 });
  });

  test("accepts fleet reconciliation evidence from the deployment wrapper without reconciling the canary twice", async () => {
    const env = environment([{ id: "alpha", actionable: false }]);
    const runtime = successRuntime();
    let reconciled = 0;
    const report = await runNightlyCoordinator({
      ...coordinatorOptions(env, runtime),
      reconcile: async (workspace: any) => { reconciled += 1; return { workspace: workspace.workspacePath, status: "ok" as const }; },
      reconciliationCompletedExternally: true,
    });
    expect(report).toMatchObject({ status: "completed", completed: ["alpha"], skipped: ["alpha"] });
    expect(reconciled).toBe(0);
  });

  test("exhausts bounded timeout retries for one workspace and then continues FIFO", async () => {
    const env = environment();
    const runtime = successRuntime((request) => request.workspaceId === "beta");
    const report = await runNightlyCoordinator(coordinatorOptions(env, runtime));
    expect(report).toMatchObject({ status: "completed", completed: ["beta"], failed: ["alpha"], spawned: 3, maxConcurrentRethinkRuns: 1 });
    expect(runtime.events.filter((event) => event.type === "spawn").map((event) => event.workspaceId)).toEqual(["alpha", "alpha", "beta"]);
  });

  test("invalid correlated handoff fails one workspace without blocking the next", async () => {
    const env = environment();
    const runtime = new FakeNightlyRuntime((request, current) => {
      const handoff: any = validEmptyHandoff(request);
      if (request.workspaceId === "alpha") {
        handoff.contextDigest = sha256Digest("wrong");
        handoff.handoffDigest = computeHandoffDigest(handoff);
      }
      write(request.expectedHandoffPath, handoff);
      current.queueHandoff(request.expectedHandoffPath);
    });
    const report = await runNightlyCoordinator(coordinatorOptions(env, runtime));
    expect(report).toMatchObject({ status: "completed", completed: ["beta"], failed: ["alpha"] });
    expect(runtime.events.filter((event) => event.type === "spawn").map((event) => event.workspaceId)).toEqual(["alpha", "beta"]);
  });

  test("cancels an interrupted batch after the frozen six-hour timeout without spawning", async () => {
    const env = environment([{ id: "alpha" }]);
    const runtime = successRuntime();
    let injected = false;
    await expect(runNightlyCoordinator(coordinatorOptions(env, runtime, (observed: string) => {
      if (!injected && observed === "reconciling") {
        injected = true;
        throw new Error("crash-before-timeout");
      }
    }))).rejects.toThrow("crash-before-timeout");
    const later = "2026-08-11T07:40:00.000Z";
    const report = await runNightlyCoordinator({ ...coordinatorOptions(env, runtime), now: () => later });
    expect(report).toMatchObject({ resumed: true, status: "cancelled", spawned: 0, completed: [], failed: [] });
    expect(runtime.events.filter((event) => event.type === "spawn")).toEqual([]);
  });

  for (const transition of [
    "reconciling", "compiling", "preflight", "dispatching", "spawn_acknowledged", "awaiting_handoff",
    "handoff_received", "validating", "applying", "completed",
  ] as const) {
    test(`resumes the same batch after interruption at ${transition} without overlap`, async () => {
      const env = environment();
      const runtime = successRuntime();
      let injected = false;
      await expect(runNightlyCoordinator(coordinatorOptions(env, runtime, (observed: string) => {
        if (!injected && observed === transition) {
          injected = true;
          throw new Error(`crash-after-${transition}`);
        }
      }))).rejects.toThrow(`crash-after-${transition}`);
      const report = await runNightlyCoordinator(coordinatorOptions(env, runtime));
      expect(report).toMatchObject({ resumed: true, status: "completed", completed: ["alpha", "beta"], maxConcurrentRethinkRuns: 1 });
      expect(runtime.events.filter((event) => event.type === "spawn").map((event) => event.workspaceId)).toEqual(["alpha", "beta"]);
    });
  }
});
