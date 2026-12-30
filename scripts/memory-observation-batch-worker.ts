#!/usr/bin/env bun
import { isMainPeer, assertPeerHostRoutes, PEER_PROJECTION_SCHEMA } from "../src/memory-observation/peer-bindings.ts";
import {readQualityRollout,qualityScopeEnabled,qualityProducerForScope,contextualEvaluationDigest,readableContextualDigests,contextualPromptForScope,contextualThinkingForScope,qualityTransitionInventory} from "../src/memory-observation/quality-rollout.ts";
import { RUNTIME_POLICY } from "../src/memory-observation/runtime-authority.ts";
import { evaluationQuality, evaluationProjectionForScope, readableEvaluationPolicies } from "../src/memory-observation/model-transition.ts";
import { modelTransitionBlockReason } from "../src/memory-observation/model-transition-retirement.ts";
import { readExecutionProfiles, defaultProfilePolicy, jobProfilePolicy, authorizeProfileOperation, configuredProviderBoundary, legacyPolicy, batchJobHasSavedResult } from "../src/memory-observation/execution-profiles.ts";
import { isGroupProjectionSchema, assertGroupHostRoutes } from "../src/memory-observation/group-bindings.ts";
import { assertSourceDebtPurgeSafe, scanSourceDebt } from "../src/memory-observation/source-debt.ts";
import { checkPendingSteering } from "../src/memory-observation/steering-admission.ts";
import { memoryWorkerHealth } from "../src/memory-observation/worker-health.ts";
import { memoryWorkerRunResult } from "../src/memory-observation/worker-run-result.ts";
import { resolveCanaryQmdRuntimeBinding } from "../src/memory-observation/qmd-binding-preflight.ts";
import { resolveQmdContext } from "../src/qmd/context.ts";
import { tmpdir } from "node:os";
import { familyQmdBlocked } from "../src/memory-observation/family-qmd-block.ts";
import { memoryBatchIsIdle } from "../src/memory-observation/idle-preflight.ts";
import { acquireProcessLease } from "../src/memory-observation/process-lease.ts";
import { observationBundle } from "./upgrade-bundle.ts";
import { workerHostRoutes } from "./worker-host-routes.ts";
import { consumeTopicDomainReceipts } from "../src/memory-observation/domain-consumer.ts";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { BatchLiveWorker, type BatchLivePolicyV1 } from "../src/memory-observation/batch-live-worker.ts";
import { openClawRawModelRunProvider } from "../src/memory-observation/batch-shadow-openclaw-provider.ts";
import {
  buildDailyNoteCanaryPolicy,
  DailyNoteCanaryApplicator,
  type DailyNoteApplicatorResult,
} from "../src/memory-observation/daily-note-applicator.ts";
import { MemoryObservationLedger, purgeMemoryObservationLifecycle, sha256, type Digest, type JsonValue, type ObservationScope } from "../src/memory-observation/ledger.ts";
import {
  assertProjectWorkspace, PROJECT_SESSIONS_SCHEMA, storedProjection,
  MEMORY_OBSERVATION_PROJECTION_SCHEMA_V2,
  MEMORY_OBSERVATION_PROJECTION_SCHEMA_V3,
  MEMORY_OBSERVATION_PROJECTION_SCHEMA_V4,
  memoryObservationBinding,
  memoryObservationDailyNoteCanary,
  memoryObservationEvaluationMode,
  resolveMemoryObservationProjection,
} from "../src/memory-observation/projection.ts";

function argument(name: string): string {
  const index = process.argv.indexOf(name);
  if (index < 0 || !process.argv[index + 1]) throw new Error(`${name} is required`);
  return process.argv[index + 1]!;
}

function readJson(path: string): any {
  return JSON.parse(readFileSync(path, "utf8"));
}

async function sourcePluginDigest(repository: string): Promise<`sha256:${string}`> {
  const previous = process.cwd();
  try {
    process.chdir(repository);
    return `sha256:${createHash("sha256").update(await observationBundle()).digest("hex")}`;
  } catch (cause) {
    throw new Error("memory observation plugin build failed", {cause});
  } finally { process.chdir(previous); }
}

const compactSummary = process.argv.length === 5 && process.argv[4] === "--summary";
function emitRun(report:any) {
  const profiles=readExecutionProfiles(workspace,readJson(projectionPath));
  if(profiles){
    const base=profiles.revisions.find(r=>r.profile.profileId===profiles.defaults.base)!.profile;
    const contextual=profiles.revisions.find(r=>r.profile.profileId===profiles.defaults.contextual)?.profile;
    report.executionProfile={registryDigest:profiles.digest,defaultModel:base.template.runner.requestedModel,
      requestedThinking:base.template.runner.thinking,contextualDefaultModel:contextual?.template.runner.requestedModel??null,
      contextualRequestedThinking:contextual?.template.contextualThinking??null,
      thinkingReadback:"requested-only",tokenBudgetEnforcement:"unavailable"};
  }
  if(compactSummary){
    const c=report.health?.completeness;
    if(c)report.health={...report.health,completeness:{observed:c.observed,open:c.openIds.length,closed:c.closedIds.length,writtenOff:c.writtenOffIds?.length??0,automaticallyStopped:c.automaticallyStoppedIds?.length??0,corrupt:c.corrupt,errors:c.errors,verifiedAt:c.verifiedAt}};
    // Status/counts plus diagnostic pointers remain complete; large assertion
    // and receipt bodies stay in their canonical stores, not scheduler stdout.
    const summarize=(r:any)=>Object.fromEntries(Object.entries(r).filter(([k])=>['status','jobId','sourceCount','reason','attempt','maxAttempts','diagnostic','diagnosticRef','operationId','indexedPending'].includes(k)));
    for(const key of ['evaluation','apply'])if(report[key])report[key]=summarize(report[key]);
    if(report.evaluations)report.evaluations=report.evaluations.map((x:any)=>({...x,result:summarize(x.result)}));
    if(report.applications){
      report.applicationStatusCounts=report.applications.reduce((counts:any,x:any)=>{counts[x.result.status]=(counts[x.result.status]??0)+1;return counts;},{});
      delete report.applications;
    }
    if(report.domains)report.domains={status:report.domains.status,applied:report.domains.applied,indexedPending:report.domains.indexedPending};
  }
  process.stdout.write(JSON.stringify(report)+'\n');
}
if ((!compactSummary && process.argv.length !== 4) || process.argv[2] !== "--workspace") {
  throw new Error("usage: memory-observation-batch-worker.ts --workspace <absolute-workspace>");
}
const workspaceArgument = argument("--workspace");
if (!isAbsolute(workspaceArgument)) throw new Error("--workspace must be absolute");
const workspace = resolve(workspaceArgument);
const workspaceId = readJson(join(workspace, "engram.json"))?.workspace?.id;
if (typeof workspaceId !== "string" || !workspaceId) throw new Error("workspace id is unavailable");
assertSourceDebtPurgeSafe(workspace);
purgeMemoryObservationLifecycle(workspace);
const projectionPath = join(workspace, "memory-state", "memory-observation", "projection.json");
if (!existsSync(projectionPath) || readJson(projectionPath)?.enabled !== true) {
  process.stdout.write(`${JSON.stringify({ status: "disabled", reason: "projection_inactive", workspaceId })}\n`);
  process.exit(0);
}
const repository = resolve(import.meta.dir, "..");
const expectedPluginDigest = await sourcePluginDigest(repository);
const projection = resolveMemoryObservationProjection({ workspace, workspaceId, expectedPluginDigest });
// Cheap version/anchor checks are retained even when no sources are pending.
readExecutionProfiles(workspace, projection);
if (![PROJECT_SESSIONS_SCHEMA, MEMORY_OBSERVATION_PROJECTION_SCHEMA_V2, MEMORY_OBSERVATION_PROJECTION_SCHEMA_V3, MEMORY_OBSERVATION_PROJECTION_SCHEMA_V4, "engram.memory-observation-rollout.v5", "engram.memory-observation-rollout.v6", PEER_PROJECTION_SCHEMA].includes(projection.schema as any)
  || projection.mode !== "canary"
  || memoryObservationEvaluationMode(projection) !== "batch-cron"
  || projection.limits.maxInferenceCalls !== 1
  || !projection.evaluation?.batch) {
  process.stdout.write(`${JSON.stringify({ status: "disabled", reason: "batch_canary_inactive", workspaceId })}\n`);
  process.exit(0);
}
const batch = projection.evaluation.batch;
const dailyNote = memoryObservationDailyNoteCanary(projection);
if (!dailyNote || projection.captureOwnership?.owner !== "observer") {
  throw new Error("batch canary binding, daily-note consumer, or observer ownership is unavailable");
}
const topicWorkspace = isGroupProjectionSchema(projection.schema);
let steeringBlocked = false;
let routesChecked=false;
function verifyHostRoutes(){
 if(routesChecked)return;
if (topicWorkspace || projection.schema === PEER_PROJECTION_SCHEMA || projection.schema === PROJECT_SESSIONS_SCHEMA) {
  const host = workerHostRoutes(topicWorkspace ? "group" : projection.schema === PROJECT_SESSIONS_SCHEMA ? "project" : "peer");
  if (topicWorkspace) {
    assertGroupHostRoutes(host,
      workspace, workspaceId, projection.bindings.filter(b => b.topicDomain || b.groupDomain));
    const peers = projection.bindings.filter(isMainPeer);
    if (peers.length) assertPeerHostRoutes(host, workspace, workspaceId, peers);
  } else if (projection.schema === PROJECT_SESSIONS_SCHEMA) assertProjectWorkspace(host.agents.entries, workspace, workspaceId);
  else assertPeerHostRoutes(host, workspace, workspaceId, projection.bindings);
}
 routesChecked=true;
}
{
  try { checkPendingSteering(workspace,verifyHostRoutes); }
  catch { steeringBlocked = true; }
}
function workerReadback() {
  const report = memoryWorkerHealth(workspace);
  if (steeringBlocked) {
    report.status = "degraded";
    report.reasons.push("steering_evidence_unavailable");
  }
  return report;
}
function reportBlockedFamily(health: ReturnType<typeof workerReadback>, execution: ReturnType<typeof memoryWorkerRunResult>) {
  health.status = "degraded";
  health.reasons.push("FAMILY_GROUP_QMD_COLLECTION_MISSING");
  execution.warnings = [...new Set([...(execution.warnings ?? []), "daily_note:FAMILY_GROUP_QMD_COLLECTION_MISSING"])];
}
const parkedKeys = new Set<string>();
function parkedForWake(observation: Record<string,any>): boolean {
  const scope = admittedScope(observation);
  const resolver = dailyNote?.qmdBinding;
  if (!scope || scope.scopeClass !== "self" || !resolver || !("resolver" in resolver)) return false;
  const key = scope.runtimeSessionKey;
  if (!parkedKeys.has(key) && familyQmdBlocked(workspaceId,key,projection.bindings,
    () => resolveCanaryQmdRuntimeBinding({workspace,runtimeSessionKey:key,timezone:dailyNote!.timezone,
      destinationAt:observation.completedAt,resolver,context:resolveQmdContext({value:workspace,source:"explicit"})}))) {
    parkedKeys.add(key);
  }
  return parkedKeys.has(key);
}
if (memoryBatchIsIdle(workspace, topicWorkspace, projection, parkedForWake)) {
  const idle = { status: "idle" };
  // Indexing completes outside this Worker. An empty evaluator queue must not
  // prevent later proof/certificate reconciliation of already-written sources.
  scanSourceDebt(workspace, new Date(), { stopExpiredRecovery: true });
  const health = workerReadback();
  const execution = memoryWorkerRunResult();
  if (parkedKeys.size) reportBlockedFamily(health, execution);
  emitRun({
    blockedFamilyGroupCount: parkedKeys.size,
    schema: "engram.memory-batch-live-run.v1", workspaceId, schedulerId: batch.schedulerId,
    execution, health, fastPath: "no_pending_work", evaluation: idle, evaluationScope: null,
    apply: idle, applyScope: null,
    domains: topicWorkspace ? { status: "idle", applied: 0, indexedPending: 0 } : null,
    ...(topicWorkspace ? { applications: [{ result: idle, scope: null }] } : {}),
  });
  process.exit(execution.exitCode);
}
verifyHostRoutes();
const contracts = join(repository, "contracts", "memory-observation", "v1");
const producerRegistry = readJson(join(contracts, "producer-registry.json"));
const authorityPolicy = readJson(join(contracts, "authority-policy.json"));
const storeRoot = join(workspace, "memory-state", "memory-observation", "batch-live-store");

type ScopeCandidate = { scope: ObservationScope; firstAt: string };

function sameScope(left: ObservationScope, right: ObservationScope): boolean {
  return left.workspaceId === right.workspaceId
    && left.runtimeSessionKey === right.runtimeSessionKey
    && left.scopeClass === right.scopeClass
    && left.scopeId === right.scopeId;
}

function admittedScope(value: any): ObservationScope | null {
  const scope = value?.scope as ObservationScope | undefined;
  if (!scope || scope.workspaceId !== workspaceId || typeof scope.runtimeSessionKey !== "string") return null;
  const binding = memoryObservationBinding(projection, scope.runtimeSessionKey);
  if (!binding || binding.scopeClass !== scope.scopeClass || binding.scopeId !== scope.scopeId) return null;
  return scope;
}

function currentlyBoundScope(value: any): ObservationScope | null {
  const runtimeSessionKey = value?.scope?.runtimeSessionKey;
  if (typeof runtimeSessionKey !== "string") return null;
  const binding = memoryObservationBinding(projection, runtimeSessionKey);
  if (!binding) return null;
  return {
    workspaceId,
    runtimeSessionKey,
    scopeClass: binding.scopeClass,
    scopeId: binding.scopeId,
  };
}

function collectScopes(): ScopeCandidate[] {
  const candidates = new Map<string, ScopeCandidate>();
  const add = (scope: ObservationScope | null, firstAt: unknown) => {
    if (!scope || typeof firstAt !== "string" || !Number.isFinite(Date.parse(firstAt))) return;
    const key = JSON.stringify(scope);
    const current = candidates.get(key);
    if (!current || firstAt < current.firstAt) candidates.set(key, { scope, firstAt });
  };
  const evaluatorQueue = join(workspace, "memory-state/memory-observation/v1/queues/evaluator");
  const pendingTraces = new Map(existsSync(evaluatorQueue) ? readdirSync(evaluatorQueue).filter(name => name.endsWith(".json"))
    .map(name => readJson(join(evaluatorQueue, name))).filter(value => value.status !== "terminal")
    .map(value => [value.traceId, value]) : []);
  const envelopeDirectory = join(workspace, "memory-state", "memory-observation", "v1", "envelopes");
  if (existsSync(envelopeDirectory)) {
    for (const name of readdirSync(envelopeDirectory).filter((entry) => entry.endsWith(".json"))) {
      const value = readJson(join(envelopeDirectory, name));
      if ((pendingTraces.has(value?.traceId) || !existsSync(join(evaluatorQueue, name))) && value?.policyDigest === batch.sourcePolicyDigest
        && Date.parse(value?.admittedAt) >= Date.parse(projection.inference.evaluateAfter)) {
        add(admittedScope(value), pendingTraces.get(value.traceId)?.nextAttemptAt ?? value.sourceCompletedAt);
      }
    }
  }
  const dailyQueueDirectory = join(workspace, "memory-state", "memory-observation", "v1", "consumers", "daily-note", "queue");
  const pendingDailyObservationIds = new Set(existsSync(dailyQueueDirectory)
    ? readdirSync(dailyQueueDirectory).filter((entry) => entry.endsWith(".json"))
      .map((name) => readJson(join(dailyQueueDirectory, name)))
      .filter((value) => value?.status !== "terminal" && typeof value?.observationId === "string")
      .map((value) => value.observationId)
    : []);
  const observationDirectory = join(workspace, "memory-state", "memory-observation", "v1", "observations", "batch");
  if (existsSync(observationDirectory)) {
    for (const name of readdirSync(observationDirectory).filter((entry) => entry.endsWith(".json"))) {
      const value = readJson(join(observationDirectory, name));
      if ((!existsSync(join(dailyQueueDirectory, name)) || pendingDailyObservationIds.has(value?.observationId)) && (admittedScope(value) && readableBatchPolicy(value?.evaluationPolicyDigest,admittedScope(value)!))
        && Date.parse(value?.completedAt) >= Date.parse(dailyNote.applyAfter)) {
        add(admittedScope(value), value.completedAt);
      } else if (pendingDailyObservationIds.has(value?.observationId)) {
        add(currentlyBoundScope(value), value.completedAt);
      }
    }
  }
  const typedObservationDirectory = join(workspace, "memory-state", "memory-observation", "v1", "observations", "typed");
  if (existsSync(typedObservationDirectory) && pendingDailyObservationIds.size > 0) {
    for (const name of readdirSync(typedObservationDirectory).filter((entry) => entry.endsWith(".json"))) {
      const value = readJson(join(typedObservationDirectory, name));
      if (pendingDailyObservationIds.has(value?.observationId)) {
        add(currentlyBoundScope(value), value.completedAt);
      }
    }
  }
  if(qualityRollout() || readExecutionProfiles(workspace,projection)) for(const job of qualityTransitionInventory(workspace).batches) {
    const scope=currentlyBoundScope({scope:job.partition});
    if(scope && (readExecutionProfiles(workspace,projection) || qualityScopeEnabled(qualityRollout(),scope))) add(scope,dailyNote.applyAfter);
  }
  return [...candidates.values()].sort((left, right) => left.firstAt.localeCompare(right.firstAt)
    || left.scope.runtimeSessionKey.localeCompare(right.scope.runtimeSessionKey));
}

function ledgerFor(scope: ObservationScope, current = projection, sourceAuthorityPolicy = authorityPolicy): MemoryObservationLedger {
  return new MemoryObservationLedger({
    workspace,
    workspaceId,
    exactSessionKeys: [scope.runtimeSessionKey],
    producerRegistry,
    authorityPolicy: sourceAuthorityPolicy,
    limits: {
      evidenceTtlMs: current.limits.evidenceTtlHours * 60 * 60 * 1_000,
      maxJobs: current.limits.maxJobs,
      maxBytes: current.limits.maxBytes,
      maxQueueAgeMs: current.limits.maxQueueAgeHours * 60 * 60 * 1_000,
      maxAttempts: current.limits.maxAttempts,
      claimTtlMs: current.limits.claimTtlSeconds * 1_000,
      maxInferenceCalls: 1,
    },
    evaluatorEnabled: true,
    evaluationStartedAt: current.inference.evaluateAfter,
  });
}

function qualityRollout(current = projection) {
  return evaluationQuality(workspace, storedProjection(current), readJson(projectionPath));
}
function readableBatchPolicy(digest:Digest,scope:ObservationScope,current=projection):boolean {
  return readableEvaluationPolicies(workspace,current,scope).includes(digest);
}
function livePolicy(scope: ObservationScope, current = projection): BatchLivePolicyV1 {
  const profiles = readExecutionProfiles(workspace,current);
  if (profiles) return defaultProfilePolicy(profiles,current,scope);
  current = evaluationProjectionForScope(workspace,current,scope);
  const producer=qualityProducerForScope(workspace,scope,qualityRollout(current));
  if(producer==="blocked") throw Error("QUALITY_PENDING_BUNDLE_REQUIRES_RECONCILIATION");
  const currentBatch = current.evaluation!.batch!;
  const promptVersion = contextualPromptForScope(workspace,scope,current.evaluation!.policyDigest);
  const compatibility = legacyPolicy({projection:current,quality:qualityRollout(current)},scope);
  const thinking = contextualThinkingForScope(workspace,scope,current.evaluation!.policyDigest,compatibility.contextualThinking ?? "medium");
  return {
    workspaceId,
    exactScope: scope,
    producerEpoch: "v1",
    sourcePolicyDigest: currentBatch.sourcePolicyDigest as Digest,
    evaluationPolicyDigest: producer==="v2"?contextualEvaluationDigest(current.evaluation!.policyDigest,promptVersion,thinking):current.evaluation!.policyDigest,
    ...(producer==="v2"?{contextual:true,contextualPromptVersion:promptVersion,contextualThinking:thinking}:{}),
    inactivityGapMs: currentBatch.inactivityGapSeconds * 1_000,
    maxTurns: currentBatch.maxTurns,
    maxEvidenceBytes: currentBatch.maxEvidenceBytes,
    flushMaxAgeMs: currentBatch.maxAgeSeconds * 1_000,
    evidenceTtlMs: current.limits.evidenceTtlHours * 60 * 60 * 1_000,
    deferDelayMs: currentBatch.inactivityGapSeconds * 1_000,
    maxInferenceCallsPerRun: 1,
    runner: {
      schema: "engram.memory-batch-shadow-runner-config.v2",
      requestedModel: current.inference.model,
      maxTokens: 8_192,
      temperature: 0,
      messageMode: "single-user",
      ...(compatibility.runner.thinking ? {thinking:compatibility.runner.thinking} : {}),
    },
  };
}

function dailyPolicy(scope: ObservationScope, current = projection) {
  const currentDaily = memoryObservationDailyNoteCanary(current)!;
  return buildDailyNoteCanaryPolicy({
    workspaceId,
    exactScope: scope,
    applyAfter: currentDaily.applyAfter,
    timezone: currentDaily.timezone,
    allowedObservationClasses: currentDaily.allowedObservationClasses,
    maxAppliesPerWake: currentDaily.maxAppliesPerWake,
    allowedBatchEvaluationPolicyDigest: current.evaluation!.policyDigest,
    allowContextualObservations: qualityScopeEnabled(qualityRollout(current),scope),
    allowedPreviousBatchEvaluationPolicyDigests:readableEvaluationPolicies(workspace,current,scope).filter(d=>d!==current.evaluation!.policyDigest),
    ...(currentDaily.qmdBinding ? { qmdBinding: currentDaily.qmdBinding } : {}),
  });
}

function currentProjectionForScope(scope: ObservationScope) {
  const current = resolveMemoryObservationProjection({ workspace, workspaceId, expectedPluginDigest });
  const binding = memoryObservationBinding(current, scope.runtimeSessionKey);
  const currentDaily = memoryObservationDailyNoteCanary(current);
  if (current.mode !== "canary" || memoryObservationEvaluationMode(current) !== "batch-cron"
    || current.limits.maxInferenceCalls !== 1 || !current.evaluation?.batch
    || !currentDaily || current.captureOwnership?.owner !== "observer"
    || current.captureOwnership.effectiveAfter !== currentDaily.applyAfter || !binding
    || !sameScope(scope, { workspaceId, runtimeSessionKey: scope.runtimeSessionKey, scopeClass: binding.scopeClass, scopeId: binding.scopeId })) {
    throw new Error("batch canary live policy is unavailable or changed");
  }
  return current;
}

function applicatorFor(scope: ObservationScope) {
  let familyGroup = false;
  let missingGroupCollection = false;
  const applicator = new DailyNoteCanaryApplicator({
    workspace,
    resolveActivePolicy: () => {
      if (!existsSync(join(workspace, "memory-state", "memory-observation", "projection.json"))) return null;
      try {
        const current = currentProjectionForScope(scope);
        familyGroup = scope.runtimeSessionKey.startsWith(`agent:${workspaceId}:telegram:group:`)
          && !current.bindings.some(binding => binding.runtimeSessionKey === scope.runtimeSessionKey);
        return dailyPolicy(scope, current);
      } catch { return null; }
    },
    qmdBindingResolver: input => {
      try {
        return resolveCanaryQmdRuntimeBinding({
          ...input,
          context: resolveQmdContext({ value: input.workspace, source: "explicit" }),
        });
      } catch (error) {
        // A group captured only by a family selector has no dedicated
        // writer destination. Keep the retry, without disabling other scopes.
        missingGroupCollection = familyGroup && error instanceof Error && error.message === "missing exact-session collection";
        throw error;
      }
    },
  });
  return { applicator, missingGroupCollection: () => missingGroupCollection };
}

let evaluation: Awaited<ReturnType<BatchLiveWorker["processOne"]>> = { status: "idle" };
let evaluationScope: ObservationScope | null = null;
const qualityBlockedScopes=new Set<string>();
const qualityBlockers=new Map<string,string>();
const historicalBlockers=new Map<string,string>();
const evaluations: { result: Awaited<ReturnType<BatchLiveWorker["processOne"]>>; scope: ObservationScope }[] = [];
// Bounded sequential drain; processOne still has one inference allowance.
const maxBatchesPerWake = 3;
const drainStarted = Date.now();

const rawComplete = openClawRawModelRunProvider({ cwd: workspace });
const releaseInference = acquireProcessLease(join(tmpdir(), "engram-memory-batch-inference-" + (process.getuid?.() ?? "user")));
try {
// These sources are intentionally absent from collectScopes(), but must not
// stay queued forever and trip the workspace-wide age guard. Retain every
// source referenced by an immutable batch, whether or not its job is done.
if (releaseInference) {
  const protectedTraces = new Set<Digest>();
  const jobsDirectory = join(storeRoot, "memory-batch-live/v1/jobs");
  if (existsSync(jobsDirectory)) for (const name of readdirSync(jobsDirectory).filter(name => name.endsWith(".json"))) {
    for (const ref of readJson(join(jobsDirectory, name)).bundle.sourceRefs) protectedTraces.add(ref.traceId);
  }
  const preActivationScopes = new Map<string, ObservationScope>();
  const unboundScopes = new Map<string, ObservationScope>();
  const envelopeDirectory = join(workspace, "memory-state/memory-observation/v1/envelopes");
  if (existsSync(envelopeDirectory)) for (const name of readdirSync(envelopeDirectory).filter(name => name.endsWith(".json"))) {
    const envelope = readJson(join(envelopeDirectory, name));
    const scope = admittedScope(envelope);
    if (envelope.policyDigest !== batch.sourcePolicyDigest) continue;
    const former = envelope.scope;
    if (!scope && projection.schema === PROJECT_SESSIONS_SCHEMA && former?.workspaceId === workspaceId
      && former.scopeClass === "project" && projection.sessionDomains?.some(name => former.scopeId === `domain:${workspaceId}:${name}`)) {
      const queued = join(envelopeDirectory, "../queues/evaluator", name);
      if (existsSync(queued) && readJson(queued).status === "queued") unboundScopes.set(JSON.stringify(former), former);
    }
    if (scope && Date.parse(envelope.admittedAt) < Date.parse(projection.inference.evaluateAfter)) {
      preActivationScopes.set(JSON.stringify(scope), scope);
    }
  }
  // Admission pins RUNTIME_POLICY, not the full downstream-consumer policy.
  for (const scope of unboundScopes.values()) {
    const live = resolveMemoryObservationProjection({ workspace, workspaceId, expectedPluginDigest });
    if (live.schema !== PROJECT_SESSIONS_SCHEMA || live.evaluation?.policyDigest !== projection.evaluation?.policyDigest
      || memoryObservationBinding(live, scope.runtimeSessionKey)?.scopeId === scope.scopeId) continue;
    ledgerFor(scope, live, RUNTIME_POLICY).reconcileUnboundSession(scope, protectedTraces);
  }
  for (const scope of preActivationScopes.values()) ledgerFor(scope, projection, RUNTIME_POLICY).reconcilePreActivationQueue(new Date(), protectedTraces);
}
for (let round = 0; releaseInference && round < maxBatchesPerWake; round++) {
const priorCount = evaluations.length;
for (const candidate of collectScopes()) {
  if (evaluations.length >= maxBatchesPerWake || Date.now() - drainStarted >= 90_000) break;
  if (qualityBlockedScopes.has(candidate.scope.runtimeSessionKey)) continue;
  const current = currentProjectionForScope(candidate.scope);
  const profiles = readExecutionProfiles(workspace,current);
  let selected;
  try { selected=profiles?current:evaluationProjectionForScope(workspace,current,candidate.scope); }
  catch (error) {
    qualityBlockedScopes.add(candidate.scope.runtimeSessionKey);
    qualityBlockers.set(candidate.scope.runtimeSessionKey, modelTransitionBlockReason(error));
    continue;
  }
  if(!profiles && qualityProducerForScope(workspace,candidate.scope,qualityRollout(selected))==="blocked") {
    qualityBlockedScopes.add(candidate.scope.runtimeSessionKey);
    qualityBlockers.set(candidate.scope.runtimeSessionKey,"QUALITY_PENDING_POLICY_REQUIRES_RECONCILIATION");
    continue;
  }
  const workerPolicy = livePolicy(candidate.scope, current);
  const policyDigest = sha256(workerPolicy as unknown as JsonValue);
  const worker = new BatchLiveWorker({
    workspace,
    ledger: ledgerFor(candidate.scope, current),
    policy: workerPolicy,
    storeRoot,
    complete: async (request) => {
      if (!profiles && sha256(livePolicy(candidate.scope, currentProjectionForScope(candidate.scope)) as unknown as JsonValue) !== policyDigest) throw new Error("batch canary policy changed before inference");
      const result = await rawComplete(request);
      if (!profiles && sha256(livePolicy(candidate.scope, currentProjectionForScope(candidate.scope)) as unknown as JsonValue) !== policyDigest) throw new Error("batch canary policy changed during inference");
      return result;
    },
    ...(profiles ? {
      allowIndependentFreshDuringBackoff:true,
      resolveJobPolicy: (job) => {
        const live=currentProjectionForScope(candidate.scope), registry=readExecutionProfiles(workspace,live);
        if(!registry) throw Error("PROFILE_REGISTRY_REVOKED");
        const policy=jobProfilePolicy(registry,live,job);
        const terminalSource=job.bundle.sourceRefs.some(source=>{
          const path=join(workspace,"memory-state/memory-observation/v1/queues/evaluator",source.traceId.slice(7)+".json");
          return existsSync(path)&&readJson(path).status==="terminal";
        });
        if(policy.profileRefs && registry.revisions.find(r=>r.profile.profileId===policy.profileRefs!.profileId)?.lifecycle === "drain"
          && !terminalSource && !batchJobHasSavedResult(workspace,job,policy)) return null;
        return policy;
      },
      authorizePolicy: (policy:BatchLivePolicyV1, operation:"execute"|"consume") => {
        const live=currentProjectionForScope(candidate.scope), registry=readExecutionProfiles(workspace,live);
        if(!registry) throw Error("PROFILE_REGISTRY_REVOKED");
        if(!policy.profileRefs && !registry.legacy.some(snapshot=>{
          try{return sha256(legacyPolicy(snapshot,policy.exactScope,policy.evaluationPolicyDigest) as unknown as JsonValue)===sha256(policy as unknown as JsonValue);}catch{return false;}
        })) throw Error("PROFILE_LEGACY_POLICY_DENIED");
        authorizeProfileOperation(registry,live,policy,operation,
          operation==="execute"?configuredProviderBoundary(policy.runner.requestedModel):undefined);
      },
    } : {}),
    leaseTtlMs: current.limits.claimTtlSeconds * 1_000,
  });
  let result;
  try { result = await worker.processOne(); }
  catch(error) {
    const code=(error as {code?:string})?.code??(error instanceof Error?error.message:"");
    const reason=/^PROFILE_[A-Z_]+$/.test(code)?code:null;
    if(!reason) throw error;
    qualityBlockedScopes.add(candidate.scope.runtimeSessionKey);qualityBlockers.set(candidate.scope.runtimeSessionKey,reason);continue;
  }
  if (result.status === "blocked") {
    qualityBlockedScopes.add(candidate.scope.runtimeSessionKey);
    (result.reason === "source_age_exceeded" ? historicalBlockers : qualityBlockers)
      .set(candidate.scope.runtimeSessionKey, result.reason.toUpperCase());
    if (!evaluations.length) { evaluation = result; evaluationScope = candidate.scope; }
    // A blocked scope uses no inference budget and must not starve healthy
    // scopes. Preserve its reason separately through execution/fleet reporting.
    continue;
  }
  if (result.status !== "idle") {
    evaluation = result;
    evaluationScope = candidate.scope;
    evaluations.push({ result, scope: candidate.scope });
  }
}

if (evaluations.length === priorCount || evaluations.length >= maxBatchesPerWake || Date.now() - drainStarted >= 90_000) break;
}
} finally { releaseInference?.(); }

const applications: { result: DailyNoteApplicatorResult; scope: ObservationScope | null; missingGroupCollection?: true }[] = [];
// Evaluation is finished. Discover candidates once; processOne still checks live
// policy and owns its lease. New scopes are picked up by the next scheduled run.
const blockedGroups = new Set<string>();
const candidates = collectScopes().map(candidate => {
  const target = applicatorFor(candidate.scope);
  target.applicator.reconcile();
  return { ...candidate, ...target, dueAt: target.applicator.nextDueAt() };
});
for (const candidate of candidates) {
  const key = candidate.scope.runtimeSessionKey;
  if (!candidate.dueAt || candidate.dueAt.getTime() > Date.now()
      || !key.startsWith("agent:" + workspaceId + ":telegram:group:")) continue;
  const current = currentProjectionForScope(candidate.scope);
  const daily = memoryObservationDailyNoteCanary(current)!;
  const resolver = daily.qmdBinding;
  if (resolver && "resolver" in resolver && familyQmdBlocked(workspaceId,key,current.bindings,
    () => resolveCanaryQmdRuntimeBinding({workspace,runtimeSessionKey:key,timezone:daily.timezone,
      destinationAt:candidate.firstAt,resolver,context:resolveQmdContext({value:workspace,source:"explicit"})}))) {
    blockedGroups.add(key);
    candidate.dueAt = null;
  }
}
for (let turn = 0; turn < 50; turn++) {
const applyTarget = candidates.filter(c => c.dueAt && c.dueAt.getTime() <= Date.now())
  .sort((left, right) => left.dueAt!.getTime() - right.dueAt!.getTime()
    || left.scope.runtimeSessionKey.localeCompare(right.scope.runtimeSessionKey))[0] ?? null;
const apply = applyTarget ? await applyTarget.applicator.processOne() : { status: "idle" as const };
applications.push({ result: apply, scope: applyTarget?.scope ?? null,
  ...(apply.status === "qmd_pending" && applyTarget?.missingGroupCollection() ? { missingGroupCollection: true } : {}) });
if (!applyTarget) break;
if (applyTarget.missingGroupCollection()) blockedGroups.add(applyTarget.scope.runtimeSessionKey);
applyTarget.dueAt = blockedGroups.has(applyTarget.scope.runtimeSessionKey)
  || ["idle", "busy", "disabled"].includes(apply.status) ? null : applyTarget.applicator.nextDueAt();
}
const apply = applications[0]?.result ?? { status: "idle" }, applyScope = applications[0]?.scope ?? null;
const domains = isGroupProjectionSchema(projection.schema)
  ? await consumeTopicDomainReceipts({ workspace, workspaceId, expectedPluginDigest }) : null;
scanSourceDebt(workspace, new Date(), { stopExpiredRecovery: true });
const health = workerReadback();
if(qualityBlockers.size){health.status="degraded";health.reasons.push("quality_pending_bundle_requires_reconciliation",...new Set(qualityBlockers.values()));}
if(historicalBlockers.size){health.status="degraded";health.reasons.push(...new Set(historicalBlockers.values()));}
const execution = memoryWorkerRunResult({ evaluations: evaluations.map(entry => entry.result),
  applications: applications.map(({ result, missingGroupCollection }) => ({ ...result, missingGroupCollection })), domains,
  blockers:[...qualityBlockers.values(),...historicalBlockers.values()].map(reason=>({reason})) });
if (blockedGroups.size || applications.some(entry => entry.missingGroupCollection)) {
  reportBlockedFamily(health, execution);
}
process.exitCode = execution.exitCode;
emitRun({
  schema: "engram.memory-batch-live-run.v1",
  workspaceId,
  schedulerId: batch.schedulerId,
  evaluation,
  evaluationScope,
  evaluations,
  execution,
  health,
  blockedFamilyGroupCount: blockedGroups.size,
  maxBatchesPerWake,
  qualityBlockedScopes:[...qualityBlockers.keys()],
  qualityBlockers:[...qualityBlockers].map(([runtimeSessionKey,reason])=>({runtimeSessionKey,reason})),
  historicalBlockers:[...historicalBlockers].map(([runtimeSessionKey,reason])=>({runtimeSessionKey,reason})),
  domains,
  apply,
  applyScope,
  applications,
});
