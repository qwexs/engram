import { isProfileSession, readSessionDomains } from "../domain-sessions.ts";
import { assertMainPeers, isMainPeer, assertPeerDomains, PEER_PROJECTION_SCHEMA, validPeerBinding } from "./peer-bindings.ts";
import { assertGroupDomainRegistry, isGroupProjectionSchema, validGroupDirectBinding, validV5GroupBinding, type GroupDirectDomainBinding } from "./group-bindings.ts";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import { assertTopicDomainRegistry, validTopicBinding, type TopicDomainBinding } from "./topic-bindings.ts";

export const MEMORY_OBSERVATION_PROJECTION_SCHEMA = "engram.memory-observation-rollout.v1" as const;
export const MEMORY_OBSERVATION_PROJECTION_SCHEMA_V2 = "engram.memory-observation-rollout.v2" as const;
export const MEMORY_OBSERVATION_PROJECTION_SCHEMA_V3 = "engram.memory-observation-rollout.v3" as const;

export const MEMORY_OBSERVATION_PROJECTION_SCHEMA_V4 = "engram.memory-observation-rollout.v4" as const;

export const MEMORY_OBSERVATION_PROJECTION_SCHEMA_V5 = "engram.memory-observation-rollout.v5" as const;

export const MEMORY_OBSERVATION_PROJECTION_SCHEMA_V6 = "engram.memory-observation-rollout.v6" as const;

export const PROJECT_SESSIONS_SCHEMA = "engram.memory-observation-rollout.v8" as const;

export function assertProjectWorkspace(entries: any, workspace: string, workspaceId: string): void {
  const agent = Array.isArray(entries) ? entries.find(row => row.id === workspaceId) : entries?.[workspaceId];
  if (!agent?.workspace || realpathSync(agent.workspace) !== realpathSync(workspace)) {
    throw new Error("project agent workspace mismatch");
  }
}

export const MAX_WORKER_BINDINGS = 20;

// Runtime-only index. Never persist profile keys in the rollout marker or
// schedule one startup wake for every historical employee chat.
const profileSessions = Symbol("profileSessions");

function projectBinding(workspaceId: string, name: string, runtimeSessionKey: string): MemoryObservationBindingV1 {
  return { runtimeSessionKey, scopeClass: "project", scopeId: `domain:${workspaceId}:${name}`,
    requireOwner: false, allowedChannels: ["openclaw"] };
}

export function projectSessionIndex(workspace: string, workspaceId: string, names: string[]) {
  if (!Array.isArray(names) || !names.length || names.some(name => typeof name !== "string")
    || new Set(names).size !== names.length || workspaceId === "main") {
    throw new Error("expected distinct project domains outside main");
  }
  const registry = readSessionDomains(workspace, workspaceId);
  const bindings: MemoryObservationBindingV1[] = [];
  const profiles = new Map<string, { id: string; keys: string[]; routeRef: string }>();
  for (const name of names) {
    const domain = registry.domain(name);
    if (!domain) continue;
    if (domain.gatewayProfileId) {
      if (!domain.keys.every(key => isProfileSession(key, workspaceId))) throw new Error("invalid personal session key");
      profiles.set(name, { id: domain.gatewayProfileId, keys: domain.keys, routeRef: domain.routeRef });
    } else {
      for (const key of domain.keys) bindings.push(projectBinding(workspaceId, name, key));
    }
  }
  if (bindings.length > MAX_WORKER_BINDINGS) throw new Error("project exceeds the Worker limit of 20 exact bindings");
  bindings.sort((a, b) => a.runtimeSessionKey.localeCompare(b.runtimeSessionKey));
  function lookup(key: string) {
    const name = registry.owners.get(key);
    const profile = name && profiles.get(name);
    return profile ? { ...projectBinding(workspaceId, name, key), gatewayProfileId: profile.id,
      routeRef: profile.routeRef } : null;
  }
  return { bindings, profiles, lookup };
}

export type MemoryObservationQmdBindingV1 = {
  collection: string;
};

export type MemoryObservationQmdResolverV1 = {
  resolver: "exact-session-registry";
  manifestPath: string;
  workspaceRegistryDigest: `sha256:${string}`;
};

export type MemoryObservationBindingV1 = {
  runtimeSessionKey: string;
  gatewayProfileId?: string;
  routeRef?: string;
  scopeClass: "self" | "managers" | "company" | "project";
  scopeId: string;
  requireOwner: boolean;
  topicDomain?: TopicDomainBinding;
  groupDomain?: GroupDirectDomainBinding;
  allowedChannels: ("telegram" | "openclaw")[];
};

export type MemoryObservationProjectionV1 = {
  schema: typeof MEMORY_OBSERVATION_PROJECTION_SCHEMA
    | typeof MEMORY_OBSERVATION_PROJECTION_SCHEMA_V2
    | typeof MEMORY_OBSERVATION_PROJECTION_SCHEMA_V3
    | typeof MEMORY_OBSERVATION_PROJECTION_SCHEMA_V4
    | typeof MEMORY_OBSERVATION_PROJECTION_SCHEMA_V5
    | typeof MEMORY_OBSERVATION_PROJECTION_SCHEMA_V6
    | typeof PROJECT_SESSIONS_SCHEMA
    | typeof PEER_PROJECTION_SCHEMA;
  workspaceId: string;
  enabled: boolean;
  mode: "shadow" | "canary";
  // v8 persists only the approved domains. Exact bindings live for one read.
  sessionDomains?: string[];
  [profileSessions]?: ReturnType<typeof projectSessionIndex>;
  bindings: MemoryObservationBindingV1[];
  pluginDigest: `sha256:${string}`;
  inference: {
    provider: string;
    model: string;
    evaluateAfter: string;
  };
  evaluation?: {
    mode: "immediate" | "batch-cron";
    policyDigest: `sha256:${string}`;
    batch?: {
      sourcePolicyDigest: `sha256:${string}`;
      inactivityGapSeconds: number;
      maxTurns: number;
      maxEvidenceBytes: number;
      maxAgeSeconds: number;
      maxInferenceCallsPerRun: 1;
      schedulerId: string;
    };
  };
  limits: {
    evidenceTtlHours: number;
    maxJobs: number;
    maxBytes: number;
    maxQueueAgeHours: number;
    maxAttempts: number;
    claimTtlSeconds: number;
    maxInferenceCalls: 0 | 1;
  };
  consumers?: {
    dailyNote: {
      mode: "canary";
      applyAfter: string;
      timezone: string;
      allowedObservationClasses: ["episodic.event"] | ["episodic.event", "episodic.decision"];
      maxAppliesPerWake: 1;
      qmdBinding?: MemoryObservationQmdBindingV1 | MemoryObservationQmdResolverV1;
    };
  };
  captureOwnership?: {
    owner: "observer";
    effectiveAfter: string;
    foregroundDailyNoteCapture: "disabled";
  };
  approvedBy: string;
  approvedAt: string;
  disabledBy?: string;
  disabledAt?: string;
};

export class MemoryObservationProjectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemoryObservationProjectionError";
  }
}

const DIGEST_RE = /^sha256:[a-f0-9]{64}$/;

function token(value: unknown, max = 2_048): value is string {
  return typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= max;
}

function instant(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function integer(value: unknown, min: number, max: number): value is number {
  return Number.isInteger(value) && Number(value) >= min && Number(value) <= max;
}

export function validMainFamilyBinding(binding: MemoryObservationBindingV1): boolean {
  return binding.runtimeSessionKey === "agent:main:*" && binding.scopeClass === "self"
    && binding.scopeId === "workspace:main" && binding.requireOwner === true
    && !binding.topicDomain && !binding.groupDomain && binding.allowedChannels?.length === 2
    && binding.allowedChannels.includes("telegram") && binding.allowedChannels.includes("openclaw");
}

export function validExactMainBinding(binding: MemoryObservationBindingV1): boolean {
  return binding.runtimeSessionKey === "agent:main:main" && binding.scopeClass === "self"
    && binding.requireOwner === true && !binding.topicDomain && !binding.groupDomain;
}

function validBinding(
  value: unknown,
  schema: MemoryObservationProjectionV1["schema"],
): value is MemoryObservationBindingV1 {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const binding = value as MemoryObservationBindingV1;
  const exactSession = token(binding.runtimeSessionKey)
    && /^agent:[A-Za-z0-9._-]+:.+$/.test(binding.runtimeSessionKey)
    && !binding.runtimeSessionKey.includes("*");
  const agentFamily = (schema === MEMORY_OBSERVATION_PROJECTION_SCHEMA_V3 || schema === MEMORY_OBSERVATION_PROJECTION_SCHEMA_V6)
    && /^agent:[A-Za-z0-9._-]+:\*$/.test(binding.runtimeSessionKey);
  return (exactSession || agentFamily)
    && (schema === PEER_PROJECTION_SCHEMA ? validPeerBinding(binding)
      : schema === MEMORY_OBSERVATION_PROJECTION_SCHEMA_V6 ? (validMainFamilyBinding(binding) || validExactMainBinding(binding) || isMainPeer(binding)
        || validTopicBinding(binding, "main") && binding.groupDomain === undefined
        || binding.scopeClass === "project" && validGroupDirectBinding(binding, "main"))
      : schema === MEMORY_OBSERVATION_PROJECTION_SCHEMA_V5 ? validV5GroupBinding(binding)
      : schema === MEMORY_OBSERVATION_PROJECTION_SCHEMA_V4 ? validTopicBinding(binding) && binding.groupDomain === undefined
      : binding.topicDomain === undefined && binding.groupDomain === undefined)
    && ["self", "managers", "company", "project"].includes(binding.scopeClass)
    && token(binding.scopeId, 512)
    && typeof binding.requireOwner === "boolean"
    && Array.isArray(binding.allowedChannels)
    && binding.allowedChannels.length >= 1
    && binding.allowedChannels.length <= 2
    && binding.allowedChannels.every((channel) => channel === "telegram" || channel === "openclaw")
    && new Set(binding.allowedChannels).size === binding.allowedChannels.length;
}

function validDailyNoteCanary(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const dailyNote = value as NonNullable<MemoryObservationProjectionV1["consumers"]>["dailyNote"];
  return dailyNote.mode === "canary"
    && instant(dailyNote.applyAfter)
    && token(dailyNote.timezone, 100)
    && Array.isArray(dailyNote.allowedObservationClasses)
    && (dailyNote.allowedObservationClasses.length === 1
      ? dailyNote.allowedObservationClasses[0] === "episodic.event"
      : dailyNote.allowedObservationClasses.length === 2
        && dailyNote.allowedObservationClasses[0] === "episodic.event"
        && dailyNote.allowedObservationClasses[1] === "episodic.decision")
    && dailyNote.maxAppliesPerWake === 1
    && (dailyNote.qmdBinding === undefined || validQmdBinding(dailyNote.qmdBinding));
}

function validQmdBinding(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const binding = value as Partial<MemoryObservationQmdBindingV1 & MemoryObservationQmdResolverV1>;
  const keys = Object.keys(binding).sort();
  if (keys.length === 1 && keys[0] === "collection") return token(binding.collection, 300);
  return keys.length === 3
    && keys[0] === "manifestPath"
    && keys[1] === "resolver"
    && keys[2] === "workspaceRegistryDigest"
    && binding.resolver === "exact-session-registry"
    && typeof binding.manifestPath === "string"
    && binding.manifestPath.trim() === binding.manifestPath
    && isAbsolute(binding.manifestPath)
    && DIGEST_RE.test(binding.workspaceRegistryDigest ?? "");
}

function validCaptureOwnership(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const ownership = value as NonNullable<MemoryObservationProjectionV1["captureOwnership"]>;
  return ownership.owner === "observer"
    && instant(ownership.effectiveAfter)
    && ownership.foregroundDailyNoteCapture === "disabled";
}

function validEvaluation(value: unknown, schema: MemoryObservationProjectionV1["schema"]): boolean {
  if (schema === MEMORY_OBSERVATION_PROJECTION_SCHEMA) return value === undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const evaluation = value as NonNullable<MemoryObservationProjectionV1["evaluation"]>;
  if ((evaluation.mode !== "immediate" && evaluation.mode !== "batch-cron")
    || !DIGEST_RE.test(evaluation.policyDigest)) return false;
  if (evaluation.mode === "immediate") return evaluation.batch === undefined;
  const batch = evaluation.batch;
  return Boolean(batch
    && DIGEST_RE.test(batch.sourcePolicyDigest)
    && integer(batch.inactivityGapSeconds, 1, 3_600)
    && integer(batch.maxTurns, 2, 100)
    && integer(batch.maxEvidenceBytes, 1_024, 1_073_741_824)
    && integer(batch.maxAgeSeconds, batch.inactivityGapSeconds, 86_400)
    && batch.maxInferenceCallsPerRun === 1
    && token(batch.schedulerId, 300));
}

export function storedProjection(projection: MemoryObservationProjectionV1): MemoryObservationProjectionV1 {
  return projection.schema === PROJECT_SESSIONS_SCHEMA ? { ...projection, bindings: [] } : projection;
}

export function memoryObservationProjectionPath(workspace: string): string {
  return join(resolve(workspace), "memory-state", "memory-observation", "projection.json");
}

export function resolveMemoryObservationProjection(options: {
  workspace: string;
  workspaceId: string;
  expectedPluginDigest?: `sha256:${string}`;
}): MemoryObservationProjectionV1 {
  const path = memoryObservationProjectionPath(options.workspace);
  if (!existsSync(path)) throw new MemoryObservationProjectionError("memory observation has no local projection");
  let value: unknown;
  try { value = JSON.parse(readFileSync(path, "utf8")); }
  catch { throw new MemoryObservationProjectionError("memory observation projection is unreadable"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new MemoryObservationProjectionError("memory observation projection is invalid");
  }
  const projection = value as MemoryObservationProjectionV1;
  if (projection.schema === PROJECT_SESSIONS_SCHEMA) {
    if (!Array.isArray(projection.bindings) || projection.bindings.length || !projection.sessionDomains) {
      throw new MemoryObservationProjectionError("project sessions require domain selectors only");
    }
    try {
      const index = projectSessionIndex(options.workspace, options.workspaceId, projection.sessionDomains);
      projection.bindings = index.bindings;
      if (index.profiles.size) Object.defineProperty(projection, profileSessions, { value: index });
    }
    catch (error) { throw new MemoryObservationProjectionError(`project domain validation failed: ${String(error)}`); }
  }
  const limits = projection.limits;
  const inference = projection.inference;
  if (![MEMORY_OBSERVATION_PROJECTION_SCHEMA, MEMORY_OBSERVATION_PROJECTION_SCHEMA_V2, MEMORY_OBSERVATION_PROJECTION_SCHEMA_V3, MEMORY_OBSERVATION_PROJECTION_SCHEMA_V4, MEMORY_OBSERVATION_PROJECTION_SCHEMA_V5, MEMORY_OBSERVATION_PROJECTION_SCHEMA_V6, PEER_PROJECTION_SCHEMA, PROJECT_SESSIONS_SCHEMA].includes(projection.schema as any)
    || projection.workspaceId !== options.workspaceId
    || projection.enabled !== true
    || !["shadow", "canary"].includes(projection.mode)
    || !Array.isArray(projection.bindings)
    || (projection.schema !== PROJECT_SESSIONS_SCHEMA && projection.bindings.length < 1)
    || projection.bindings.length > MAX_WORKER_BINDINGS
    || projection.bindings.some((binding) => !validBinding(binding, projection.schema))
    || new Set(projection.bindings.map((binding) => binding.runtimeSessionKey)).size !== projection.bindings.length
    || !DIGEST_RE.test(projection.pluginDigest)
    || !inference
    || !token(inference.provider, 100)
    || !token(inference.model, 300)
    || !inference.model.startsWith(`${inference.provider}/`)
    || !instant(inference.evaluateAfter)
    || !validEvaluation(projection.evaluation, projection.schema)
    || !limits
    || !integer(limits.evidenceTtlHours, 1, 72)
    || !integer(limits.maxJobs, 1, 100_000)
    || !integer(limits.maxBytes, 1_024, 1_073_741_824)
    || !integer(limits.maxQueueAgeHours, 1, 720)
    || !integer(limits.maxAttempts, 1, 5)
    || !integer(limits.claimTtlSeconds, 1, 3_600)
    || !integer(limits.maxInferenceCalls, 0, 1)
    || !token(projection.approvedBy, 300)
    || !instant(projection.approvedAt)
    || (projection.mode === "shadow" && projection.consumers !== undefined)
    || (projection.mode === "shadow" && projection.captureOwnership !== undefined)
    || (projection.evaluation?.mode === "batch-cron" && limits.maxInferenceCalls !== 1)
    || (projection.bindings.some((binding) => binding.runtimeSessionKey.endsWith(":*"))
      && (projection.consumers?.dailyNote.qmdBinding === undefined
        || "collection" in projection.consumers.dailyNote.qmdBinding))
    || (projection.mode === "canary"
      && (!projection.consumers
        || (!supportsExactBindingSet(projection.schema) && projection.bindings.length !== 1)
        || Object.keys(projection.consumers).length !== 1
        || !validDailyNoteCanary(projection.consumers.dailyNote)
        || (projection.captureOwnership !== undefined
          && (!validCaptureOwnership(projection.captureOwnership)
            || projection.captureOwnership.effectiveAfter !== projection.consumers.dailyNote.applyAfter
            || projection.consumers.dailyNote.allowedObservationClasses.length !== 2))))) {
    throw new MemoryObservationProjectionError("memory observation projection is invalid");
  }
  if (options.expectedPluginDigest && projection.pluginDigest !== options.expectedPluginDigest) {
    throw new MemoryObservationProjectionError("memory observation plugin digest mismatch");
  }
  if (projection.schema === PROJECT_SESSIONS_SCHEMA) {
    if (projection.workspaceId === "main" || projection.mode !== "canary" || projection.evaluation?.mode !== "batch-cron"
      || !projection.captureOwnership || !projection.consumers?.dailyNote.qmdBinding
      || !("resolver" in projection.consumers.dailyNote.qmdBinding)) {
      throw new MemoryObservationProjectionError("project sessions require batch ownership and a pinned QMD resolver");
    }
  }
  if (projection.schema === PEER_PROJECTION_SCHEMA) {
    if (projection.mode !== "canary" || projection.evaluation?.mode !== "batch-cron"
      || !projection.captureOwnership || !projection.consumers?.dailyNote.qmdBinding
      || !("resolver" in projection.consumers.dailyNote.qmdBinding)) {
      throw new MemoryObservationProjectionError("peer projection requires batch ownership and exact-session QMD resolver");
    }
    assertPeerDomains(options.workspace, options.workspaceId, projection.bindings);
  }
  if (isGroupProjectionSchema(projection.schema)) {
    if (projection.mode !== "canary" || projection.evaluation?.mode !== "batch-cron"
      || !projection.captureOwnership || !projection.consumers?.dailyNote.qmdBinding
      || !("resolver" in projection.consumers.dailyNote.qmdBinding)) {
      throw new MemoryObservationProjectionError("topic projection requires batch ownership and exact-session QMD resolver");
    }
    const groups = projection.bindings.filter(b => b.topicDomain || b.groupDomain);
    if (projection.schema === MEMORY_OBSERVATION_PROJECTION_SCHEMA_V6) {
      // Preserve v3 family + topics and v2 exact owner + direct groups separately.
      const family = projection.bindings.some(validMainFamilyBinding);
      const peers = projection.bindings.filter(isMainPeer);
      if (peers.length) assertMainPeers(options.workspace, peers);
      if (projection.workspaceId !== "main" || !groups.length || groups.length + peers.length !== projection.bindings.length - 1
        || groups.some(b => family ? !b.topicDomain : !b.groupDomain)) {
        throw new MemoryObservationProjectionError("main projection requires one retained owner and matching exact groups");
      }
    }
    try { assertGroupDomainRegistry(options.workspace, options.workspaceId, groups); }
    catch (error) { throw new MemoryObservationProjectionError(`topic registry authorization failed: ${String(error)}`); }
  }
  return projection;
}

export function memoryObservationEvaluationMode(
  projection: MemoryObservationProjectionV1,
): "immediate" | "batch-cron" {
  return projection.evaluation?.mode ?? "immediate";
}

export function supportsExactBindingSet(schema: unknown): boolean {
  return schema === PROJECT_SESSIONS_SCHEMA || schema === PEER_PROJECTION_SCHEMA || isGroupProjectionSchema(schema);
}

export function memoryObservationBinding(
  projection: MemoryObservationProjectionV1,
  runtimeSessionKey: string,
): MemoryObservationBindingV1 | null {
  if (!projection.enabled || !["shadow", "canary"].includes(projection.mode)) return null;
  if (projection.schema === PROJECT_SESSIONS_SCHEMA) {
    const personal = projection[profileSessions]?.lookup(runtimeSessionKey);
    if (personal) return personal;
  }
  // Exact authority wins independently of file order. A revoked exact route must
  // never be retried through the family selector by runtime callers.
  const exact = projection.bindings.find(candidate => candidate.runtimeSessionKey === runtimeSessionKey);
  // A missing peer, account mismatch or legacy DM key must not fall through to owner authority.
  if (!exact && projection.schema === MEMORY_OBSERVATION_PROJECTION_SCHEMA_V6
    && /^agent:main:telegram:(?:[^:]+:)?direct:/.test(runtimeSessionKey)
    && projection.bindings.some(isMainPeer)) return null;
  const binding = exact ?? ([MEMORY_OBSERVATION_PROJECTION_SCHEMA_V3, MEMORY_OBSERVATION_PROJECTION_SCHEMA_V6].includes(projection.schema as any)
      ? projection.bindings.find(candidate => candidate.runtimeSessionKey.endsWith(":*")
        && runtimeSessionKey.startsWith(candidate.runtimeSessionKey.slice(0, -1))) : null);
  return binding ? { ...binding, runtimeSessionKey } : null;
}

export function memoryObservationDailyNoteCanary(
  projection: MemoryObservationProjectionV1,
): NonNullable<MemoryObservationProjectionV1["consumers"]>["dailyNote"] | null {
  if (!projection.enabled || projection.mode !== "canary") return null;
  return projection.consumers?.dailyNote ?? null;
}

// Ownership is enabled for the entire v8 projection at one effective time.
export function profileBindingCounts(projection: MemoryObservationProjectionV1, now = new Date()) {
  const profiles = projection[profileSessions]?.profiles;
  let sessions = 0, observed = 0;
  if (profiles) for (const { keys } of profiles.values()) {
    sessions += keys.length;
    if (keys.length && memoryObservationCaptureOwner(projection, keys[0]!, now) === "observer") observed += keys.length;
  }
  return { domains: profiles?.size ?? 0, sessions, observed };
}

export function memoryObservationCaptureOwner(
  projection: MemoryObservationProjectionV1,
  runtimeSessionKey: string,
  now = new Date(),
): "observer" | "foreground" {
  const ownership = projection.captureOwnership;
  if (!projection.enabled || projection.mode !== "canary" || !ownership) return "foreground";
  if ((!supportsExactBindingSet(projection.schema) && projection.bindings.length !== 1) || !memoryObservationBinding(projection, runtimeSessionKey)) return "foreground";
  return Date.parse(ownership.effectiveAfter) <= now.getTime() ? "observer" : "foreground";
}
