import { producerMigrationBarrier } from "./producer-migration-barrier.ts";
import type { ProfileRefs } from "./execution-profiles.ts";
import { publishReconciledCompletion } from "./reconciled-completion.ts";
import { ContextualEvaluationError, type ContextualFailureDiagnostic } from "./contextual-observation.ts";
import { contextualBatchObservations, validateReadableBatchObservation, CONTEXTUAL_BATCH_SCHEMA, CONTEXTUAL_EVALUATOR_AUTHORITY } from "./contextual-batch-observation.ts";
import { buildContextualObservation, contextualPrompt, CONTEXTUAL_SCHEMA, CONTEXTUAL_PROMPT_VERSION, CONTEXTUAL_THINKING, runContextualShadow, type ContextualPromptVersion, type ContextualObservationV2 } from "./contextual-observation.ts";
import { groupAssertionAttribution } from "./group-attribution.ts";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  BATCH_FRAME_SCHEMA,
  compileBatchFrame,
  type BatchCompilerConfigV1,
  type BatchPartitionV1,
  type BatchSourceFrameV1,
  type BatchSourceRefV1,
  type CompiledBatchBundleV1,
} from "./batch-compiler.ts";
import {
  BATCH_SHADOW_OUTPUT_SCHEMA,
  BatchShadowRunnerError,
  runBatchShadow,
  batchShadowPrompt,
  type BatchScopedCitationV1,
  type BatchShadowCompletionRequest,
  type BatchShadowProviderResult,
  type BatchShadowResultV1,
  type BatchShadowRunnerConfigV2,
} from "./batch-shadow-runner.ts";
import {
  BATCH_EVALUATOR_AUTHORITY,
  BATCH_OBSERVATION_SCHEMA,
  deriveBatchObservationId,
  validateBatchObservation,
  type BatchObservationV1,
} from "./batch-observation.ts";
import {
  MemoryObservationLedger,
  sha256,
  type BatchEvaluationDispositionV1,
  type Digest,
  type EpisodicActorRef,
  type EpisodicOutcomeStatus,
  type EpisodicSection,
  type EvaluationEvidenceV1,
  type JsonValue,
  type ObservationScope,
  type ProducerRef,
} from "./ledger.ts";

export const BATCH_LIVE_JOB_SCHEMA = "engram.memory-batch-live-job.v1" as const;
export const BATCH_LIVE_TERMINAL_SCHEMA = "engram.memory-batch-live-terminal.v1" as const;
export const BATCH_LIVE_FAILURE_SCHEMA = "engram.memory-batch-live-failure.v1" as const;
const AUTHORITY_SCHEMA = "engram.memory-authority-policy.v1";
const AUTHORITY_VERSION = "memory-observation-authority-v1";
const REGISTRY_SCHEMA = "engram.memory-producer-registry.v1";
const TRACE_SCHEMA = "engram.memory-trace-event.v1";
const CONTRACT_ROOT = resolve(import.meta.dir, "..", "..", "contracts", "memory-observation", "v1");
const BATCH_TRUSTED_INPUTS = ["immutable-batch-bundle", "full-source-coverage", "exact-scoped-citations", "batch-evaluation-policy"];
const TRACE_TRUSTED_INPUTS = ["stage-specific-authority", "trace-id", "policy-digest"];
type Row = Record<string, unknown>;
export type BatchAuthorityContracts = { producerRegistry: unknown; authorityPolicy: unknown };

function row(value: unknown): Row | null { return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Row : null; }

export function authorizeBatchArtifact(contracts: BatchAuthorityContracts, artifactSchema: string, stage: string, trustedInputs: string[], requiredObservationClasses: string[] = [], expectedProducer = BATCH_EVALUATOR_AUTHORITY): void {
  const registry = row(contracts.producerRegistry);
  const policy = row(contracts.authorityPolicy);
  const producers = registry?.producers;
  const rules = policy?.rules;
  if (!registry || registry.schema !== REGISTRY_SCHEMA || registry.registryVersion !== 1 || !Array.isArray(producers)
    || !policy || policy.schema !== AUTHORITY_SCHEMA || policy.policyVersion !== AUTHORITY_VERSION
    || policy.defaultDecision !== "deny" || policy.replayReauthorizationRequired !== true || !Array.isArray(rules)) {
    throw new BatchLiveWorkerError("AUTHORITY_DENIED", "current batch authority contracts are invalid or do not require replay reauthorization");
  }
  const producer = producers.map(row).find((entry) => entry?.id === expectedProducer.id
    && entry.version === expectedProducer.version && entry.digest === expectedProducer.digest);
  const rule = rules.map(row).find((entry) => entry?.artifactSchema === artifactSchema && entry.stage === stage);
  const artifactSchemas = producer?.artifactSchemas;
  const observationClasses = producer?.observationClasses;
  const allowedProducerIds = rule?.allowedProducerIds;
  const allowedAuthorityClasses = rule?.allowedAuthorityClasses;
  const requiredTrustedInputs = rule?.requiredTrustedInputs;
  if (!producer || !rule || !Array.isArray(artifactSchemas) || !artifactSchemas.includes(artifactSchema)
    || typeof producer.authorityClass !== "string"
    || !Array.isArray(allowedProducerIds) || !allowedProducerIds.includes(expectedProducer.id)
    || !Array.isArray(allowedAuthorityClasses) || !allowedAuthorityClasses.includes(producer.authorityClass)
    || !Array.isArray(requiredTrustedInputs) || requiredTrustedInputs.some((input) => typeof input !== "string" || !trustedInputs.includes(input))
    || (requiredObservationClasses.length > 0 && (!Array.isArray(observationClasses)
      || requiredObservationClasses.some((value) => !observationClasses.includes(value))))) {
    throw new BatchLiveWorkerError("AUTHORITY_DENIED", `current authority denies ${artifactSchema} at ${stage}`);
  }
}

export type BatchLivePolicyV1 = {
  profileRefs?: ProfileRefs;
  contextual?: boolean;
  contextualPromptVersion?: ContextualPromptVersion;
  contextualThinking?: "medium" | "high";
  workspaceId: string;
  exactScope: ObservationScope;
  producerEpoch: string;
  sourcePolicyDigest: Digest;
  evaluationPolicyDigest: Digest;
  inactivityGapMs: number;
  maxTurns: number;
  maxEvidenceBytes: number;
  flushMaxAgeMs: number;
  evidenceTtlMs: number;
  deferDelayMs: number;
  maxInferenceCallsPerRun: 1;
  runner: BatchShadowRunnerConfigV2;
};

export type BatchLiveJobV1 = {
  profileRefs?: ProfileRefs;
  schema: typeof BATCH_LIVE_JOB_SCHEMA;
  jobId: Digest;
  partition: BatchPartitionV1;
  evaluationPolicyDigest: Digest;
  bundle: CompiledBatchBundleV1;
  createdAt: string;
};

export type BatchLiveTerminalV1 = {
  schema: typeof BATCH_LIVE_TERMINAL_SCHEMA;
  terminalId: Digest;
  jobId: Digest;
  bundleId: Digest;
  resultKey: Digest;
  resultDigest: Digest;
  dispositions: BatchEvaluationDispositionV1[];
  completedAt: string;
};

export type BatchLiveFailureV1 = {
  schema: typeof BATCH_LIVE_FAILURE_SCHEMA;
  failureId: Digest;
  jobId: Digest;
  bundleId: Digest;
  errorCode: string;
  attempt: number;
  maxAttempts: number;
  traceIds: Digest[];
  failedAt: string;
  diagnostics?: { outputLength: number; outputDigest: Digest; framing: string; rule?: BatchShadowRunnerError["rule"] };
};

export type BatchLiveReconciliationV1 = {
  schema: "engram.memory-batch-live-reconciliation.v1";
  reconciliationId: Digest;
  jobId: Digest;
  bundleId: Digest;
  evaluationPolicyDigest: Digest;
  sources: Array<{ traceId: Digest; status: "terminal" | "queued"; reasonCode: string | null;
    attempt: number; maxAttempts: number; queueDigest: Digest }>;
  reconciledAt: string;
};

export type BatchLiveRunResult =
  | { status: "reconciled"; jobId: Digest; sourceCount: number; exhaustedCount: number }
  | { status: "idle" | "busy"; reason?: string }
  | { status: "blocked"; reason: "producer_migration_incomplete" | "producer_migration_invalid" | "source_age_exceeded" }
  | {
      status: "retry" | "terminal_failure";
      jobId: Digest;
      sourceCount: number;
      reason: string;
      attempt: number;
      maxAttempts: number;
      diagnostic?: ContextualFailureDiagnostic;
      diagnosticRef?: string;
    }
  | {
      status: "completed" | "duplicate";
      jobId: Digest;
      sourceCount: number;
      observationCount: number;
      deferredCount: number;
      resultKey: Digest;
    };

export type BatchLiveFaultPoint =
  | "after_job"
  | "after_result"
  | "after_observation"
  | "after_terminal"
  | "after_source"
  | "after_done"
  | "after_reconciliation";

export class BatchLiveWorkerError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "BatchLiveWorkerError";
  }
}

const DIGEST_RE = /^sha256:[a-f0-9]{64}$/;

function fail(code: string, message: string): never {
  throw new BatchLiveWorkerError(code, message);
}

function canonical(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
}

function same(left: unknown, right: unknown): boolean {
  return canonical(left as JsonValue) === canonical(right as JsonValue);
}

function digestKey(value: Digest): string {
  if (!DIGEST_RE.test(value)) fail("INVALID_DIGEST", "digest is invalid");
  return value.slice("sha256:".length);
}

function readJson<T>(path: string): T {
  try { return JSON.parse(readFileSync(path, "utf8")) as T; }
  catch { fail("STATE_CORRUPT", `invalid JSON artifact: ${path}`); }
}

function writeImmutable(path: string, value: JsonValue): "created" | "duplicate" {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.tmp-${process.pid}-${randomUUID()}`;
  const descriptor = openSync(temp, "wx", 0o600);
  try { writeFileSync(descriptor, `${JSON.stringify(value, null, 2)}\n`, "utf8"); fsyncSync(descriptor); }
  finally { closeSync(descriptor); }
  try { linkSync(temp, path); }
  catch (error: any) {
    unlinkSync(temp);
    if (error?.code !== "EEXIST") throw error;
    if (!same(readJson(path), value)) fail("CONTENT_CONFLICT", `immutable artifact conflict: ${path}`);
    return "duplicate";
  }
  unlinkSync(temp);
  return "created";
}

function scopeFromPartition(partition: BatchPartitionV1): ObservationScope {
  return {
    workspaceId: partition.workspaceId,
    runtimeSessionKey: partition.runtimeSessionKey,
    scopeClass: partition.scopeClass,
    scopeId: partition.scopeId,
  };
}

function sameScope(left: ObservationScope, right: ObservationScope): boolean {
  return left.workspaceId === right.workspaceId
    && left.runtimeSessionKey === right.runtimeSessionKey
    && left.scopeClass === right.scopeClass
    && left.scopeId === right.scopeId;
}

function evidenceBytes(input: EvaluationEvidenceV1): number {
  return Buffer.byteLength(canonical(input.evidence.payload), "utf8");
}

function selectCandidate(
  due: EvaluationEvidenceV1[],
  policy: BatchLivePolicyV1,
  now: Date,
): EvaluationEvidenceV1[] {
  const exact = due.filter((entry) => sameScope(entry.envelope.scope, policy.exactScope)
    && entry.envelope.policyDigest === policy.sourcePolicyDigest)
    .sort((left, right) => left.envelope.sourceCompletedAt.localeCompare(right.envelope.sourceCompletedAt)
      || left.envelope.traceId.localeCompare(right.envelope.traceId));
  if (exact.length === 0) return [];
  const selected: EvaluationEvidenceV1[] = [];
  let bytes = 0;
  for (const entry of exact) {
    const previous = selected.at(-1);
    const nextBytes = evidenceBytes(entry);
    if (previous && Date.parse(entry.envelope.sourceCompletedAt) - Date.parse(previous.envelope.sourceCompletedAt) > policy.inactivityGapMs) break;
    if (selected.length >= policy.maxTurns || bytes + nextBytes > policy.maxEvidenceBytes) break;
    selected.push(entry);
    bytes += nextBytes;
  }
  if (selected.length === 0) return [];
  const firstAge = now.getTime() - Date.parse(selected[0]!.envelope.sourceCompletedAt);
  const lastIdle = now.getTime() - Date.parse(selected.at(-1)!.envelope.sourceCompletedAt);
  const flush = selected.length >= policy.maxTurns
    || bytes >= policy.maxEvidenceBytes
    || firstAge >= policy.flushMaxAgeMs
    || lastIdle >= policy.inactivityGapMs;
  return flush ? selected : [];
}

function makeJob(candidate: EvaluationEvidenceV1[], policy: BatchLivePolicyV1, now: Date): BatchLiveJobV1 {
  const partition: BatchPartitionV1 = {
    ...policy.exactScope,
    producerEpoch: policy.producerEpoch,
    policyDigest: policy.sourcePolicyDigest,
  };
  const frame: BatchSourceFrameV1 = {
    schema: BATCH_FRAME_SCHEMA,
    partition,
    sealedAt: now.toISOString(),
    sources: candidate,
  };
  const compiler: BatchCompilerConfigV1 = {
    schema: "engram.memory-batch-compiler-config.v1",
    inactivityGapMs: policy.inactivityGapMs,
    maxTurns: policy.maxTurns,
    maxEvidenceBytes: policy.maxEvidenceBytes,
    maxAgeMs: policy.evidenceTtlMs,
  };
  const compiled = compileBatchFrame(frame, compiler);
  if (compiled.exclusions.length !== 0 || compiled.bundles.length !== 1
    || compiled.bundles[0]!.sourceRefs.length !== candidate.length) {
    fail("LIVE_COMPILE_FAILED", "live compiler did not produce exactly one lossless bundle");
  }
  const bundle = compiled.bundles[0]!;
  const jobId = sha256({
    schema: BATCH_LIVE_JOB_SCHEMA,
    partition,
    evaluationPolicyDigest: policy.evaluationPolicyDigest,
    bundleId: bundle.bundleId,
  } as unknown as JsonValue);
  return {
    schema: BATCH_LIVE_JOB_SCHEMA,
    jobId,
    partition,
    evaluationPolicyDigest: policy.evaluationPolicyDigest,
    bundle,
    createdAt: now.toISOString(),
    ...(policy.profileRefs ? { profileRefs: policy.profileRefs } : {}),
  };
}

function persistOrReuseJob(path: string, candidate: BatchLiveJobV1): BatchLiveJobV1 {
  if (!existsSync(path)) {
    writeImmutable(path, candidate as unknown as JsonValue);
    return candidate;
  }
  const current = readJson<BatchLiveJobV1>(path);
  if (current.schema !== BATCH_LIVE_JOB_SCHEMA
    || current.jobId !== candidate.jobId
    || current.bundle.bundleId !== candidate.bundle.bundleId
    || current.evaluationPolicyDigest !== candidate.evaluationPolicyDigest
    || !same(current.profileRefs ?? null, candidate.profileRefs ?? null)
    || !same(current.partition, candidate.partition)
    || !same(current.bundle.sourceRefs, candidate.bundle.sourceRefs)) {
    fail("CONTENT_CONFLICT", `immutable batch job identity conflict: ${path}`);
  }
  return current;
}

function observationFromAssertion(options: {
  job: BatchLiveJobV1;
  result: BatchShadowResultV1;
  groupId: string;
  assertionIndex: number;
  section: EpisodicSection;
  text: string;
  actorRef: EpisodicActorRef;
  outcomeStatus: EpisodicOutcomeStatus;
  confidence: number;
  reasonCodes: string[];
  citations: BatchScopedCitationV1[];
  completedAt: string;
}): BatchObservationV1 {
  const cited = new Set(options.citations.map((citation) => citation.traceId));
  const sourceRefs = options.job.bundle.sourceRefs.filter((source) => cited.has(source.traceId));
  if (sourceRefs.length === 0) fail("INVALID_CITATION", "batch assertion has no exact cited sources");
  const observationClass: BatchObservationV1["observationClass"] = options.section === "events"
    ? "episodic.event"
    : "episodic.decision";
  const observationId = deriveBatchObservationId({
    bundleId: options.job.bundle.bundleId,
    groupId: options.groupId,
    assertionIndex: options.assertionIndex,
    observationClass,
    evaluationPolicyDigest: options.job.evaluationPolicyDigest,
  });
  const quoted = options.reasonCodes.includes("source_quote") || options.reasonCodes.includes("source_excerpt");
  const sourceInputs = options.job.bundle.inputs.filter(input => cited.has(input.traceId));
  const replyIds = [...new Set(sourceInputs.map(input => (input.evidence as any)?.source?.replyToMessageId)
    .filter((id): id is string => typeof id === "string" && /^[0-9]+$/.test(id)))];
  const label = quoted ? (options.reasonCodes.includes("source_excerpt") ? "Фрагмент слов пользователя: «" : "Слова пользователя: «") : "";
  const rendered = quoted ? label + options.text + "»" + (replyIds.length ? " (ответ на №" + replyIds.join(", №") + ")" : "") : options.text;
  const base = {
    schema: BATCH_OBSERVATION_SCHEMA,
    observationId,
    bundleId: options.job.bundle.bundleId,
    groupId: options.groupId,
    assertionIndex: options.assertionIndex,
    scope: scopeFromPartition(options.job.partition),
    sourceRefs,
    producer: BATCH_EVALUATOR_AUTHORITY,
    observationClass,
    targetConsumer: "daily-note" as const,
    payload: {
      section: options.section,
      text: groupAssertionAttribution(options.job.bundle, options.actorRef, options.citations) + rendered,
      actorRef: options.actorRef,
      outcomeStatus: options.outcomeStatus,
    },
    citations: options.citations,
    sourceCompletedAt: sourceRefs.map((source) => source.sourceCompletedAt).sort().at(-1)!,
    confidence: options.confidence,
    reasonCodes: options.reasonCodes,
    evaluationPolicyDigest: options.job.evaluationPolicyDigest,
    completedAt: options.completedAt,
  };
  return { ...base, observationDigest: sha256(base as unknown as JsonValue) };
}

export class BatchLiveWorker {
  readonly root: string;
  private policy: BatchLivePolicyV1;
  private policyAuthorizationError: unknown = null;
  private pendingProfileStopped=false;

  constructor(private readonly options: {
    workspace: string;
    ledger: MemoryObservationLedger;
    policy: BatchLivePolicyV1;
    storeRoot: string;
    complete: (request: BatchShadowCompletionRequest) => Promise<BatchShadowProviderResult>;
    now?: () => Date;
    leaseTtlMs?: number;
    fault?: (point: BatchLiveFaultPoint) => void;
    resolveAuthorityContracts?: () => BatchAuthorityContracts;
    /** Explicit finite recovery only: future-retry jobs retain all their
     * sources; unrelated fresh evidence may use the unchanged inference budget. */
    allowIndependentFreshDuringBackoff?: boolean;
    /** Resolve the immutable revision of this job, never the scope's default. */
    resolveJobPolicy?: (job: BatchLiveJobV1) => BatchLivePolicyV1 | null;
    authorizePolicy?: (policy: BatchLivePolicyV1, operation: "execute" | "consume") => void;
  }) {
    this.policy = options.policy;
    this.root = join(resolve(options.storeRoot), "memory-batch-live", "v1");
    if (options.policy.maxInferenceCallsPerRun !== 1 || options.policy.runner.messageMode !== "single-user") {
      fail("INVALID_POLICY", "live batch policy must allow exactly one tool-free inference call per run");
    }
  }

  async processOne(): Promise<BatchLiveRunResult> {
    this.policy = this.options.policy;
    this.policyAuthorizationError = null;
    this.pendingProfileStopped=false;
    const now = this.options.now?.() ?? new Date();
    const ownerToken = `batch-live:${randomUUID()}`;
    if (!this.options.ledger.acquireWorkerLease("evaluator", ownerToken, this.options.leaseTtlMs ?? 300_000, now)) {
      return { status: "busy" };
    }
    try {
      const migration = producerMigrationBarrier(this.options.storeRoot, this.policy.exactScope);
      if (migration) return { status: "blocked", reason: migration.reason };
      const reserved = new Set<Digest>();
      const pending = this.pendingJob(this.policy, now, reserved);
      let job = pending;
      if (job) {
        this.authorizeCurrentBatchEffects();
        const reconciled = this.reconcileExhaustedJob(job, now);
        if (reconciled) return reconciled;
        const queueByTrace = new Map(this.options.ledger.listQueue().map((record) => [record.traceId, record]));
        const retryNotDue = job.bundle.sourceRefs.some((source) => {
          const record = queueByTrace.get(source.traceId);
          return record?.status === "queued" && Date.parse(record.nextAttemptAt) > now.getTime();
        });
        if (retryNotDue) return { status: "idle", reason: "pending_retry_not_due" };
      }
      if (!job) {
        this.authorizeCurrentBatchEffects();
        this.options.ledger.disposeUnavailableBatchEvidence(ownerToken, this.policy.exactScope, now, this.policy.sourcePolicyDigest);
        const waiting = new Set(this.options.ledger.listQueue().filter(record => record.reasonCode === "semantic_batch_defer").map(record => record.traceId));
        const due = this.options.ledger.peekDueEvaluationEvidence(now, this.policy.exactScope, this.policy.sourcePolicyDigest)
          .filter(entry => !reserved.has(entry.envelope.traceId));
        if (!due.length && reserved.size) return { status: "idle", reason: this.pendingProfileStopped?"pending_profile_execution_stopped":"pending_retry_not_due" };
        // A native restoration refreshes raw evidence retention, not the
        // compiler's source-age bound. Preserve these queues/debts unchanged,
        // report the blocker, and keep them out of otherwise eligible work.
        const eligible = due.filter(entry => now.getTime() - Date.parse(entry.envelope.sourceCompletedAt) <= this.policy.evidenceTtlMs);
        const sourceAgeBlocked = eligible.length !== due.length;
        const fresh = eligible.filter(entry => !waiting.has(entry.envelope.traceId));
        if (!fresh.length && sourceAgeBlocked) return { status: "blocked", reason: "source_age_exceeded" };
        if (!fresh.length && eligible.some(entry => waiting.has(entry.envelope.traceId))) return { status: "idle", reason: "waiting_context" };
        // Reconsider waiting evidence with new text, reserving a slot for a fresh
        // source so cached results cannot endlessly reprocess a deferred batch.
        const reconsider = this.policy.maxTurns > 1 ? eligible.filter(entry => waiting.has(entry.envelope.traceId)).slice(-(this.policy.maxTurns - 1)) : [];
        let selectionPolicy = reconsider.length ? { ...this.policy, inactivityGapMs: this.policy.evidenceTtlMs } : this.policy;
        let candidate = selectCandidate(reconsider.length ? [...reconsider, ...fresh] : fresh, selectionPolicy, now);
        if (reconsider.length
          && (!candidate.length || candidate.every(entry => waiting.has(entry.envelope.traceId)))) {
          // Old context can exhaust byte/turn bounds or end a temporal segment
          // before any fresh source fits. Scheduled runs must not starve fresh
          // work either. Selection only: job reservations and retry backoff
          // remain unchanged; the fresh-only frame uses all normal bounds.
          selectionPolicy = this.policy;
          candidate = selectCandidate(fresh, selectionPolicy, now);
        }
        if (candidate.length && candidate.every(entry => waiting.has(entry.envelope.traceId))) return { status: "idle", reason: "waiting_context_budget" };
        if (candidate.length === 0) return { status: "idle", reason: "flush_not_due" };
        job = makeJob(candidate, selectionPolicy, now);
        job = persistOrReuseJob(this.jobPath(job.jobId), job);
        this.options.fault?.("after_job");
      }
      if (job.evaluationPolicyDigest !== this.policy.evaluationPolicyDigest
        || !sameScope(scopeFromPartition(job.partition), this.policy.exactScope)) {
        fail("POLICY_CONFLICT", "pending batch job is outside the active exact policy");
      }
      this.authorizeCurrentBatchEffects();
      if (this.policy.contextual) return await this.processContextualJob(job, ownerToken);
      const savedBasePath=join(resolve(this.options.storeRoot),"memory-batch-shadow/v1/results",
        batchShadowPrompt(job.bundle,this.policy.runner,new Date(job.createdAt)).resultKey.slice(7)+".json");
      const savedBase=existsSync(savedBasePath);
      let run: Awaited<ReturnType<typeof runBatchShadow>>;
      let diagnostics: BatchLiveFailureV1["diagnostics"];
      try {
        run = await runBatchShadow({
          bundle: job.bundle,
          config: this.policy.runner,
          storeRoot: resolve(this.options.storeRoot),
          complete: async request => {
            if(savedBase)fail("RESULT_CONFLICT","saved result disappeared during recovery");
            const response = await this.complete(request);
            const output = typeof response.output === "string" ? response.output : "";
            diagnostics = { outputLength: output.length, outputDigest: sha256(output),
              framing: output.trim().startsWith("```") ? "fenced" : output.trim().startsWith("{") ? "object" : output.trim() ? "other" : "empty" };
            return response;
          },
          // A verified saved result survives evidence TTL. Reconstruct its
          // original request at admission time; this path cannot make a call.
          now: savedBase?()=>new Date(job.createdAt):this.options.now,
        });
      } catch (error) {
        if(this.policyAuthorizationError) throw this.policyAuthorizationError;
        if(savedBase)throw error;
        const failedAt = this.options.now?.() ?? new Date();
        if (diagnostics && error instanceof BatchShadowRunnerError && error.rule
          && ["shape", "duplicate", "length", "quotation"].includes(error.rule)) diagnostics.rule = error.rule;
        const errorCode = error instanceof BatchShadowRunnerError
          ? `batch_${error.code.toLowerCase()}`
          : "batch_provider_failure";
        const claimed = this.options.ledger.claimBatchExact(
          ownerToken,
          job.bundle.sourceRefs.map((source) => source.traceId),
          failedAt,
        );
        const retried = claimed.map((record) => this.options.ledger.retry(
          record,
          this.policy.deferDelayMs,
          errorCode,
          failedAt,
        ));
        const mixedExhaustion = retried.some((record) => record.status === "terminal")
          && retried.some((record) => record.status !== "terminal");
        if (mixedExhaustion) this.reconcileExhaustedJob(job, failedAt);
        const terminal = retried.every((record) => record.status === "terminal");
        if (terminal) {
          const failureBase = {
            schema: BATCH_LIVE_FAILURE_SCHEMA,
            jobId: job.jobId,
            bundleId: job.bundle.bundleId,
            errorCode,
            attempt: Math.max(...retried.map((record) => record.attempt)),
            maxAttempts: Math.max(...retried.map((record) => record.maxAttempts)),
            traceIds: job.bundle.sourceRefs.map((source) => source.traceId),
            failedAt: failedAt.toISOString(),
            ...(diagnostics ? { diagnostics } : {}),
          };
          const failure: BatchLiveFailureV1 = {
            ...failureBase,
            failureId: sha256(failureBase as unknown as JsonValue),
          };
          writeImmutable(this.failurePath(job.jobId), failure as unknown as JsonValue);
          writeImmutable(this.donePath(job.jobId), failure as unknown as JsonValue);
        }
        return {
          status: terminal || mixedExhaustion ? "terminal_failure" : "retry",
          jobId: job.jobId,
          sourceCount: job.bundle.sourceRefs.length,
          reason: errorCode,
          attempt: Math.max(...retried.map((record) => record.attempt)),
          maxAttempts: Math.max(...retried.map((record) => record.maxAttempts)),
        };
      }
      this.options.fault?.("after_result");
      this.authorizeCurrentBatchEffects();
      const observations: BatchObservationV1[] = [];
      for (const group of run.result.groups) {
        if (group.decision !== "write") continue;
        group.assertions.forEach((assertion, assertionIndex) => {
          observations.push(observationFromAssertion({
            job: job!,
            result: run.result,
            groupId: group.groupId,
            assertionIndex,
            section: assertion.section,
            text: assertion.text,
            actorRef: assertion.actorRef,
            outcomeStatus: assertion.outcomeStatus,
            confidence: assertion.confidence,
            reasonCodes: assertion.reasonCodes,
            citations: assertion.citations,
            completedAt: run.result.completedAt,
          }));
        });
      }
      for (const observation of observations) {
        validateBatchObservation(observation);
        this.authorizeCurrentArtifact(this.policy.contextual ? CONTEXTUAL_BATCH_SCHEMA : BATCH_OBSERVATION_SCHEMA, "advisory-batch-evaluation", BATCH_TRUSTED_INPUTS, ["episodic.event", "episodic.decision"]);
        writeImmutable(this.observationPath(observation.observationId), observation as unknown as JsonValue);
        this.options.fault?.("after_observation");
      }
      const observationRefsByTrace = new Map<Digest, Digest[]>();
      for (const observation of observations) {
        for (const source of observation.sourceRefs) {
          const values = observationRefsByTrace.get(source.traceId) ?? [];
          values.push(observation.observationId);
          observationRefsByTrace.set(source.traceId, values);
        }
      }
      const groupByTrace = new Map(run.result.groups.flatMap((group) => group.sourceRefs.map((traceId) => [traceId, group] as const)));
      const dispositions: BatchLiveTerminalV1["dispositions"] = job.bundle.sourceRefs.map((source) => {
        const group = groupByTrace.get(source.traceId);
        if (!group) fail("SOURCE_COVERAGE", "validated result lost a source group");
        if (group.decision === "defer") {
          return { traceId: source.traceId, decision: "defer", reasonCode: "semantic_batch_defer", observationRefs: [] };
        }
        const refs = observationRefsByTrace.get(source.traceId) ?? [];
        if (group.decision === "write" && refs.length > 0) {
          return { traceId: source.traceId, decision: "write", reasonCode: "semantic_batch_write", observationRefs: refs };
        }
        return {
          traceId: source.traceId,
          decision: "skip",
          reasonCode: group.decision === "skip" ? "semantic_batch_skip" : "semantic_batch_grouped_no_assertion",
          observationRefs: [],
        };
      });
      const terminalBase = {
        schema: BATCH_LIVE_TERMINAL_SCHEMA,
        jobId: job.jobId,
        bundleId: job.bundle.bundleId,
        resultKey: run.result.resultKey,
        resultDigest: sha256(run.result as unknown as JsonValue),
        dispositions,
        completedAt: run.result.completedAt,
      };
      const terminal: BatchLiveTerminalV1 = {
        ...terminalBase,
        terminalId: sha256(terminalBase as unknown as JsonValue),
      };
      this.authorizeCurrentArtifact(TRACE_SCHEMA, "trace-append", TRACE_TRUSTED_INPUTS);
      writeImmutable(this.terminalPath(job.jobId), terminal as unknown as JsonValue);
      this.options.fault?.("after_terminal");

        const claimed = this.options.ledger.claimBatchExact(
        ownerToken,
        dispositions.map((entry) => entry.traceId),
        this.options.now?.() ?? new Date(),
        new Map(dispositions.map((entry) => [entry.traceId, entry.reasonCode])),
      );
      const claimedByTrace = new Map(claimed.map((entry) => [entry.traceId, entry]));
      for (const disposition of dispositions) {
        const record = claimedByTrace.get(disposition.traceId)!;
        if (record.status !== "claimed") continue;
        if (disposition.decision === "defer") {
          this.options.ledger.deferBatchClaim(
            ownerToken,
            record,
            this.policy.deferDelayMs,
            disposition.reasonCode,
            this.options.now?.() ?? new Date(),
          );
        } else {
          this.authorizeCurrentArtifact(TRACE_SCHEMA, "trace-append", TRACE_TRUSTED_INPUTS);
          this.options.ledger.completeBatchClaim(
            ownerToken,
            record,
            BATCH_EVALUATOR_AUTHORITY,
            { ref: terminal.terminalId, digest: terminal.resultDigest },
            disposition,
            this.options.now?.() ?? new Date(),
          );
        }
        this.options.fault?.("after_source");
      }
      writeImmutable(this.donePath(job.jobId), terminal as unknown as JsonValue);
      this.options.fault?.("after_done");
      return {
        status: run.status === "duplicate" ? "duplicate" : "completed",
        jobId: job.jobId,
        sourceCount: job.bundle.sourceRefs.length,
        observationCount: observations.length,
        deferredCount: dispositions.filter((entry) => entry.decision === "defer").length,
        resultKey: run.result.resultKey,
      };
    } finally {
      this.options.ledger.releaseWorkerLease("evaluator", ownerToken);
    }
  }

  private async processContextualJob(job: BatchLiveJobV1, ownerToken: string): Promise<BatchLiveRunResult> {
    const path=join(this.root,"contextual-results",`${digestKey(job.jobId)}.json`);
    const duplicate=existsSync(path);
    let evaluated: Awaited<ReturnType<typeof runContextualShadow>>;
    let stage: ContextualFailureDiagnostic["stage"] = "request";
    try {
      if (duplicate) {
        const saved=readJson<any>(path); const {digest,...base}=saved;
        if(saved.schema!=="engram.memory-contextual-result.v2" || saved.jobId!==job.jobId
          || saved.policyDigest!==job.evaluationPolicyDigest || digest!==sha256(base)) fail("CONTEXTUAL_RESULT_INVALID","cached contextual identity changed");
        evaluated=saved.evaluated;
      } else {
        evaluated=await runContextualShadow({bundle:job.bundle,model:this.policy.runner.requestedModel,
          thinking:this.policy.contextualThinking,maxTokens:this.policy.runner.maxTokens,promptVersion:this.policy.contextualPromptVersion,complete:request=>this.complete(request),now:this.options.now});
        // Hash precisely the JSON bytes we can reload (provider usage is optional).
        evaluated=JSON.parse(JSON.stringify(evaluated));
        stage = "observations";
        this.contextualObservations(job,evaluated);
        stage = "persistence";
        const base={schema:"engram.memory-contextual-result.v2",jobId:job.jobId,policyDigest:job.evaluationPolicyDigest,evaluated};
        writeImmutable(path,{...base,digest:sha256(base as unknown as JsonValue)} as unknown as JsonValue);
      }
    } catch (error) {
      if(this.policyAuthorizationError) throw this.policyAuthorizationError;
      if (duplicate) throw error; // persisted effects require explicit repair, never consume source attempts
      const now=this.options.now?.()??new Date();
      const diagnostic: ContextualFailureDiagnostic = error instanceof ContextualEvaluationError ? error.diagnostic
        : {stage, code: stage === "observations" ? "CONTEXTUAL_OBSERVATION_DENIED"
            : stage === "persistence" ? "CONTEXTUAL_RESULT_WRITE_FAILED" : "CONTEXTUAL_REQUEST_FAILED"};
      // Persist every failed attempt, including the first one and future recoveries.
      // UUIDs prevent a recovery's reset attempt counter from overwriting history.
      const diagnosticRef = join(this.root,"contextual-failures",digestKey(job.jobId),`${randomUUID()}.json`);
      const detail = {schema: "engram.memory-contextual-failure.v1", jobId: job.jobId,
        bundleId: job.bundle.bundleId, evaluationPolicyDigest: job.evaluationPolicyDigest,
        traceIds: job.bundle.sourceRefs.map(s=>s.traceId), failedAt: now.toISOString(), diagnostic};
      writeImmutable(diagnosticRef, {...detail, diagnosticId: sha256(detail as unknown as JsonValue)} as unknown as JsonValue);
      const claimed=this.options.ledger.claimBatchExact(ownerToken,job.bundle.sourceRefs.map(s=>s.traceId),now);
      const queues=claimed.map(q=>this.options.ledger.retry(q,this.policy.deferDelayMs,"batch_contextual_evaluation_failed",now));
      const exhausted=queues.filter(q=>q.status==="terminal");
      if(exhausted.length) this.reconcileExhaustedJob(job,now);
      return {status:exhausted.length?"terminal_failure":"retry",jobId:job.jobId,sourceCount:queues.length,
        reason:"batch_contextual_evaluation_failed",attempt:Math.max(...queues.map(q=>q.attempt)),maxAttempts:Math.max(...queues.map(q=>q.maxAttempts)),diagnostic,diagnosticRef};
    }
    this.options.fault?.("after_result");
    this.authorizeCurrentBatchEffects();
    const result=evaluated.observation;
    const observations=this.contextualObservations(job,evaluated);
    for(const observation of observations) {
      validateReadableBatchObservation(observation);
      writeImmutable(this.observationPath(observation.observationId),observation as unknown as JsonValue);
      this.options.fault?.("after_observation");
    }
    const observationByAssertion=new Map(observations.map(o=>[o.groupId,o.observationId]));
    const dispositions: BatchEvaluationDispositionV1[]=result.dispositions.map(d=>({traceId:d.traceId,
      decision: d.assertionIds.length?"write":"skip",
      reasonCode:`semantic_contextual_${d.kind}`,
      observationRefs:d.assertionIds.map(id=>observationByAssertion.get(id)!)}));
    const resultKey=sha256({schema:"engram.memory-contextual-result-key.v2",requestDigest:evaluated.requestDigest} as JsonValue);
    const base={schema:"engram.memory-batch-live-terminal.v2",jobId:job.jobId,bundleId:job.bundle.bundleId,
      resultKey,resultDigest:sha256(evaluated as unknown as JsonValue),dispositions,sourceDispositions:result.dispositions,completedAt:result.recordedAt};
    const terminal={...base,terminalId:sha256(base as unknown as JsonValue)};
    this.authorizeCurrentArtifact(TRACE_SCHEMA,"trace-append",TRACE_TRUSTED_INPUTS);
    writeImmutable(this.terminalPath(job.jobId),terminal as unknown as JsonValue);
    this.options.fault?.("after_terminal");
    const now=this.options.now?.()??new Date();
    const claims=this.options.ledger.claimBatchExact(ownerToken,dispositions.map(d=>d.traceId),now,new Map(dispositions.map(d=>[d.traceId,d.reasonCode])));
    for(const d of dispositions) {
      const claim=claims.find(q=>q.traceId===d.traceId)!;
      if(claim.status!=="claimed") continue;
      this.options.ledger.completeBatchClaim(ownerToken,claim,CONTEXTUAL_EVALUATOR_AUTHORITY,{ref:terminal.terminalId,digest:terminal.resultDigest},d,this.options.now?.()??new Date());
      this.options.fault?.("after_source");
    }
    if (!publishReconciledCompletion({workspace:this.options.workspace,batchRoot:this.root,job,terminal}))
      writeImmutable(this.donePath(job.jobId),terminal as unknown as JsonValue);
    this.options.fault?.("after_done");
    return {status:duplicate?"duplicate":"completed",jobId:job.jobId,sourceCount:job.bundle.sourceRefs.length,
      observationCount:observations.length,deferredCount:0,resultKey};
  }

  private contextualObservations(job: BatchLiveJobV1, evaluated: Awaited<ReturnType<typeof runContextualShadow>>) {
    const result=evaluated.observation;
    const promptVersion=this.policy.contextualPromptVersion ?? CONTEXTUAL_PROMPT_VERSION;
    const expectedRequest={model:this.policy.runner.requestedModel,system:"",prompt:contextualPrompt(job.bundle,new Date(result.recordedAt),promptVersion),
      maxTokens:this.policy.runner.maxTokens,temperature:0,tools:[],thinking:this.policy.contextualThinking ?? CONTEXTUAL_THINKING};
    const expectedPolicy=sha256({schema:CONTEXTUAL_SCHEMA,promptVersion,model:expectedRequest.model,maxTokens:expectedRequest.maxTokens,thinking:this.policy.contextualThinking ?? CONTEXTUAL_THINKING} as JsonValue);
    if(evaluated.requestDigest!==sha256(expectedRequest as JsonValue) || result.evaluationPolicyDigest!==expectedPolicy)
      fail("CONTEXTUAL_RESULT_INVALID","cached result belongs to a different request or evaluator contract");
    if(!DIGEST_RE.test(evaluated.requestDigest) || !Number.isFinite(evaluated.latencyMs) || evaluated.latencyMs<0
      || result.bundleId!==job.bundle.bundleId) fail("CONTEXTUAL_RESULT_INVALID","invalid persisted contextual result");
    const output={schema:"engram.memory-contextual-output.v2",assertions:result.assertions,dispositions:result.dispositions};
    const rebuilt=buildContextualObservation(output,job.bundle,result.evaluationPolicyDigest,new Date(result.recordedAt));
    if(!same(rebuilt,result)) fail("CONTEXTUAL_RESULT_INVALID","contextual result differs from its bound evidence");
    const observations=contextualBatchObservations(output,job.bundle,job.evaluationPolicyDigest,new Date(result.recordedAt));
    observations.forEach(validateReadableBatchObservation);
    return observations;
  }

  /** An immutable bundle cannot be retried once a subset has exhausted its
   * source budget. Seal the bundle, not the remaining sources. Their queue rows
   * stay byte-identical and can form a new bundle on the next pass. */
  private reconcileExhaustedJob(job: BatchLiveJobV1, now: Date): Extract<BatchLiveRunResult, { status: "reconciled" }> | null {
    const receiptPath = join(this.root, "reconciliations", `${digestKey(job.jobId)}.json`);
    let receipt: BatchLiveReconciliationV1;
    if (existsSync(receiptPath)) {
      receipt = readJson<BatchLiveReconciliationV1>(receiptPath);
      const { reconciliationId, ...base } = receipt;
      if (receipt.schema !== "engram.memory-batch-live-reconciliation.v1"
        || receipt.jobId !== job.jobId || receipt.bundleId !== job.bundle.bundleId
        || receipt.evaluationPolicyDigest !== job.evaluationPolicyDigest
        || reconciliationId !== sha256(base as unknown as JsonValue)
        || !same(receipt.sources.map(source => source.traceId), job.bundle.sourceRefs.map(source => source.traceId))) {
        fail("RECONCILIATION_INVALID", "batch reconciliation identity is invalid");
      }
    } else {
      const queues = new Map(this.options.ledger.listQueue().map(record => [record.traceId, record]));
      const records = job.bundle.sourceRefs.map(source => queues.get(source.traceId));
      const exhausted = records.filter(record => record?.status === "terminal"
        && ((record.attempt >= record.maxAttempts && record.reasonCode?.startsWith("batch_"))
          || (()=>{
            if(!record.reasonCode?.startsWith("batch_evidence_"))return false;
            const path=join(this.options.ledger.root,"receipts/evidence-unavailable",record.traceId.slice(7)+".json");
            if(!existsSync(path))return false;
            const receipt=readJson<any>(path),{receiptId,...body}=receipt;
            return receipt.schema==="engram.memory-evidence-unavailable.v1"&&receiptId===sha256(body)
              &&receipt.traceId===record.traceId&&receipt.reasonCode===record.reasonCode&&receipt.recordedAt===record.terminalAt
              &&receipt.policyDigest===job.partition.policyDigest&&same(receipt.scope,scopeFromPartition(job.partition));
          })()));
      if (!exhausted.length) return null;
      if(exhausted.some(record=>record?.reasonCode?.startsWith("batch_evidence_"))
        && (existsSync(join(this.root,"contextual-results",job.jobId.slice(7)+".json"))
        ||existsSync(join(resolve(this.options.storeRoot),"memory-batch-shadow/v1/results",batchShadowPrompt(job.bundle,this.policy.runner,new Date(job.createdAt)).resultKey.slice(7)+".json"))))
        fail("RECONCILIATION_EFFECTS_EXIST","saved result must finish through its original consumer");
      if (records.some(record => !record || (record.status !== "queued" && !exhausted.includes(record)))) {
        fail("RECONCILIATION_CONFLICT", "batch contains unrelated terminal or claimed sources");
      }
      // Old workers may have persisted a successful result before discovering
      // exhaustion. Do not abandon any already-materialized assertions.
      const observations = join(this.options.ledger.root, "observations", "batch");
      if (existsSync(observations) && readdirSync(observations).filter(name => name.endsWith(".json"))
        .some(name => readJson<BatchObservationV1>(join(observations, name)).bundleId === job.bundle.bundleId)) {
        fail("RECONCILIATION_EFFECTS_EXIST", "exhausted batch has persisted observations; explicit effect reconciliation required");
      }
      const base = {
        schema: "engram.memory-batch-live-reconciliation.v1" as const,
        jobId: job.jobId, bundleId: job.bundle.bundleId, evaluationPolicyDigest: job.evaluationPolicyDigest,
        sources: records.map(record => ({ traceId: record!.traceId,
          status: record!.status as "terminal" | "queued", reasonCode: record!.reasonCode,
          attempt: record!.attempt, maxAttempts: record!.maxAttempts,
          queueDigest: sha256(record as unknown as JsonValue) })),
        reconciledAt: now.toISOString(),
      };
      receipt = { ...base, reconciliationId: sha256(base as unknown as JsonValue) };
      writeImmutable(receiptPath, receipt as unknown as JsonValue);
    }
    const currentQueues = new Map(this.options.ledger.listQueue().map(record => [record.traceId, record]));
    if (receipt.sources.some(source => !currentQueues.has(source.traceId)
      || sha256(currentQueues.get(source.traceId) as unknown as JsonValue) !== source.queueDigest)) {
      fail("RECONCILIATION_CONFLICT", "source state changed after batch reconciliation");
    }
    this.options.fault?.("after_reconciliation");
    writeImmutable(this.donePath(job.jobId), receipt as unknown as JsonValue);
    return { status: "reconciled", jobId: job.jobId, sourceCount: receipt.sources.length,
      exhaustedCount: receipt.sources.filter(source => source.status === "terminal").length };
  }

  private pendingJob(policy: BatchLivePolicyV1, now: Date, reserved: Set<Digest>): BatchLiveJobV1 | null {
    const directory = join(this.root, "jobs");
    if (!existsSync(directory)) return null;
    const jobs = readdirSync(directory).filter((name) => /^[a-f0-9]{64}\.json$/.test(name)).sort();
    const candidates: Array<{ job: BatchLiveJobV1; policy: BatchLivePolicyV1 }> = [];
    const assignments=new Map<Digest,Digest>();
    for (const name of jobs) {
      const job = readJson<BatchLiveJobV1>(join(directory, name));
      if (existsSync(this.donePath(job.jobId)) || !sameScope(scopeFromPartition(job.partition), policy.exactScope)) continue;
      // Reserve BEFORE resolving/filtering revisions, including foreign policies.
      // A default switch must never make an old job's sources look fresh.
      job.bundle.sourceRefs.forEach(source => reserved.add(source.traceId));
      if(this.options.resolveJobPolicy)for(const source of job.bundle.sourceRefs){
        if(assignments.has(source.traceId)&&assignments.get(source.traceId)!==job.jobId)fail("PROFILE_SOURCE_ASSIGNMENT_CONFLICT","multiple unfinished jobs reserve the same source");
        assignments.set(source.traceId,job.jobId);
      }
      const selected = this.options.resolveJobPolicy ? this.options.resolveJobPolicy(job) : policy;
      if (!selected) {this.pendingProfileStopped=true;continue;} // Reserved consume-only revision awaits a saved result/resume.
      if (this.options.resolveJobPolicy && (job.jobId !== sha256({ schema: job.schema, partition: job.partition,
        evaluationPolicyDigest: job.evaluationPolicyDigest, bundleId: job.bundle.bundleId } as unknown as JsonValue)
        || !same(job.profileRefs ?? null, selected.profileRefs ?? null))) fail("PROFILE_JOB_INVALID", "immutable job revision mismatch");
      if (job.evaluationPolicyDigest !== selected.evaluationPolicyDigest) continue;
      if (!this.options.allowIndependentFreshDuringBackoff) { this.policy = selected; return job; }
      candidates.push({ job, policy: selected });
    }
    if (candidates.length) {
      const queues = new Map(this.options.ledger.listQueue().map(q => [q.traceId, q]));
      const candidate = candidates.sort((a, b) => a.job.createdAt.localeCompare(b.job.createdAt)).find(({ job }) => !job.bundle.sourceRefs.some(source => {
        const queue = queues.get(source.traceId);
        return queue?.status === "queued" && Date.parse(queue.nextAttemptAt) > now.getTime();
      }));
      if (candidate) { this.policy = candidate.policy; return candidate.job; }
    }
    return null;
  }

  private async complete(request: BatchShadowCompletionRequest): Promise<BatchShadowProviderResult> {
    this.authorizeProfile("execute");
    const result = await this.options.complete(request);
    this.authorizeProfile("consume");
    return result;
  }

  private authorizeProfile(operation:"execute"|"consume"):void {
    try {this.options.authorizePolicy?.(this.policy,operation);}
    catch(error){this.policyAuthorizationError=error;throw error;}
  }

  private currentAuthorityContracts(): BatchAuthorityContracts {
    if (this.options.resolveAuthorityContracts) return this.options.resolveAuthorityContracts();
    return {
      producerRegistry: readJson(join(this.policy.contextual ? resolve(CONTRACT_ROOT,"../v2") : CONTRACT_ROOT, "producer-registry.json")),
      authorityPolicy: readJson(join(this.policy.contextual ? resolve(CONTRACT_ROOT,"../v2") : CONTRACT_ROOT, "authority-policy.json")),
    };
  }

  private authorizeCurrentArtifact(artifactSchema: string, stage: string, trustedInputs: string[], observationClasses: string[] = []): void {
    this.authorizeProfile("consume");
    authorizeBatchArtifact(this.currentAuthorityContracts(), artifactSchema, stage, trustedInputs, observationClasses, this.policy.contextual ? CONTEXTUAL_EVALUATOR_AUTHORITY : BATCH_EVALUATOR_AUTHORITY);
  }

  private authorizeCurrentBatchEffects(): void {
    this.authorizeProfile("consume");
    this.authorizeCurrentArtifact(this.policy.contextual ? CONTEXTUAL_BATCH_SCHEMA : BATCH_OBSERVATION_SCHEMA, "advisory-batch-evaluation", BATCH_TRUSTED_INPUTS, ["episodic.event", "episodic.decision"]);
    this.authorizeCurrentArtifact(TRACE_SCHEMA, "trace-append", TRACE_TRUSTED_INPUTS);
  }

  private jobPath(jobId: Digest): string {
    return join(this.root, "jobs", `${digestKey(jobId)}.json`);
  }

  private terminalPath(jobId: Digest): string {
    return join(this.root, "terminals", `${digestKey(jobId)}.json`);
  }

  private failurePath(jobId: Digest): string {
    return join(this.root, "failures", `${digestKey(jobId)}.json`);
  }

  private donePath(jobId: Digest): string {
    return join(this.root, "done", `${digestKey(jobId)}.json`);
  }

  private observationPath(observationId: Digest): string {
    return join(this.options.workspace, "memory-state", "memory-observation", "v1", "observations", "batch", `${digestKey(observationId)}.json`);
  }
}
