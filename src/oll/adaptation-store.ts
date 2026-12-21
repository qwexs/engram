import { preflightRuleActivation } from "./rule-context";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { atomicWriteJson } from "./legacy-migration";
import {
  AdaptationRisk,
  AdaptationScope,
  classifyAdaptationRisk,
  loadActorRegistry,
  authorizeAdaptationAction,
  TrustedActorContext,
} from "./authorization";

type JsonObject = Record<string, any>;
type SignalType = "correction" | "preference" | "workflow" | "quality";
type SignalStatus = "pending" | "review_required" | "reviewed" | "applied" | "rejected" | "superseded";
type RuleStatus = "proposed" | "active" | "rejected" | "suspended" | "superseded";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const STORE_LOCK_STALE_MS = 30_000;
const STORE_LOCK_WAIT_MS = 5_000;

export class AdaptationStoreError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "AdaptationStoreError";
    this.code = code;
  }
}

function hash(value: string | Buffer): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function normalizeText(value: unknown, max: number, field: string): string {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (!text) throw new AdaptationStoreError("invalid_input", `${field} is required`);
  if (Buffer.byteLength(text, "utf8") > max * 4 || text.length > max) {
    throw new AdaptationStoreError("invalid_input", `${field} exceeds ${max} characters`);
  }
  return text;
}

function readJson(path: string): JsonObject {
  const value = JSON.parse(readFileSync(path, "utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path} must contain an object`);
  return value;
}

function assertInside(root: string, path: string): void {
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  if (path !== root && !path.startsWith(prefix)) throw new AdaptationStoreError("path_escape", `path escapes allowed root: ${path}`);
}

function safeId(id: string, field = "id"): string {
  if (!UUID_RE.test(id)) throw new AdaptationStoreError("invalid_id", `${field} must be a UUID`);
  return id;
}

function pathsForRoot(workspace: string, root: string) {
  const workspaceRoot = resolve(workspace);
  const managedRoot = resolve(root);
  return {
    workspace: workspaceRoot,
    root: managedRoot,
    signals: join(managedRoot, "signals"),
    rules: join(managedRoot, "rules"),
    reviews: join(managedRoot, "reviews"),
    operations: join(managedRoot, "operations"),
    audit: join(managedRoot, "audit"),
    notifications: join(managedRoot, "notifications", "outbox"),
    lock: join(managedRoot, ".adaptation-store.lock"),
  };
}

function deterministicUuid(seed: string): string {
  const hex = createHash("sha256").update(seed).digest("hex").slice(0, 32).split("");
  hex[12] = "5";
  hex[16] = "a";
  return `${hex.slice(0, 8).join("")}-${hex.slice(8, 12).join("")}-${hex.slice(12, 16).join("")}-${hex.slice(16, 20).join("")}-${hex.slice(20).join("")}`;
}

function normalizeNotificationSession(value: string): string {
  const session = normalizeText(value, 300, "notificationSession");
  if (!/^(?:main|telegram-direct-\d+|telegram-group--?\d+(?:-topic-\d+)?)$/.test(session)) {
    throw new AdaptationStoreError("invalid_input", "notificationSession is not a canonical routable session");
  }
  return session;
}

function storePaths(workspace: string) {
  const workspaceRoot = resolve(workspace);
  return pathsForRoot(workspaceRoot, join(workspaceRoot, "memory-state", "oll"));
}

function sleepSync(ms: number): void {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(wait, 0, 0, ms);
}

function withPathsLock<T>(paths: ReturnType<typeof storePaths>, fn: () => T): T {
  mkdirSync(paths.root, { recursive: true });
  const started = Date.now();
  while (true) {
    try {
      mkdirSync(paths.lock);
      break;
    } catch (error: any) {
      if (error?.code !== "EEXIST") throw error;
      let stale = false;
      try { stale = Date.now() - statSync(paths.lock).mtimeMs > STORE_LOCK_STALE_MS; } catch { stale = false; }
      if (stale) {
        rmSync(paths.lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() - started >= STORE_LOCK_WAIT_MS) throw new AdaptationStoreError("lock_timeout", "adaptation store lock timeout");
      sleepSync(20);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(paths.lock, { recursive: true, force: true });
  }
}

function withStoreLock<T>(workspace: string, fn: () => T): T {
  return withPathsLock(storePaths(workspace), fn);
}

function workspaceConfig(workspace: string, stateRoot: string): {
  config: JsonObject;
  workspaceId: string;
  actorRegistryPath: string;
  companyRuleStorePath: string;
  mode: "disabled" | "observe-only" | "active";
} {
  const root = resolve(workspace);
  const config = readJson(join(root, "engram.json"));
  const workspaceId = String(config?.workspace?.id || "");
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(workspaceId)) throw new AdaptationStoreError("invalid_workspace", "engram.json workspace.id is required");
  const actorSetting = String(config?.oll?.adaptation?.actorRegistry || "${ENGRAM_STATE_ROOT}/oll/actors.v1.json");
  const actorRegistryPath = resolve(actorSetting.replaceAll("${ENGRAM_STATE_ROOT}", resolve(stateRoot)));
  assertInside(resolve(stateRoot), actorRegistryPath);
  const companySetting = String(config?.oll?.adaptation?.companyRuleStore || "${ENGRAM_STATE_ROOT}/oll/company-rules");
  const companyRuleStorePath = resolve(companySetting.replaceAll("${ENGRAM_STATE_ROOT}", resolve(stateRoot)));
  assertInside(resolve(stateRoot), companyRuleStorePath);
  const mode = config?.oll?.adaptation?.mode;
  if (!["disabled", "observe-only", "active"].includes(mode)) throw new AdaptationStoreError("invalid_config", "oll.adaptation.mode is invalid");
  return { config, workspaceId, actorRegistryPath, companyRuleStorePath, mode };
}

function scopeForSignal(scope: AdaptationScope): { level: AdaptationScope["level"]; subject: string; domain: string | null } {
  const subject = normalizeText(scope.subject, 300, "scope.subject");
  return { level: scope.level, subject, domain: scope.domain == null ? null : normalizeText(scope.domain, 300, "scope.domain") };
}

function scopeForRule(scope: AdaptationScope): { level: AdaptationScope["level"]; subject: string } {
  return { level: scope.level, subject: normalizeText(scope.subject, 300, "scope.subject") };
}

function assertScopeOwned(paths: ReturnType<typeof storePaths>, workspaceId: string, scope: AdaptationScope): void {
  if (scope.level === "workspace" && scope.subject !== workspaceId) {
    throw new AdaptationStoreError("cross_workspace", "workspace scope subject does not match the owning workspace");
  }
  if (scope.level === "domain") {
    const domain = String(scope.domain || scope.subject || "");
    const domainPath = resolve(paths.workspace, "memory", "domains", domain);
    assertInside(resolve(paths.workspace, "memory", "domains"), domainPath);
    if (!existsSync(domainPath)) throw new AdaptationStoreError("unknown_domain", `domain is not owned by this workspace: ${domain}`);
  }
}

function nextAuditSequence(path: string): number {
  if (!existsSync(path)) return 1;
  let max = 0;
  for (const name of readdirSync(path)) {
    const match = name.match(/^(\d+)-/);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return max + 1;
}

function writeAudit(paths: ReturnType<typeof storePaths>, event: JsonObject): string {
  mkdirSync(paths.audit, { recursive: true });
  const idempotencyKey = event.operationId || event.mutationId || null;
  if (idempotencyKey) {
    for (const name of readdirSync(paths.audit).filter((entry) => entry.endsWith(".json"))) {
      const candidatePath = join(paths.audit, name);
      const candidate = readJson(candidatePath);
      if (
        candidate.type === event.type
        && (candidate.operationId || candidate.mutationId) === idempotencyKey
        && (!event.operationId || candidate.artifactRef === event.artifactRef)
      ) return candidatePath;
    }
  }
  const sequence = nextAuditSequence(paths.audit);
  const eventId = randomUUID();
  const path = join(paths.audit, `${String(sequence).padStart(8, "0")}-${eventId}.json`);
  atomicWriteJson(path, {
    schema: "oll.adaptation-audit-event.v1",
    eventId,
    sequence,
    ...event,
  });
  return path;
}

function listRecords(path: string): JsonObject[] {
  if (!existsSync(path)) return [];
  return readdirSync(path)
    .filter((name) => UUID_RE.test(name.replace(/\.json$/, "")) && name.endsWith(".json"))
    .sort()
    .map((name) => readJson(join(path, name)));
}

function loadRegistryOrNull(path: string) {
  try { return loadActorRegistry(path); } catch { return null; }
}

function evidenceRecord(options: {
  sourceType: "message" | "daily-note" | "transcript" | "import" | "system";
  sourceRef: string;
  evidenceContent: string;
  actorContext?: TrustedActorContext | null;
  redactionClass?: "minimal" | "sensitive" | "restricted";
  capturedAt: string;
}) {
  return {
    sourceType: options.sourceType,
    sourceRef: normalizeText(options.sourceRef, 1000, "evidence.sourceRef"),
    actorRef: options.actorContext?.trusted
      ? `${options.actorContext.channel}:user:${options.actorContext.actorId}`
      : null,
    contentDigest: hash(String(options.evidenceContent || "")),
    redactionClass: options.redactionClass || "minimal",
    capturedAt: options.capturedAt,
  };
}

export function captureAdaptationSignal(options: {
  workspace: string;
  stateRoot: string;
  type: SignalType;
  scope: AdaptationScope;
  statement: string;
  expectedBehavior: string;
  sourceType: "message" | "daily-note" | "transcript" | "import" | "system";
  sourceRef: string;
  evidenceContent: string;
  actorContext?: TrustedActorContext | null;
  capturedBy: string;
  redactionClass?: "minimal" | "sensitive" | "restricted";
  confidence?: number;
  explicit?: boolean;
  now?: string;
}): JsonObject {
  if (!["correction", "preference", "workflow", "quality"].includes(options.type)) throw new AdaptationStoreError("invalid_input", "invalid signal type");
  const now = options.now || new Date().toISOString();
  if (!Number.isFinite(Date.parse(now))) throw new AdaptationStoreError("invalid_input", "invalid capture timestamp");
  const paths = storePaths(options.workspace);
  const resolved = workspaceConfig(paths.workspace, options.stateRoot);
  if (resolved.mode === "disabled") throw new AdaptationStoreError("disabled", "adaptation capture is disabled");
  const scope = scopeForSignal(options.scope);
  assertScopeOwned(paths, resolved.workspaceId, scope);
  const statement = normalizeText(options.statement, 2000, "statement");
  const expectedBehavior = normalizeText(options.expectedBehavior, 4000, "expectedBehavior");
  const evidence = evidenceRecord({ ...options, capturedAt: now });
  const registry = loadRegistryOrNull(resolved.actorRegistryPath);
  const risk = classifyAdaptationRisk({ scope, statement, expectedBehavior });
  const authorization = authorizeAdaptationAction({
    registry,
    actorContext: options.actorContext || null,
    workspaceId: resolved.workspaceId,
    scope,
    action: "signal:create",
    risk: risk.risk,
    sourceType: options.sourceType,
  });
  const normalizedStatement = statement.toLocaleLowerCase("und");
  const dedupKey = hash(JSON.stringify({
    workspaceId: resolved.workspaceId,
    statement: normalizedStatement,
    scope,
    actor: authorization.principalId || evidence.actorRef,
    evidenceDigest: evidence.contentDigest,
  }));
  return withStoreLock(paths.workspace, () => {
    mkdirSync(paths.signals, { recursive: true });
    const duplicate = listRecords(paths.signals).find((record) => record.dedupKey === dedupKey);
    if (duplicate) return { status: "deduplicated", created: false, signal: duplicate, risk };
    const id = randomUUID();
    const inferredPreference = options.type === "preference" && options.explicit === false;
    const status: SignalStatus = authorization.status === "authorized" && !inferredPreference
      ? "pending"
      : "review_required";
    const confidence = options.confidence ?? (options.type === "correction" && options.explicit !== false ? 1 : 0.8);
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) throw new AdaptationStoreError("invalid_input", "confidence must be between 0 and 1");
    const signal = {
      schema: "oll.adaptation-signal.v1",
      id,
      workspaceId: resolved.workspaceId,
      type: options.type,
      scope,
      statement,
      expectedBehavior,
      evidence: [evidence],
      capturedBy: normalizeText(options.capturedBy, 200, "capturedBy"),
      authorizationDecision: authorization,
      dedupKey,
      confidence,
      status,
      createdAt: now,
      reviewedAt: null,
      revision: 1,
    };
    writeAudit(paths, {
      workspaceId: resolved.workspaceId,
      type: "signal_captured",
      mutationId: dedupKey,
      artifactRef: `signals/${id}.json`,
      artifactDigest: hash(JSON.stringify(signal)),
      authorization: {
        status: authorization.status,
        principalId: authorization.principalId,
        grantId: authorization.grantId,
        registryRevision: authorization.registryRevision,
      },
      createdAt: now,
    });
    atomicWriteJson(join(paths.signals, `${id}.json`), signal);
    return {
      status: "created",
      created: true,
      signal,
      risk,
      autoActivationEligible: status === "pending" && !risk.reviewRequired && authorization.status === "authorized",
    };
  });
}

export function listPendingAdaptationSignals(options: { workspace: string; stateRoot: string }): JsonObject[] {
  const paths = storePaths(options.workspace);
  const resolved = workspaceConfig(paths.workspace, options.stateRoot);
  return listRecords(paths.signals).filter((signal) => {
    if (signal.workspaceId !== resolved.workspaceId) throw new AdaptationStoreError("cross_workspace", `foreign signal projection ${signal.id}`);
    return signal.status === "pending" || signal.status === "review_required";
  });
}

export function transitionAdaptationSignal(options: {
  workspace: string;
  stateRoot: string;
  signalId: string;
  expectedRevision: number;
  status: SignalStatus;
  now?: string;
}): JsonObject {
  const paths = storePaths(options.workspace);
  const resolved = workspaceConfig(paths.workspace, options.stateRoot);
  const id = safeId(options.signalId, "signalId");
  const now = options.now || new Date().toISOString();
  return withStoreLock(paths.workspace, () => {
    const path = join(paths.signals, `${id}.json`);
    if (!existsSync(path)) throw new AdaptationStoreError("not_found", "signal not found");
    const current = readJson(path);
    if (current.workspaceId !== resolved.workspaceId) throw new AdaptationStoreError("cross_workspace", "signal belongs to another workspace");
    if (current.revision !== options.expectedRevision) throw new AdaptationStoreError("revision_conflict", "signal revision mismatch");
    const allowed: Record<string, SignalStatus[]> = {
      pending: ["reviewed", "applied", "rejected", "superseded"],
      review_required: ["reviewed", "rejected", "superseded"],
      reviewed: ["applied", "rejected", "superseded"],
      applied: ["superseded"],
      rejected: [],
      superseded: [],
    };
    if (!allowed[current.status]?.includes(options.status)) throw new AdaptationStoreError("invalid_transition", `${current.status} -> ${options.status} is not allowed`);
    const next = { ...current, status: options.status, reviewedAt: ["reviewed", "rejected"].includes(options.status) ? now : current.reviewedAt, revision: current.revision + 1 };
    writeAudit(paths, { workspaceId: resolved.workspaceId, type: "signal_transition", artifactRef: `signals/${id}.json`, from: current.status, to: options.status, revision: next.revision, createdAt: now });
    atomicWriteJson(path, next);
    return next;
  });
}

function contentDigestForRule(input: JsonObject): `sha256:${string}` {
  return hash(JSON.stringify({
    workspaceId: input.workspaceId,
    scope: input.scope,
    rule: input.rule,
    priority: Number(input.priority || 0),
    sourceSignals: [...input.sourceSignals].sort(),
    sourceCandidates: [...(input.sourceCandidates || [])].sort(),
    risk: input.risk,
    expectedImprovement: input.expectedImprovement,
    costOfInaction: input.costOfInaction,
  }));
}

function createReview(paths: ReturnType<typeof storePaths>, input: {
  workspaceId: string;
  scope: { level: AdaptationScope["level"]; subject: string };
  risk: AdaptationRisk;
  actionId: string;
  evaluationId?: string | null;
  runId?: string | null;
  now: string;
}): JsonObject {
  mkdirSync(paths.reviews, { recursive: true });
  const existing = listRecords(paths.reviews).find((review) => (
    review.workspaceId === input.workspaceId
      && review.actionId === input.actionId
      && review.evaluationId === (input.evaluationId || null)
      && review.runId === (input.runId || null)
  ));
  if (existing) return existing;
  const reviewId = randomUUID();
  const expiresAt = new Date(Date.parse(input.now) + 30 * 86_400_000).toISOString();
  const review = {
    schema: "oll.adaptation-review.v1",
    reviewId,
    workspaceId: input.workspaceId,
    evaluationId: input.evaluationId || null,
    runId: input.runId || null,
    actionId: input.actionId,
    requestedScope: input.scope,
    risk: input.risk,
    requiredGrant: "rule:approve",
    status: "pending",
    requestedAt: input.now,
    expiresAt,
    decision: null,
    revision: 1,
  };
  atomicWriteJson(join(paths.reviews, `${reviewId}.json`), review);
  return review;
}

export function proposeAdaptationRule(options: {
  workspace: string;
  stateRoot: string;
  scope: AdaptationScope;
  rule: string;
  sourceSignals: string[];
  sourceCandidates?: string[];
  expectedImprovement: string;
  costOfInaction: string;
  rollbackRef: string;
  runId: string;
  actionId: string;
  operationId?: string | null;
  ruleId?: string | null;
  rolloutBatchId?: string | null;
  reason?: string | null;
  forceReview?: boolean;
  evaluationId?: string | null;
  actorContext?: TrustedActorContext | null;
  now?: string;
}): JsonObject {
  const paths = storePaths(options.workspace);
  const resolved = workspaceConfig(paths.workspace, options.stateRoot);
  const scope = scopeForRule(options.scope);
  assertScopeOwned(paths, resolved.workspaceId, { ...scope, domain: options.scope.domain });
  const projectionPaths = scope.level === "company"
    ? pathsForRoot(paths.workspace, resolved.companyRuleStorePath)
    : paths;
  const ruleText = normalizeText(options.rule, 4000, "rule");
  const expectedImprovement = normalizeText(options.expectedImprovement, 2000, "expectedImprovement");
  const costOfInaction = normalizeText(options.costOfInaction, 2000, "costOfInaction");
  const rollbackRef = normalizeText(options.rollbackRef, 500, "rollbackRef");
  const runId = safeId(options.runId, "runId");
  if (!DIGEST_RE.test(options.actionId)) throw new AdaptationStoreError("invalid_input", "actionId must be a sha256 digest");
  if (options.operationId && !DIGEST_RE.test(options.operationId)) throw new AdaptationStoreError("invalid_input", "operationId must be a sha256 digest");
  const now = options.now || new Date().toISOString();
  const risk = classifyAdaptationRisk({ scope, statement: ruleText, expectedBehavior: expectedImprovement });
  return withPathsLock(projectionPaths, () => {
    const signals = options.sourceSignals.map((id) => {
      const signalId = safeId(id, "sourceSignal");
      const path = join(paths.signals, `${signalId}.json`);
      if (!existsSync(path)) throw new AdaptationStoreError("not_found", `source signal not found: ${signalId}`);
      const signal = readJson(path);
      if (signal.workspaceId !== resolved.workspaceId) throw new AdaptationStoreError("cross_workspace", "source signal belongs to another workspace");
      if (signal.scope.level !== scope.level || signal.scope.subject !== scope.subject) throw new AdaptationStoreError("scope_mismatch", "rule scope does not match its source signal");
      return signal;
    });
    const registry = loadRegistryOrNull(resolved.actorRegistryPath);
    const autoAuthorization = authorizeAdaptationAction({
      registry,
      actorContext: options.actorContext || null,
      workspaceId: resolved.workspaceId,
      scope,
      action: "rule:auto-activate",
      risk: risk.risk,
      sourceType: "message",
    });
    const id = options.ruleId ? safeId(options.ruleId, "ruleId") : randomUUID();
    const draft: JsonObject = {
      schema: "oll.adaptation-rule.v1",
      id,
      workspaceId: resolved.workspaceId,
      scope,
      rule: ruleText,
      priority: 0,
      sourceSignals: [...new Set(options.sourceSignals)],
      sourceCandidates: [...new Set(options.sourceCandidates || [])],
      risk: risk.risk,
      status: "proposed",
      expectedImprovement,
      costOfInaction,
      rollbackRef,
      decision: {
        action: "propose_rule",
        runId,
        actionId: options.actionId,
        reason: normalizeText(options.reason || "proposal recorded for deterministic policy evaluation", 2000, "reason"),
        decidedAt: now,
      },
      activatedAt: null,
      reviewDueAt: null,
      expiresAt: null,
      rolloutBatchId: normalizeText(options.rolloutBatchId || "pr3-observe-only", 300, "rolloutBatchId"),
      supersededBy: null,
      revision: 1,
      contentDigest: "",
    };
    draft.contentDigest = contentDigestForRule(draft);
    mkdirSync(projectionPaths.rules, { recursive: true });
    const fixedPath = join(projectionPaths.rules, `${id}.json`);
    if (existsSync(fixedPath)) {
      const existing = readJson(fixedPath);
      if (existing.contentDigest !== draft.contentDigest) throw new AdaptationStoreError("operation_conflict", "preassigned ruleId has different content");
      const existingReview = listRecords(projectionPaths.reviews).find((review) => review.actionId === options.actionId) || null;
      return {
        status: "deduplicated",
        created: false,
        rule: existing,
        risk,
        review: existingReview,
        autoActivationEligible: !existingReview && existing.status === "proposed" && !risk.reviewRequired && autoAuthorization.status === "authorized" && resolved.mode === "active",
        policyDisposition: existingReview ? "review_required" : resolved.mode === "active" ? "auto_activation_permitted" : "observe_only",
        mode: resolved.mode,
        store: scope.level === "company" ? "company" : "workspace",
      };
    }
    const duplicate = listRecords(projectionPaths.rules).find((record) => record.contentDigest === draft.contentDigest && !["rejected", "superseded"].includes(record.status));
    if (duplicate) return { status: "deduplicated", created: false, rule: duplicate, risk };

    const sourceNeedsReview = signals.some((signal) => signal.status === "review_required" || signal.authorizationDecision?.status !== "authorized");
    const needsReview = options.forceReview === true || risk.reviewRequired || sourceNeedsReview || autoAuthorization.status !== "authorized";
    let review: JsonObject | null = null;
    if (needsReview) {
      review = createReview(projectionPaths, {
        workspaceId: resolved.workspaceId,
        scope,
        risk: risk.risk,
        actionId: options.actionId,
        evaluationId: options.evaluationId,
        runId,
        now,
      });
      draft.reviewDueAt = review.expiresAt;
    }
    writeAudit(projectionPaths, {
      workspaceId: resolved.workspaceId,
      type: "rule_proposed",
      artifactRef: `rules/${id}.json`,
      artifactDigest: draft.contentDigest,
      risk: risk.risk,
      reviewId: review?.reviewId || null,
      autoAuthorization: {
        status: autoAuthorization.status,
        principalId: autoAuthorization.principalId,
        grantId: autoAuthorization.grantId,
      },
      operationId: options.operationId || null,
      createdAt: now,
    });
    atomicWriteJson(join(projectionPaths.rules, `${id}.json`), draft);
    return {
      status: "created",
      created: true,
      rule: draft,
      risk,
      review,
      autoActivationEligible: !needsReview && resolved.mode === "active",
      policyDisposition: needsReview ? "review_required" : resolved.mode === "active" ? "auto_activation_permitted" : "observe_only",
      mode: resolved.mode,
      store: scope.level === "company" ? "company" : "workspace",
    };
  });
}

export function createAdaptationActionReview(options: {
  workspace: string;
  stateRoot: string;
  scope: AdaptationScope;
  risk: AdaptationRisk;
  actionId: string;
  evaluationId: string;
  runId: string;
  now?: string;
}): JsonObject {
  const paths = storePaths(options.workspace);
  const resolved = workspaceConfig(paths.workspace, options.stateRoot);
  const scope = scopeForRule(options.scope);
  assertScopeOwned(paths, resolved.workspaceId, { ...scope, domain: options.scope.domain });
  if (!DIGEST_RE.test(options.actionId)) throw new AdaptationStoreError("invalid_input", "actionId must be a sha256 digest");
  safeId(options.evaluationId, "evaluationId");
  safeId(options.runId, "runId");
  const projectionPaths = scope.level === "company" ? pathsForRoot(paths.workspace, resolved.companyRuleStorePath) : paths;
  return withPathsLock(projectionPaths, () => createReview(projectionPaths, {
    workspaceId: resolved.workspaceId,
    scope,
    risk: options.risk,
    actionId: options.actionId,
    evaluationId: options.evaluationId,
    runId: options.runId,
    now: options.now || new Date().toISOString(),
  }));
}

export function decideAdaptationReview(options: {
  workspace: string;
  stateRoot: string;
  reviewId: string;
  expectedRevision: number;
  decision: "approved" | "rejected";
  reason: string;
  actorContext?: TrustedActorContext | null;
  now?: string;
}): JsonObject {
  const paths = storePaths(options.workspace);
  const resolved = workspaceConfig(paths.workspace, options.stateRoot);
  const companyPaths = pathsForRoot(paths.workspace, resolved.companyRuleStorePath);
  const reviewId = safeId(options.reviewId, "reviewId");
  const now = options.now || new Date().toISOString();
  const localPath = join(paths.reviews, `${reviewId}.json`);
  const companyPath = join(companyPaths.reviews, `${reviewId}.json`);
  if (existsSync(localPath) && existsSync(companyPath)) throw new AdaptationStoreError("ambiguous_projection", "review exists in both workspace and company stores");
  const projectionPaths = existsSync(companyPath) ? companyPaths : paths;
  return withPathsLock(projectionPaths, () => {
    const path = join(projectionPaths.reviews, `${reviewId}.json`);
    if (!existsSync(path)) throw new AdaptationStoreError("not_found", "review not found");
    const review = readJson(path);
    if (review.workspaceId !== resolved.workspaceId) throw new AdaptationStoreError("cross_workspace", "review belongs to another workspace");
    if (review.revision !== options.expectedRevision) throw new AdaptationStoreError("revision_conflict", "review revision mismatch");
    if (review.status !== "pending") throw new AdaptationStoreError("invalid_transition", "review is already terminal");
    if (Date.parse(review.expiresAt) <= Date.parse(now)) throw new AdaptationStoreError("review_expired", "review has expired");
    const registry = loadRegistryOrNull(resolved.actorRegistryPath);
    const authorization = authorizeAdaptationAction({
      registry,
      actorContext: options.actorContext || null,
      workspaceId: resolved.workspaceId,
      scope: review.requestedScope,
      action: "rule:approve",
      risk: review.risk,
      sourceType: "message",
    });
    if (authorization.status !== "authorized") throw new AdaptationStoreError("authorization_failed", authorization.reason);
    const next: JsonObject = {
      ...review,
      status: options.decision,
      decision: {
        result: options.decision,
        principalId: authorization.principalId,
        grantId: authorization.grantId,
        registryRevision: authorization.registryRevision,
        registryDigest: authorization.registryDigest,
        reason: normalizeText(options.reason, 2000, "reason"),
        decidedAt: now,
      },
      revision: review.revision + 1,
    };
    writeAudit(projectionPaths, { workspaceId: resolved.workspaceId, type: "review_decided", artifactRef: `reviews/${reviewId}.json`, result: options.decision, principalId: authorization.principalId, grantId: authorization.grantId, createdAt: now });
    atomicWriteJson(path, next);
    return next;
  });
}

export function expireAdaptationReviews(options: { workspace: string; stateRoot: string; now?: string }): JsonObject[] {
  const paths = storePaths(options.workspace);
  const resolved = workspaceConfig(paths.workspace, options.stateRoot);
  const companyPaths = pathsForRoot(paths.workspace, resolved.companyRuleStorePath);
  const now = options.now || new Date().toISOString();
  const expireFrom = (projectionPaths: ReturnType<typeof storePaths>, shared: boolean): JsonObject[] => withPathsLock(projectionPaths, () => {
    const expired: JsonObject[] = [];
    for (const review of listRecords(projectionPaths.reviews)) {
      if (review.workspaceId !== resolved.workspaceId) {
        if (shared) continue;
        throw new AdaptationStoreError("cross_workspace", "foreign review projection");
      }
      if (review.status !== "pending" || Date.parse(review.expiresAt) > Date.parse(now)) continue;
      const next = {
        ...review,
        status: "expired",
        decision: {
          result: "expired",
          principalId: null,
          grantId: null,
          registryRevision: 1,
          registryDigest: hash(""),
          reason: "review expired without explicit approval",
          decidedAt: now,
        },
        revision: review.revision + 1,
      };
      writeAudit(projectionPaths, { workspaceId: resolved.workspaceId, type: "review_expired", artifactRef: `reviews/${review.reviewId}.json`, createdAt: now });
      atomicWriteJson(join(projectionPaths.reviews, `${review.reviewId}.json`), next);
      expired.push(next);
    }
    return expired;
  });
  const localExpired = expireFrom(paths, false);
  const companyExpired = companyPaths.root === paths.root ? [] : expireFrom(companyPaths, true);
  return [...localExpired, ...companyExpired];
}

export function transitionAdaptationRule(options: {
  workspace: string;
  stateRoot: string;
  ruleId: string;
  expectedRevision: number;
  status: RuleStatus;
  actorContext?: TrustedActorContext | null;
  supersededBy?: string | null;
  operationId?: string | null;
  decision?: {
    action: "activate_rule" | "supersede_rule" | "suspend_rule" | "reject_rule";
    runId: string;
    actionId: string;
    reason: string;
  } | null;
  now?: string;
}): JsonObject {
  const paths = storePaths(options.workspace);
  const resolved = workspaceConfig(paths.workspace, options.stateRoot);
  const companyPaths = pathsForRoot(paths.workspace, resolved.companyRuleStorePath);
  const ruleId = safeId(options.ruleId, "ruleId");
  if (options.operationId && !DIGEST_RE.test(options.operationId)) throw new AdaptationStoreError("invalid_input", "operationId must be a sha256 digest");
  if (options.decision) {
    safeId(options.decision.runId, "decision.runId");
    if (!DIGEST_RE.test(options.decision.actionId)) throw new AdaptationStoreError("invalid_input", "decision.actionId must be a sha256 digest");
  }
  const now = options.now || new Date().toISOString();
  const localPath = join(paths.rules, `${ruleId}.json`);
  const companyPath = join(companyPaths.rules, `${ruleId}.json`);
  if (existsSync(localPath) && existsSync(companyPath)) throw new AdaptationStoreError("ambiguous_projection", "rule exists in both workspace and company stores");
  const projectionPaths = existsSync(companyPath) ? companyPaths : paths;
  return withPathsLock(projectionPaths, () => {
    const path = join(projectionPaths.rules, `${ruleId}.json`);
    if (!existsSync(path)) throw new AdaptationStoreError("not_found", "rule not found");
    const current = readJson(path);
    if (current.workspaceId !== resolved.workspaceId) throw new AdaptationStoreError("cross_workspace", "rule belongs to another workspace");
    if (current.revision !== options.expectedRevision) throw new AdaptationStoreError("revision_conflict", "rule revision mismatch");
    const allowed: Record<string, RuleStatus[]> = {
      proposed: ["active", "rejected"],
      active: ["suspended", "superseded"],
      suspended: ["active", "superseded"],
      rejected: [],
      superseded: [],
    };
    if (!allowed[current.status]?.includes(options.status)) throw new AdaptationStoreError("invalid_transition", `${current.status} -> ${options.status} is not allowed`);
    if (options.status === "active") {
      if (resolved.mode !== "active") throw new AdaptationStoreError("observe_only", "rule activation is disabled outside active mode");
      if (current.risk !== "low") throw new AdaptationStoreError("review_required", "only low-risk rules may auto-activate");
      const authorization = authorizeAdaptationAction({
        registry: loadRegistryOrNull(resolved.actorRegistryPath),
        actorContext: options.actorContext || null,
        workspaceId: resolved.workspaceId,
        scope: current.scope,
        action: "rule:auto-activate",
        risk: current.risk,
        sourceType: "message",
      });
      if (authorization.status !== "authorized") throw new AdaptationStoreError("authorization_failed", authorization.reason);
    }
    let supersededBy = current.supersededBy;
    if (options.status === "superseded") {
      supersededBy = safeId(String(options.supersededBy || ""), "supersededBy");
      const replacementPath = join(projectionPaths.rules, `${supersededBy}.json`);
      if (!existsSync(replacementPath)) throw new AdaptationStoreError("not_found", "replacement rule not found");
      const replacement = readJson(replacementPath);
      if (replacement.workspaceId !== resolved.workspaceId) throw new AdaptationStoreError("cross_workspace", "replacement rule belongs to another workspace");
    }
    const next: JsonObject = {
      ...current,
      status: options.status,
      activatedAt: options.status === "active" ? now : current.activatedAt,
      supersededBy,
      decision: options.decision ? {
        action: options.decision.action,
        runId: options.decision.runId,
        actionId: options.decision.actionId,
        reason: normalizeText(options.decision.reason, 2000, "decision.reason"),
        decidedAt: now,
      } : current.decision,
      revision: current.revision + 1,
    };
    next.contentDigest = contentDigestForRule(next);
    writeAudit(projectionPaths, {
      workspaceId: resolved.workspaceId,
      type: "rule_transition",
      artifactRef: `rules/${ruleId}.json`,
      from: current.status,
      to: options.status,
      revision: next.revision,
      operationId: options.operationId || null,
      actionId: options.decision?.actionId || null,
      createdAt: now,
    });
    atomicWriteJson(path, next);
    return next;
  });
}

export interface OptimisticRuleNotificationV1 {
  schema: "oll.rule-activation-notification.v1";
  notificationId: string;
  workspaceId: string;
  batchId: string;
  planId: string;
  operationId: string;
  targetSession: string;
  status: "pending" | "delivered" | "partially_reverted" | "reverted";
  items: Array<{
    number: number;
    ruleId: string;
    ruleRevision: number;
    originalScope?: AdaptationScope;
    ruleText: string;
    status: "active" | "suspended";
    operationId?: string;
  }>;
  deliveryPrepared?: true;
  sourceNotificationIds?: string[];
  messageText: string;
  createdAt: string;
  deliveredAt: string | null;
  messageId: string | null;
  updatedAt: string;
}

function notificationRuleText(ruleText: string, targetSession: string): string {
  const context = /^telegram-group--?\d+-topic-\d+$/.test(targetSession)
    ? "текущем топике"
    : /^telegram-group--?\d+$/.test(targetSession)
      ? "текущей группе"
      : /^(?:main|telegram-direct-\d+)$/.test(targetSession)
        ? "текущем чате"
        : null;
  if (!context) return ruleText;
  return ruleText.replace(/^В домене\s+[^\s,:;.!?]+(?=\s|[,:;.!?]|$)/u, `В ${context}`);
}

const NOTIFICATION_INTRO_HISTORY = 3;
const TELEGRAM_MESSAGE_LIMIT = 4096;

const NOTIFICATION_INTROS = [
  (count: number) => count === 1
    ? "⭐ Немного вздремнула, проснулась чуть мудрее — и решила сохранить одно полезное правило."
    : "⭐ Немного вздремнула, проснулась чуть мудрее — и решила сохранить несколько полезных правил.",
  (count: number) => count === 1
    ? "⭐ Пока всё было тихо, я навела порядок в мыслях. Одно правило точно стоит взять с собой дальше."
    : "⭐ Пока всё было тихо, я навела порядок в мыслях. Несколько правил точно стоит взять с собой дальше.",
  (count: number) => count === 1
    ? "⭐ Кажется, во сне у меня случился маленький апгрейд. Вот одно правило, которое я решила зафиксировать."
    : "⭐ Кажется, во сне у меня случился маленький апгрейд. Вот правила, которые я решила зафиксировать.",
  (count: number) => count === 1
    ? "⭐ Ночь прошла не зря: одна полезная мысль превратилась в новое правило."
    : "⭐ Ночь прошла не зря: несколько полезных мыслей превратились в новые правила.",
  (count: number) => count === 1
    ? "⭐ Пока серверы тихо гудели, я кое-что переосмыслила и оставила себе одно правило."
    : "⭐ Пока серверы тихо гудели, я кое-что переосмыслила и оставила себе несколько правил.",
  (count: number) => count === 1
    ? "⭐ Проснулась с ощущением, что кое-что стало понятнее. Зафиксировала одно правило, пока мысль не убежала."
    : "⭐ Проснулась с ощущением, что кое-что стало понятнее. Зафиксировала новые правила, пока мысли не разбежались.",
  (count: number) => count === 1
    ? "⭐ Устроила небольшую ночную ревизию привычек — одно правило прошло отбор."
    : "⭐ Устроила небольшую ночную ревизию привычек — несколько правил прошли отбор.",
  (count: number) => count === 1
    ? "⭐ Сон оказался продуктивным: вернулась с одним небольшим, но полезным улучшением."
    : "⭐ Сон оказался продуктивным: вернулась с несколькими небольшими, но полезными улучшениями.",
] as const;

function notificationIntro(items: OptimisticRuleNotificationV1["items"], planId: string, recentIntros: string[]): string {
  const start = Number.parseInt(planId.slice(-8), 16) % NOTIFICATION_INTROS.length;
  const recent = new Set(recentIntros.slice(0, NOTIFICATION_INTRO_HISTORY));
  for (let offset = 0; offset < NOTIFICATION_INTROS.length; offset += 1) {
    const intro = NOTIFICATION_INTROS[(start + offset) % NOTIFICATION_INTROS.length](items.length);
    if (!recent.has(intro)) return intro;
  }
  return NOTIFICATION_INTROS[start](items.length);
}

function readRuleActivationNotifications(paths: ReturnType<typeof storePaths>): OptimisticRuleNotificationV1[] {
  if (!existsSync(paths.notifications)) return [];
  const records = readdirSync(paths.notifications)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => readJson(join(paths.notifications, name)) as OptimisticRuleNotificationV1)
    .filter((record) => record.schema === "oll.rule-activation-notification.v1");
  const groupedIds = new Set(records.flatMap((record) => record.sourceNotificationIds ?? []));
  return records.filter((record) => !groupedIds.has(record.notificationId));
}

function recentNotificationIntros(records: OptimisticRuleNotificationV1[], targetSession: string): string[] {
  return records
    .filter((record) => record.targetSession === targetSession && typeof record.messageText === "string")
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.notificationId.localeCompare(left.notificationId))
    .map((record) => record.messageText.split("\n", 1)[0]);
}

// Keep the stored v1 notice compatible with existing numbered replies.
// Telegram uses the frozen intro, not a second random choice.
export function telegramRuleNotice(record: OptimisticRuleNotificationV1, { showHints = true } = {}): string {
  const {items, targetSession} = record;
  if (!items.every(item => item.originalScope)) {
    return showHints ? record.messageText : record.messageText.replace(/\n\n(?:Правила уже применены\. Если хотите отменить|Если хотите отменить, ответьте|Для отмены ответьте:)[^\n]*$/u, "");
  }
  const intro = record.messageText.startsWith("⭐") ? record.messageText.split("\n")[0] : "";
  const body = items.map(item => renderNoticeItem(item, targetSession, false)).join("\n\n");
  const hint = !showHints ? "" : items.length > 1
    ? "Чтобы изменить или отменить правило, ответьте мне и процитируйте его."
    : items[0].originalScope?.level === "person"
    ? "Можете ответить «для агента», «только здесь» или «отменить»."
    : targetSession.includes("-topic-") && items[0].originalScope?.level === "domain"
    ? "Можете ответить «для группы», «для агента», «только здесь» или «отменить»."
    : "Если передумаете, ответьте «отменить».";
  const text = [intro,body,hint].filter(Boolean).join("\n\n");
  return text.length <= TELEGRAM_MESSAGE_LIMIT ? text : body;
}

export function selectNoticeItem(record: OptimisticRuleNotificationV1, quote?: string): number {
  const fragment = quote?.trim();
  const matches = record.items.filter(item => !fragment || notificationRuleText(item.ruleText, record.targetSession).includes(fragment));
  if (matches.length !== 1 || matches[0].status !== "active") throw new Error("quote one distinct active rule");
  return matches[0].number;
}

export function resolveNoticeReply(workspace: string, session: string, messageId: string, quote?: string) {
  const records = readRuleActivationNotifications(storePaths(workspace)).filter(r =>
    r.targetSession === session && r.messageId === messageId && ["delivered","partially_reverted"].includes(r.status));
  if (records.length !== 1) throw new Error("expected one delivered notice in this chat");
  return { notificationId: records[0].notificationId, number: selectNoticeItem(records[0],quote) };
}

function renderNoticeItem(item: OptimisticRuleNotificationV1["items"][number], targetSession: string, numbered: boolean) {
    const level = item.originalScope?.level;
    const where = level === "company" ? "во всей компании"
      : level === "workspace" ? "во всех чатах и темах этого агента"
      : level === "person" ? "только в личной переписке"
      : targetSession.includes("-topic-") ? "только в этой теме"
      : targetSession.startsWith("telegram-group-") ? "в этой группе" : "в этом чате";
    return `> ${numbered ? `**${item.number}.** ` : ""}${notificationRuleText(item.ruleText, targetSession)}\n\n📍 Буду учитывать ${where}.`;
}

function notificationText(
  items: OptimisticRuleNotificationV1["items"],
  targetSession: string,
  planId: string,
  recentIntros: string[],
): string {
  const numbered = items.map(item => renderNoticeItem(item, targetSession, true)).join("\n\n");
  const intro = notificationIntro(items, planId, recentIntros);
  const hint = targetSession.startsWith("telegram-direct-") && items.some(i => i.originalScope?.level === "person")
    ? " Если правило пригодится и в других чатах, ответьте «1 — для агента». Вернуть обратно — «1 — только здесь»."
    : targetSession.includes("-topic-") && items.some(i => i.originalScope?.level === "domain")
    ? " Чтобы изменить область, администратор с нужными правами может ответить «1 — для группы», «1 — для агента» или «1 — только здесь»." : "";
  const message = `${intro}\n\n${numbered}\n\nЕсли хотите отменить, ответьте «Отменить 1».${hint}`;
  if (items.length === 1 && message.length > TELEGRAM_MESSAGE_LIMIT) {
    return `${numbered}\n\nДля отмены ответьте: «Отменить 1».`;
  }
  return message;
}

function ensureRuleActivationNotification(options: {
  paths: ReturnType<typeof storePaths>;
  rule: JsonObject;
  batchId: string;
  planId: string;
  operationId: string;
  notificationSession: string;
  perRuleNotification?: boolean;
  now: string;
}): OptimisticRuleNotificationV1 {
  const targetSession = normalizeNotificationSession(options.notificationSession);
  if (!DIGEST_RE.test(options.planId) || !DIGEST_RE.test(options.operationId)) {
    throw new AdaptationStoreError("invalid_input", "planId and operationId must be sha256 digests");
  }
  // Preserve the notification identity of existing single-rule plans on replay.
  const suffix = options.perRuleNotification ? `:${options.rule.id}` : "";
  const notificationId = deterministicUuid(`rule-notification:${options.rule.workspaceId}:${options.planId}${suffix}`);
  const notificationPath = join(options.paths.notifications, `${notificationId}.json`);
  if (existsSync(notificationPath)) {
    const current = readJson(notificationPath) as OptimisticRuleNotificationV1;
    if (current.planId !== options.planId || current.items[0]?.ruleId !== options.rule.id || current.targetSession !== targetSession) {
      throw new AdaptationStoreError("operation_conflict", "deterministic rule notification conflicts with an existing notification");
    }
    return current;
  }
  if (options.rule.status !== "active") throw new AdaptationStoreError("invalid_transition", "only an active rule may be announced");
  mkdirSync(options.paths.notifications, { recursive: true });
  const items: OptimisticRuleNotificationV1["items"] = [{
    number: 1,
    ruleId: options.rule.id,
    ruleRevision: options.rule.revision,
    originalScope: options.rule.scope,
    ruleText: options.rule.rule,
    status: "active",
  }];
  const notification: OptimisticRuleNotificationV1 = {
    schema: "oll.rule-activation-notification.v1",
    notificationId,
    workspaceId: options.rule.workspaceId,
    batchId: options.batchId,
    planId: options.planId,
    operationId: options.operationId,
    targetSession,
    status: "pending",
    items,
    messageText: notificationText(items, targetSession, options.planId, recentNotificationIntros(readRuleActivationNotifications(options.paths), targetSession)),
    createdAt: options.now,
    deliveredAt: null,
    messageId: null,
    updatedAt: options.now,
  };
  atomicWriteJson(notificationPath, notification);
  return notification;
}

export function queueRuleActivationNotification(options: {
  workspace: string;
  ruleId: string;
  batchId: string;
  planId: string;
  operationId: string;
  notificationSession: string;
  now?: string;
}): OptimisticRuleNotificationV1 {
  const paths = storePaths(options.workspace);
  const ruleId = safeId(options.ruleId, "ruleId");
  const now = options.now || new Date().toISOString();
  return withStoreLock(paths.workspace, () => {
    const rulePath = join(paths.rules, `${ruleId}.json`);
    if (!existsSync(rulePath)) throw new AdaptationStoreError("not_found", `rule not found: ${ruleId}`);
    return ensureRuleActivationNotification({ ...options, paths, rule: readJson(rulePath), now });
  });
}

export function activateCandidateRuleOptimistically(options: {
  workspace: string;
  stateRoot: string;
  scope: AdaptationScope;
  rule: string;
  sourceCandidates: string[];
  expectedImprovement: string;
  costOfInaction: string;
  rollbackRef: string;
  runId: string;
  actionId: string;
  operationId: string;
  planId: string;
  batchId: string;
  notificationSession: string;
  perRuleNotification?: boolean;
  now?: string;
}): { rule: JsonObject; notification: OptimisticRuleNotificationV1; created: boolean } {
  const paths = storePaths(options.workspace);
  const resolved = workspaceConfig(paths.workspace, options.stateRoot);
  const scope = scopeForRule(options.scope);
  assertScopeOwned(paths, resolved.workspaceId, { ...scope, domain: options.scope.domain });
  if (scope.level === "company") throw new AdaptationStoreError("unsupported_scope", "candidate optimistic apply is workspace-owned");
  const ruleText = normalizeText(options.rule, 4000, "rule");
  const expectedImprovement = normalizeText(options.expectedImprovement, 2000, "expectedImprovement");
  const costOfInaction = normalizeText(options.costOfInaction, 2000, "costOfInaction");
  const rollbackRef = normalizeText(options.rollbackRef, 500, "rollbackRef");
  const runId = safeId(options.runId, "runId");
  if (!DIGEST_RE.test(options.actionId) || !DIGEST_RE.test(options.operationId) || !DIGEST_RE.test(options.planId)) {
    throw new AdaptationStoreError("invalid_input", "actionId, operationId and planId must be sha256 digests");
  }
  const targetSession = normalizeNotificationSession(options.notificationSession);
  const now = options.now || new Date().toISOString();
  if (!Number.isFinite(Date.parse(now))) throw new AdaptationStoreError("invalid_input", "invalid activation timestamp");
  const risk = classifyAdaptationRisk({ scope, statement: ruleText, expectedBehavior: expectedImprovement });
  const ruleId = deterministicUuid(`candidate-rule:${resolved.workspaceId}:${options.actionId}`);
  return withStoreLock(paths.workspace, () => {
    mkdirSync(paths.rules, { recursive: true });
    mkdirSync(paths.notifications, { recursive: true });
    const rulePath = join(paths.rules, `${ruleId}.json`);
    let created = false;
    let rule: JsonObject;
    if (existsSync(rulePath)) {
      rule = readJson(rulePath);
      if (rule.workspaceId !== resolved.workspaceId || rule.decision?.actionId !== options.actionId || rule.rule !== ruleText) {
        throw new AdaptationStoreError("operation_conflict", "deterministic candidate rule conflicts with an existing rule");
      }
    } else {
      rule = {
        schema: "oll.adaptation-rule.v1",
        id: ruleId,
        workspaceId: resolved.workspaceId,
        scope,
        rule: ruleText,
        priority: 0,
        sourceSignals: [],
        sourceCandidates: [...new Set(options.sourceCandidates)].sort(),
        risk: risk.risk,
        status: "active",
        expectedImprovement,
        costOfInaction,
        rollbackRef,
        decision: {
          action: "activate_rule",
          runId,
          actionId: options.actionId,
          reason: "candidate-derived rule activated optimistically with post-factum notification",
          decidedAt: now,
        },
        activatedAt: now,
        reviewDueAt: null,
        expiresAt: null,
        rolloutBatchId: options.batchId,
        supersededBy: null,
        revision: 1,
        contentDigest: "",
      };
      rule.contentDigest = contentDigestForRule(rule);
      atomicWriteJson(rulePath, rule);
      writeAudit(paths, {
        workspaceId: resolved.workspaceId,
        type: "rule_optimistic_activated",
        artifactRef: `rules/${ruleId}.json`,
        artifactDigest: rule.contentDigest,
        operationId: options.operationId,
        actionId: options.actionId,
        createdAt: now,
      });
      created = true;
    }
    const notification = ensureRuleActivationNotification({
      paths,
      rule,
      batchId: options.batchId,
      planId: options.planId,
      operationId: options.operationId,
      notificationSession: targetSession,
      perRuleNotification: options.perRuleNotification,
      now,
    });
    return { rule, notification, created };
  });
}

export function listPendingRuleActivationNotifications(options: { workspace: string }): OptimisticRuleNotificationV1[] {
  return readRuleActivationNotifications(storePaths(options.workspace)).filter((record) => record.status === "pending");
}

export function prepareRuleActivationDeliveries(options: { workspace: string }): OptimisticRuleNotificationV1[] {
  const paths = storePaths(options.workspace);
  if (!existsSync(paths.notifications)) return [];
  return withPathsLock(paths, () => {
    const records = readRuleActivationNotifications(paths);
    const batches = new Map<string, OptimisticRuleNotificationV1[]>();
    const deliveries: OptimisticRuleNotificationV1[] = [];
    for (const record of records) {
      if (record.status !== "pending") continue;
      if (record.deliveryPrepared) {
        deliveries.push(record);
        continue;
      }
      const key = JSON.stringify([record.workspaceId, record.batchId, record.targetSession]);
      const batch = batches.get(key) ?? [];
      batch.push(record);
      batches.set(key, batch);
    }
    for (const batch of batches.values()) {
      batch.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.notificationId.localeCompare(b.notificationId));
      const head = batch[0];
      const recentIntros = recentNotificationIntros(records, head.targetSession);
      let sources: OptimisticRuleNotificationV1[] = [];
      let items: OptimisticRuleNotificationV1["items"] = [];
      let messageText = "";
      const persist = () => {
        const first = sources[0];
        const sourceNotificationIds = sources.map((record) => record.notificationId);
        const delivery: OptimisticRuleNotificationV1 = sources.length === 1
          ? { ...first, deliveryPrepared: true }
          : {
            ...first,
            notificationId: deterministicUuid(`rule-notification-delivery:${sourceNotificationIds.join(":")}`),
            sourceNotificationIds,
            deliveryPrepared: true,
            items,
            messageText,
          };
        // One atomic write freezes numbering and supersedes the source notices for delivery.
        atomicWriteJson(join(paths.notifications, `${safeId(delivery.notificationId, "notificationId")}.json`), delivery);
        deliveries.push(delivery);
      };
      for (const source of batch) {
        const sourceItems = source.items.map((item) => ({ ...item, operationId: item.operationId ?? source.operationId }));
        const nextItems = [...items, ...sourceItems]
          .map((item, index) => ({ ...item, number: index + 1 }));
        const nextMessage = notificationText(nextItems, head.targetSession, head.planId, recentIntros);
        if (sources.length && nextMessage.length > TELEGRAM_MESSAGE_LIMIT) {
          persist();
          sources = [];
          items = [];
        }
        sources.push(source);
        if (sources.length === 1) {
          items = sourceItems;
          messageText = source.messageText;
        } else {
          items = nextItems;
          messageText = nextMessage;
        }
      }
      persist();
    }
    return deliveries.sort((a, b) => a.notificationId.localeCompare(b.notificationId));
  });
}

export function acknowledgeRuleActivationNotification(options: {
  workspace: string;
  notificationId: string;
  messageId: string;
  now?: string;
}): OptimisticRuleNotificationV1 {
  const paths = storePaths(options.workspace);
  const notificationId = safeId(options.notificationId, "notificationId");
  const messageId = normalizeText(options.messageId, 300, "messageId");
  const now = options.now || new Date().toISOString();
  return withStoreLock(paths.workspace, () => {
    const current = readRuleActivationNotifications(paths).find((record) => record.notificationId === notificationId);
    if (!current) throw new AdaptationStoreError("not_found", "notification not found");
    const path = join(paths.notifications, `${notificationId}.json`);
    if (current.status !== "pending") {
      if (current.messageId === messageId) return current;
      throw new AdaptationStoreError("operation_conflict", "notification already acknowledged with another message");
    }
    const next: OptimisticRuleNotificationV1 = { ...current, status: "delivered", messageId, deliveredAt: now, updatedAt: now };
    atomicWriteJson(path, next);
    return next;
  });
}

export function suspendRulesFromNotification(options: {
  workspace: string;
  stateRoot: string;
  replyMessageId?: string | null;
  notificationId?: string | null;
  itemNumbers: number[];
  now?: string;
}): { notification: OptimisticRuleNotificationV1; suspendedRuleIds: string[] } {
  const paths = storePaths(options.workspace);
  workspaceConfig(paths.workspace, options.stateRoot);
  const now = options.now || new Date().toISOString();
  const numbers = [...new Set(options.itemNumbers)].sort((a, b) => a - b);
  if (!numbers.length || numbers.some((number) => !Number.isInteger(number) || number < 1)) throw new AdaptationStoreError("invalid_input", "itemNumbers must contain positive integers");
  return withStoreLock(paths.workspace, () => {
    const records = readRuleActivationNotifications(paths);
    const matches = records.filter((record) => options.notificationId
      ? record.notificationId === options.notificationId
      : Boolean(options.replyMessageId && record.messageId === options.replyMessageId));
    if (matches.length !== 1) throw new AdaptationStoreError(matches.length ? "ambiguous_projection" : "not_found", "notification reference did not resolve uniquely");
    const record = matches[0];
    const path = join(paths.notifications, `${safeId(record.notificationId, "notificationId")}.json`);
    const selected = numbers.map((number) => {
      const item = record.items.find((entry) => entry.number === number);
      if (!item) throw new AdaptationStoreError("invalid_input", `notification has no item ${number}`);
      return item;
    });
    const suspendedRuleIds: string[] = [];
    for (const item of selected) {
      const rulePath = join(paths.rules, `${safeId(item.ruleId, "ruleId")}.json`);
      if (!existsSync(rulePath)) throw new AdaptationStoreError("not_found", `rule not found: ${item.ruleId}`);
      const rule = readJson(rulePath);
      if (rule.status === "active") {
        const next: JsonObject = {
          ...rule,
          status: "suspended",
          decision: { action: "suspend_rule", runId: rule.decision.runId, actionId: rule.decision.actionId, reason: `reverted from notification ${record.notificationId} item ${item.number}`, decidedAt: now },
          revision: rule.revision + 1,
        };
        next.contentDigest = contentDigestForRule(next);
        atomicWriteJson(rulePath, next);
        writeAudit(paths, { workspaceId: rule.workspaceId, type: "rule_transition", artifactRef: `rules/${rule.id}.json`, from: "active", to: "suspended", revision: next.revision, operationId: item.operationId ?? record.operationId, actionId: rule.decision.actionId, createdAt: now });
        suspendedRuleIds.push(rule.id);
      } else if (rule.status !== "suspended") {
        throw new AdaptationStoreError("invalid_transition", `rule ${rule.id} cannot be suspended from ${rule.status}`);
      }
    }
    const items = record.items.map((item) => selected.some((selectedItem) => selectedItem.number === item.number) ? { ...item, status: "suspended" as const } : item);
    const activeCount = items.filter((item) => item.status === "active").length;
    const notification: OptimisticRuleNotificationV1 = { ...record, items, status: activeCount ? "partially_reverted" : "reverted", updatedAt: now };
    atomicWriteJson(path, notification);
    return { notification, suspendedRuleIds };
  });
}

type RuleRef = { id: string; revision: number; contentDigest: string };

// Operator-only path, separate from automatic low-risk transitions.
export function manageReviewedRule(options: {
  workspace: string; stateRoot: string; actorContext: TrustedActorContext;
  action: "apply" | "suspend"; target: RuleRef; reviewId?: string;
  replacing?: RuleRef[]; reason: string; dryRun?: boolean;
}) {
  const paths = storePaths(options.workspace);
  return withPathsLock(paths, () => {
    const cfg = workspaceConfig(paths.workspace, options.stateRoot);
    const workspaceId = cfg.workspaceId;
    const registry = loadActorRegistry(cfg.actorRegistryPath);
    const now = new Date().toISOString();
    const reason = normalizeText(options.reason, 2000, "reason");
    const apply = options.action === "apply";
    if ((!apply && options.action !== "suspend") || options.actorContext?.contextKind !== "direct"
        || (apply && cfg.mode !== "active")) throw new Error("invalid operator context or mode");
    const refs = options.replacing ?? [];
    const ids = refs.map(ref => ref.id);
    if ((!apply && ids.length) || new Set([...ids, options.target.id]).size !== ids.length + 1)
      throw new Error("invalid replacement set");
    const operationId = hash(JSON.stringify([options.action, options.target, refs, options.reviewId, reason]));
    const read = (ref: RuleRef) => {
      const rule = readJson(join(paths.rules, safeId(ref.id, "ruleId") + ".json"));
      if (rule.workspaceId !== workspaceId || rule.id !== ref.id || rule.scope.level === "company"
          || rule.contentDigest !== ref.contentDigest || contentDigestForRule(rule) !== ref.contentDigest)
        throw new Error("rule identity or digest mismatch");
      assertScopeOwned(paths, workspaceId, rule.scope);
      const auth = authorizeAdaptationAction({ registry, actorContext: options.actorContext,
        workspaceId, scope: rule.scope, action: "rule:manage", risk: rule.risk, sourceType: "message" });
      if (auth.status !== "authorized") throw new Error("operator not authorized");
      return { rule, auth, ref };
    };
    const target = read(options.target);
    const rule = target.rule;
    const previous = refs.map(read);
    const sameScope = (s: JsonObject) => s.level === rule.scope.level && s.subject === rule.scope.subject;
    if (previous.some(item => !sameScope(item.rule.scope))) throw new Error("replacement scope mismatch");
    const actionId = operationId;
    const changes = [target, ...previous].map(({ rule: current, ref, auth }, index) => {
      const status = index ? "superseded" : apply ? "active" : "suspended";
      if (current.revision === ref.revision + 1 && current.status === status && current.decision.actionId === actionId)
        return null;
      if (current.revision !== ref.revision || current.status !== (!index && apply ? "proposed" : "active"))
        throw new Error("stale rule revision or status");
      const next = { ...current, status, revision: current.revision + 1,
        supersededBy: index ? rule.id : null,
        activatedAt: status === "active" ? now : current.activatedAt,
        reviewDueAt: null, decision: { action: index ? "supersede_rule" : apply ? "activate_rule" : "suspend_rule",
          runId: current.decision.runId, actionId, reason, decidedAt: now } };
      return { next, current, auth };
    });
    if (apply) {
      const review = readJson(join(paths.reviews, safeId(options.reviewId!, "reviewId") + ".json"));
      const proof = readdirSync(paths.audit).filter(name => name.endsWith(".json"))
        .some(name => {
          const a = readJson(join(paths.audit, name));
          return a.workspaceId === workspaceId && a.type === "rule_proposed" && a.reviewId === review.reviewId
            && a.artifactRef === "rules/" + rule.id + ".json" && a.artifactDigest === rule.contentDigest;
        });
      if (!proof || review.workspaceId !== workspaceId || review.reviewId !== options.reviewId
          || review.status !== "approved" || review.decision?.result !== "approved"
          || review.decision.principalId !== target.auth.principalId || !sameScope(review.requestedScope)
          || review.risk !== rule.risk || review.runId !== rule.decision.runId
          || (changes[0] && review.actionId !== rule.decision.actionId)
          || !(Date.parse(review.expiresAt) > Date.parse(now))) throw new Error("missing or mismatched approval");
      const check = preflightRuleActivation({ workspace: paths.workspace, stateRoot: options.stateRoot,
        workspaceId, candidateRule: rule, replacing: ids, now });
      if (check.reviewRequired || !check.resolution.rules.some(e => e.ruleId === rule.id))
        throw new Error("activation preflight: " + check.reason);
    }
    // Activate first; same request resumes a partially persisted multi-rule transition.
    for (const change of changes) {
      if (!change || options.dryRun) continue;
      const { next, current, auth } = change;
      const artifactRef = "rules/" + current.id + ".json";
      writeAudit(paths, { workspaceId, type: "rule_transition", artifactRef, operationId, actionId,
        reviewId: options.reviewId ?? null, principalId: auth.principalId, grantId: auth.grantId,
        from: current.status, to: next.status, revision: next.revision, createdAt: now });
      atomicWriteJson(join(paths.root, artifactRef), next);
    }
    return { operationId, dryRun: !!options.dryRun, changes: changes.filter(Boolean).length };
  });
}

// An explicit operator reply is a new decision, never an elevation by the evaluator.
export function changeNotificationScope(options: {
  workspace: string; stateRoot: string; actorContext: TrustedActorContext;
  targetSession: string; replyMessageId: string; itemNumber: number;
  destination: "original" | "workspace" | "group"; messageId: string;
}) {
  const paths = storePaths(options.workspace);
  return withPathsLock(paths, () => {
    const cfg = workspaceConfig(paths.workspace, options.stateRoot);
    const actor = options.actorContext;
    const topic = /^telegram-group-(-[1-9]\d*)-topic-[1-9]\d*$/.exec(options.targetSession);
    if (cfg.mode !== "active" || !actor.trusted || actor.channel !== "telegram"
        || !/^[1-9]\d*$/.test(actor.actorId)
        || (topic ? actor.contextKind !== "topic" : actor.contextKind !== "direct"
          || options.targetSession !== "telegram-direct-" + actor.actorId)
        || ![options.messageId, options.replyMessageId].every(i => /^[1-9]\d*$/.test(i))
        || BigInt(options.messageId) <= BigInt(options.replyMessageId)
        || !["original", "workspace", "group"].includes(options.destination)
        || (!topic && options.destination === "group")) throw new Error("invalid scope request");
    const records = readRuleActivationNotifications(paths).filter(r => r.workspaceId === cfg.workspaceId
      && r.targetSession === options.targetSession && r.messageId === options.replyMessageId
      && ["delivered", "partially_reverted"].includes(r.status));
    const item = records.length === 1 && records[0].items.find(i => i.number === options.itemNumber);
    if (!item || item.status !== "active" || !item.originalScope) throw new Error("no matching notice");
    if (topic) {
      const bound = cfg.config.oll.candidateScopeRegistry?.sourceAuthorities?.daily?.[options.targetSession];
      if (item.originalScope.level !== "domain" || bound?.level !== "domain"
          || item.originalScope.subject !== bound.subject) throw new Error("wrong topic");
      assertScopeOwned(paths, cfg.workspaceId, item.originalScope);
    } else if (item.originalScope.level !== "person"
        || !["telegram:" + actor.actorId, "telegram:user:" + actor.actorId].includes(item.originalScope.subject))
      throw new Error("no matching private rule");
    const path = join(paths.rules, safeId(item.ruleId, "ruleId") + ".json");
    const rule = readJson(path);
    const last = rule.scopeReply;
    if (rule.workspaceId !== cfg.workspaceId || rule.id !== item.ruleId || rule.rule !== item.ruleText
        || rule.status !== "active" || rule.supersededBy || rule.contentDigest !== contentDigestForRule(rule)
        || (last ? last.notificationId !== records[0].notificationId || last.revision !== rule.revision
          || BigInt(last.messageId) > BigInt(options.messageId) : item.ruleRevision !== rule.revision))
      throw new Error("stale rule");
    const scope = options.destination === "original" ? scopeForRule(item.originalScope)
      : options.destination === "group" ? { level: "group" as const, subject: topic![1] }
      : { level: "workspace" as const, subject: cfg.workspaceId };
    // A group move requires the stronger workspace permission, never a topic grant alone.
    const authority = (s: AdaptationScope | {level:"group";subject:string}): AdaptationScope =>
      s.level === "group" ? {level:"workspace",subject:cfg.workspaceId} : s;
    const risk = classifyAdaptationRisk({ scope: authority(scope), statement: rule.rule, expectedBehavior: rule.expectedImprovement }).risk;
    if (risk === "high" || rule.risk === "high") throw new Error("separate review required");
    const registry = loadActorRegistry(cfg.actorRegistryPath);
    const check = (target: AdaptationScope, action: "rule:manage" | "rule:approve") => {
      const auth = authorizeAdaptationAction({ registry, actorContext: actor, workspaceId: cfg.workspaceId,
        scope: target, action, risk: "medium", sourceType: "message" });
      if (auth.status !== "authorized") throw new Error("operator not authorized");
      return auth;
    };
    check(authority(rule.scope), "rule:manage");
    const auth = check(authority(scope), "rule:approve");
    check(authority(scope), "rule:manage");
    if (scope.level !== item.originalScope.level && /^В домене\s/iu.test(rule.rule))
      throw new Error("domain-specific wording requires review");
    if (last?.messageId === options.messageId) {
      if (rule.scope.level !== scope.level) throw new Error("conflicting replay");
      return { changed: false, level: scope.level };
    }
    const revision = rule.revision + 1;
    const now = new Date().toISOString();
    const next: JsonObject = { ...rule, scope, revision, risk, scopeReply: {
      notificationId: records[0].notificationId, messageId: options.messageId, revision } };
    next.contentDigest = contentDigestForRule(next);
    const preflight = preflightRuleActivation({ workspace: paths.workspace, stateRoot: options.stateRoot,
      workspaceId: cfg.workspaceId, candidateRule: next, replacing: [rule.id], now });
    if (preflight.reviewRequired || !preflight.resolution.rules.some(r => r.ruleId === rule.id)
      || preflight.resolution.rules.some(r => r.ruleId !== rule.id && r.rule === rule.rule))
      throw new Error("scope conflict or duplicate");
    const operationId = hash(JSON.stringify([records[0].notificationId, rule.id, options.messageId, scope, revision]));
    writeAudit(paths, { workspaceId: cfg.workspaceId, type: "rule_scope_changed", operationId,
      artifactRef: "rules/" + rule.id + ".json", principalId: auth.principalId, grantId: auth.grantId,
      from: rule.scope, to: scope, revision, createdAt: now });
    atomicWriteJson(path, next);
    const saved = readJson(path);
    if (saved.revision !== revision || saved.contentDigest !== next.contentDigest
      || contentDigestForRule(saved) !== next.contentDigest) throw new Error("scope readback failed");
    return { changed: true, level: scope.level };
  });
}
