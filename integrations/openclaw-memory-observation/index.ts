import { resolveObservationWorkspace } from "../../src/memory-observation/workspace-paths.ts";
import { isProfileSession } from "../../src/domain-sessions.ts";
import { confirmedProfile, confirmedTopicInput, isTopicInput } from "../profile-session.ts";
import { enrollSession } from "../../src/memory-observation/enroll-session.ts";
import { parseAccountDirectKey } from "../../src/session-key.ts";
import { isMainPeer, assertPeerHostRoutes, PEER_PROJECTION_SCHEMA } from "../../src/memory-observation/peer-bindings.ts";
import {readQualityRollout,qualityScopeEnabled} from "../../src/memory-observation/quality-rollout.ts";
import { groupDomainOf, assertGroupHostRoutes } from "../../src/memory-observation/group-bindings.ts";
import { RUNTIME_AUTHORITY, EVALUATOR_AUTHORITY, RUNTIME_REGISTRY, RUNTIME_POLICY } from "../../src/memory-observation/runtime-authority.ts";
import { assertTopicHostRoutes } from "../../src/memory-observation/topic-bindings.ts";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { definePluginEntry } from "openclaw/plugin-sdk/core";
import { readSessionTranscriptVisibleMessageDelta } from "openclaw/plugin-sdk/session-transcript-runtime";
import { CompletionMirrorFeed, CompletionFeedError, type CompletionTarget, type CompletionPage } from "../../src/memory-observation/completion-mirror-feed.ts";
import {
  resolveObservationAgentRunIdentity,
  resolveObservationMessageReceivedIdentity,
  resolveObservationMessageSentIdentity,
  resolveObservationPersistedUserIdentity,
} from "../../src/memory-observation/hook-identity.ts";
import { EpisodicShadowEvaluator } from "../../src/memory-observation/episodic-evaluator.ts";
import { AutonomousEpisodicRunner } from "../../src/memory-observation/evaluator-runner.ts";
import { assertResolvedInferenceModel } from "../../src/memory-observation/inference-boundary.ts";
import { AdmissionStore } from "../../src/memory-observation/admission-store.ts";
import { configuredMemoryAgentIds } from "../../src/memory-observation/configured-agents.ts";
import {
  buildDailyNoteCanaryPolicy,
  DailyNoteCanaryApplicator,
  type DailyNoteCanaryPolicy,
} from "../../src/memory-observation/daily-note-applicator.ts";
import { AutonomousDailyNoteCanaryRunner } from "../../src/memory-observation/daily-note-runner.ts";
import { MemoryObservationLedger, purgeMemoryObservationLifecycle } from "../../src/memory-observation/ledger.ts";
import {
  OpenClawObservationRuntimeAdapter,
  RuntimeAdapterError,
  observationRuntimeAdapterError,
  type RuntimeObservationBinding,
} from "../../src/memory-observation/runtime-adapter.ts";
import { ReplyContextStore } from "../../src/memory-observation/reply-context.ts";
import {
  memoryObservationBinding,
  memoryObservationDailyNoteCanary,
  memoryObservationEvaluationMode,
  MEMORY_OBSERVATION_PROJECTION_SCHEMA_V6, resolveMemoryObservationProjection,
  type MemoryObservationBindingV1, type MemoryObservationProjectionV1,
} from "../../src/memory-observation/projection.ts";

const ENTRY_PATH = fileURLToPath(import.meta.url);
const PLUGIN_DIGEST = `sha256:${createHash("sha256").update(readFileSync(ENTRY_PATH)).digest("hex")}` as const;

type ActiveWorkspace = {
  workspace: string;
  workspaceId: string;
  projection: MemoryObservationProjectionV1;
};

const adapters = new Map<string, OpenClawObservationRuntimeAdapter>();
const evaluatorRunners = new Map<string, AutonomousEpisodicRunner>();
const dailyNoteRunners = new Map<string, AutonomousDailyNoteCanaryRunner>();
let lifecycleTimer: ReturnType<typeof setInterval> | null = null;
let completionTimer: ReturnType<typeof setInterval> | null = null;
const completionFeeds = new Map<string, CompletionMirrorFeed>();
let generation = new AbortController();
let startWork: Promise<void> | null = null;
let completionTickWork: Promise<void> | null = null;
const completionRetries = new Map<string, { failures: number; nextAt: number }>();
const LIFECYCLE_INTERVAL_MS = 60 * 60 * 1_000;

function completionFeedFor(api: any, workspace: string, target: CompletionTarget): CompletionMirrorFeed {
  const signal = generation.signal;
  signal.throwIfAborted();
  target = {agentId: target.agentId, sessionKey: target.sessionKey, sessionId: target.sessionId};
  const key = JSON.stringify([workspace, target.agentId, target.sessionKey, target.sessionId]);
  const existing = completionFeeds.get(key); if (existing) return existing;
  const feed = new CompletionMirrorFeed({root: join(workspace, "memory-state/memory-observation/v1/completion-mirrors"), target,
    read: async request => await readSessionTranscriptVisibleMessageDelta(request) as CompletionPage,
    expire: async request => {
      if (signal.aborted) return "retry";
      const adapter = adapterFor(api, request.sessionKey);
      if (!adapter) return "retry";
      const result = adapter.completeWithoutDeliveredFinal(request);
      if (result.status === "admitted" || result.status === "duplicate") {
        api.logger.warn?.("engram-memory-observation: source admitted with unknown outcome after caught-up final deadline");
        return "done";
      }
      const checkpoint = new AdmissionStore(workspace, RUNTIME_AUTHORITY).readCheckpoint(request.candidateId as any);
      return checkpoint && ["ledger_admitted", "terminal_gap"].includes(checkpoint.stage) ? "done" : "retry";
    },
    deliver: async (request, mirror) => {
      if (signal.aborted) return "retry";
      const adapter = adapterFor(api, request.sessionKey);
      if (!adapter) return "retry";
      const result = mirror.kind === "native_run_terminal" ? adapter.completeNativeFinal(request, mirror)
        : adapter.completeMessageSent({success: true, content: mirror.text,
        sourceReply: {final: true, sourceTurnId: request.sourceTurnId, toolCallId: mirror.toolCallId}},
        {sessionKey: request.sessionKey, runId: request.runId, sessionId: request.sessionId});
      if (result.status === "admitted" || result.status === "duplicate") {
        api.logger.info?.(`engram-memory-observation: exact final admitted (${mirror.kind ?? "message_tool_delivery"})`);
        return "done";
      }
      // A crash after admission can leave a matched feed item. Confirm the
      // candidate's durable disposition rather than treating any ignore as OK.
      const checkpoint = new AdmissionStore(workspace, RUNTIME_AUTHORITY).readCheckpoint(request.candidateId as any);
      if (checkpoint?.stage === "terminal_gap") {
        api.logger.warn?.("engram-memory-observation: final accounted as terminal admission gap, not admitted");
        return "done";
      }
      if (result.status === "ignored") api.logger.warn?.("engram-memory-observation: final admission pending; retry retained");
      return checkpoint?.stage === "ledger_admitted" ? "done" : "retry";
    }});
  completionFeeds.set(key, feed); return feed;
}

function restoreCompletionFeeds(api: any): void {
  for (const workspace of configuredWorkspaces(api)) {
    const root = join(workspace, "memory-state/memory-observation/v1/completion-mirrors");
    if (!existsSync(root)) continue;
    for (const file of readdirSync(root).filter(name => /^[a-f0-9]{64}\.json$/.test(name))) {
      try {
        const target = readJson(join(root, file)).target as CompletionTarget;
        if (agentIdFromSessionKey(target.sessionKey) !== target.agentId
          || resolveObservationWorkspace(api, currentConfig(api), target.agentId) !== workspace) throw Error("scope mismatch");
        const feed = completionFeedFor(api, workspace, target);
        if (!feed.status().pending) completionFeeds.delete(JSON.stringify([workspace, target.agentId, target.sessionKey, target.sessionId]));
      } catch (error) { logCompletionFailure(api, file.slice(0, 16), "restore", error, 0); }
    }
  }
}

// Never log exception text/stack: SDK errors can contain transcript content.
function logCompletionFailure(api: any, feed: string, stage: string, error: unknown, retryMs: number): void {
  const cause = error instanceof CompletionFeedError ? error.cause : error;
  const raw = (cause as any)?.code ?? (cause instanceof Error ? cause.message : "");
  const code = typeof raw === "string" && /^[A-Z][A-Z0-9_]{1,79}$/.test(raw) ? raw : "UNCLASSIFIED";
  const errorId = createHash("sha256").update(String((cause as any)?.name ?? "") + ":" + String(raw)).digest("hex").slice(0, 16);
  api.logger.warn?.(`engram-memory-observation: completion feed retry ${JSON.stringify({feed, stage: error instanceof CompletionFeedError ? error.stage : stage, code, errorId, retryMs})}`);
}

function tickCompletionFeeds(api: any): Promise<void> {
  if (generation.signal.aborted) return Promise.resolve();
  if (completionTickWork) return completionTickWork;
  const signal = generation.signal;
  const work = (async () => {
    for (const [key, feed] of completionFeeds) {
      if (signal.aborted) return;
      if ((completionRetries.get(key)?.nextAt ?? 0) > Date.now()) continue;
      try {
        if (!feed.status().pending) { completionFeeds.delete(key); completionRetries.delete(key); continue; }
        const result = await feed.tick(signal);
        if (signal.aborted) return;
        if (result.delivered) api.logger.info?.(`engram-memory-observation: exact completion feed dispositions ${result.delivered}`);
        if (result.status === "blocked") throw new Error("COMPLETION_BLOCKED");
        const status = feed.status();
        if (status.matched) throw new Error("COMPLETION_ADMISSION_PENDING");
        completionRetries.delete(key);
        if (!status.pending) completionFeeds.delete(key);
      } catch (error) {
        if (signal.aborted) return;
        const failures = Math.min((completionRetries.get(key)?.failures ?? 0) + 1, 6);
        const retryMs = Math.min(15_000 * 2 ** (failures - 1), 300_000);
        completionRetries.set(key, { failures, nextAt: Date.now() + retryMs });
        logCompletionFailure(api, createHash("sha256").update(key).digest("hex").slice(0, 16), "state", error, retryMs);
      }
    }
  })();
  completionTickWork = work;
  const settled = () => { if (completionTickWork === work) completionTickWork = null; };
  void work.then(settled, settled);
  return work;
}

let serviceStarted = false;
function stopService(): Promise<void> {
  serviceStarted = false;
  generation.abort();
  startWork = null;
  if (completionTimer) clearInterval(completionTimer);
  completionTimer = null;
  if (lifecycleTimer) clearInterval(lifecycleTimer);
  lifecycleTimer = null;
  // Capture only this generation's drain. A subsequent start owns fresh caches.
  const drain = completionTickWork;
  completionTickWork = null;
  completionFeeds.clear();
  completionRetries.clear();
  adapters.clear();
  for (const runner of evaluatorRunners.values()) runner.stop();
  evaluatorRunners.clear();
  for (const runner of dailyNoteRunners.values()) runner.stop();
  dailyNoteRunners.clear();
  return drain ?? Promise.resolve();
}

function readJson(path: string): any { return JSON.parse(readFileSync(path, "utf8")); }

function agentIdFromSessionKey(sessionKey: string): string | null {
  return sessionKey.match(/^agent:([^:]+):/)?.[1] ?? null;
}

function currentConfig(api: any): any {
  return api.runtime.config?.current?.() ?? api.config;
}

function defaultAgentId(config: any): string {
  const entries = config?.agents?.entries;
  if (Array.isArray(entries)) return entries.find((entry) => entry?.default === true)?.id || "main";
  if (entries && typeof entries === "object") {
    return Object.entries(entries).find(([, entry]: [string, any]) => entry?.default === true)?.[0] || "main";
  }
  return "main";
}

function assertInferenceBoundary(api: any, runtimeSessionKey: string, projection: MemoryObservationProjectionV1): void {
  const config = currentConfig(api);
  const agentId = agentIdFromSessionKey(runtimeSessionKey);
  if (!agentId || agentId !== defaultAgentId(config)) {
    throw new Error("episodic evaluator is restricted to the configured default agent");
  }
  if (!projection.inference.model.startsWith(`${projection.inference.provider}/`)) {
    throw new Error("episodic evaluator projection has an invalid model/provider boundary");
  }
}

function activeWorkspace(api: any, runtimeSessionKey: string): ActiveWorkspace | null {
  const agentId = agentIdFromSessionKey(runtimeSessionKey);
  const config = currentConfig(api);
  if (!agentId || !config) return null;
  const workspace = resolveObservationWorkspace(api, config, agentId);
  if (!workspace) return null;
  let workspaceId: string;
  try { workspaceId = readJson(join(workspace, "engram.json"))?.workspace?.id; }
  catch { return null; }
  if (typeof workspaceId !== "string" || !workspaceId.trim()) return null;
  try {
    const projection = resolveMemoryObservationProjection({ workspace, workspaceId, expectedPluginDigest: PLUGIN_DIGEST });
    return memoryObservationBinding(projection, runtimeSessionKey) ? { workspace, workspaceId, projection } : null;
  } catch { return null; }
}

function classifyMissingBinding(api: any, runtimeSessionKey: string): "revoked" | "unavailable" {
  const agentId = agentIdFromSessionKey(runtimeSessionKey);
  const config = currentConfig(api);
  if (!agentId || !config) return "unavailable";
  const workspace = resolveObservationWorkspace(api, config, agentId);
  if (!workspace) return "unavailable";
  let workspaceId: string;
  try { workspaceId = readJson(join(workspace, "engram.json"))?.workspace?.id; }
  catch { return "unavailable"; }
  if (typeof workspaceId !== "string" || !workspaceId.trim()) return "unavailable";
  const projectionPath = join(workspace, "memory-state", "memory-observation", "projection.json");
  if (!existsSync(projectionPath)) return "revoked";
  let raw: any;
  try { raw = readJson(projectionPath); }
  catch { return "unavailable"; }
  if (raw?.enabled === false) return "revoked";
  try {
    const projection = resolveMemoryObservationProjection({ workspace, workspaceId, expectedPluginDigest: PLUGIN_DIGEST });
    return memoryObservationBinding(projection, runtimeSessionKey) ? "unavailable" : "revoked";
  } catch { return "unavailable"; }
}

function ledgerFor(
  active: ActiveWorkspace,
  projection: MemoryObservationProjectionV1,
  runtimeSessionKey: string,
): MemoryObservationLedger {
  return new MemoryObservationLedger({
    workspace: active.workspace,
    workspaceId: active.workspaceId,
    exactSessionKeys: [runtimeSessionKey],
    producerRegistry: RUNTIME_REGISTRY,
    authorityPolicy: RUNTIME_POLICY,
    limits: {
      evidenceTtlMs: projection.limits.evidenceTtlHours * 60 * 60 * 1_000,
      maxJobs: projection.limits.maxJobs,
      maxBytes: projection.limits.maxBytes,
      maxQueueAgeMs: projection.limits.maxQueueAgeHours * 60 * 60 * 1_000,
      maxAttempts: projection.limits.maxAttempts,
      claimTtlMs: projection.limits.claimTtlSeconds * 1_000,
      maxInferenceCalls: projection.limits.maxInferenceCalls,
    },
    evaluatorEnabled: projection.limits.maxInferenceCalls === 1,
    ...(projection.limits.maxInferenceCalls === 1
      ? { evaluationStartedAt: projection.inference.evaluateAfter }
      : {}),
  });
}

function bindingFor(api: any, active: ActiveWorkspace, runtimeSessionKey: string): RuntimeObservationBinding | null {
  let projection: MemoryObservationProjectionV1;
  try {
    projection = resolveMemoryObservationProjection({
      workspace: active.workspace,
      workspaceId: active.workspaceId,
      expectedPluginDigest: PLUGIN_DIGEST,
    });
  } catch { return null; }
  const binding = memoryObservationBinding(projection, runtimeSessionKey);
  if (!binding) return null;
  const mainPeer = projection.schema === MEMORY_OBSERVATION_PROJECTION_SCHEMA_V6 && isMainPeer(binding);
  const peerBinding = projection.schema === PEER_PROJECTION_SCHEMA || mainPeer;
  if (peerBinding) {
    try { assertPeerHostRoutes(currentConfig(api), active.workspace, active.workspaceId, [binding]); }
    catch { return null; }
  }
  if (groupDomainOf(binding)) {
    try { assertGroupHostRoutes(currentConfig(api), active.workspace, active.workspaceId, [binding]); }
    catch { return null; }
  }
  const ledger = ledgerFor(active, projection, runtimeSessionKey);
  const replyContext = new ReplyContextStore({
    workspace: active.workspace,
    workspaceId: active.workspaceId,
    exactSessionKeys: [runtimeSessionKey],
  });
  const scope = {
    workspaceId: active.workspaceId,
    runtimeSessionKey,
    scopeClass: binding.scopeClass,
    scopeId: binding.scopeId,
  } as const;
  return {
    workspaceId: active.workspaceId,
    scopeClass: binding.scopeClass,
    scopeId: binding.scopeId,
    requireOwner: binding.requireOwner,
    ...(binding.gatewayProfileId ? { expectedActorId: binding.gatewayProfileId } : {}),
    ...(mainPeer ? { expectedAccountId: parseAccountDirectKey(runtimeSessionKey)!.accountId } : {}),
    ...(peerBinding ? { expectedActorId: parseAccountDirectKey(runtimeSessionKey)!.chatId } : {}),
    ...(binding.topicDomain ? { topicDomain: binding.topicDomain } : {}),
      ...(binding.groupDomain ? { groupDomain: binding.groupDomain } : {}),
    allowedChannels: binding.allowedChannels,
    resolveReplyContext: (params) => replyContext.resolve(params),
    resolveEpisodeContext: params => {
      if(!projection.evaluation?.batch || !projection.consumers?.dailyNote)return null;
      const quality=readQualityRollout(active.workspace,{workspaceId:active.workspaceId,pluginDigest:projection.pluginDigest,
        baseEvaluationPolicyDigest:projection.evaluation.policyDigest,sourcePolicyDigest:projection.evaluation.batch.sourcePolicyDigest as any,
        applyAfter:projection.consumers.dailyNote.applyAfter});
      return qualityScopeEnabled(quality,params.scope) ? replyContext.recentCandidates(params) : null;
    },
    recordTransportLink: (params) => replyContext.record({
      scope: params.scope,
      channel: params.channel,
      transportMessageId: params.messageId,
      messageRole: params.messageRole,
      sourceTurnId: params.sourceTurnId,
      ...(params.parentMessageId ? { parentTransportMessageId: params.parentMessageId } : {}),
    }),
    admit: (source, completedAt, transport) => {
      ledger.purgeExpiredEvidence(completedAt);
      replyContext.purgeExpired(completedAt);
      const result = ledger.admit(source, completedAt);
      try {
        replyContext.record({
          scope,
          channel: transport.channel,
          transportMessageId: transport.inboundMessageId,
          messageRole: "user",
          sourceTurnId: source.sourceTurnId,
          ...(transport.parentMessageId ? { parentTransportMessageId: transport.parentMessageId } : {}),
        });
        if (transport.deliveryMessageId) {
          replyContext.record({
            scope,
            channel: transport.channel,
            transportMessageId: transport.deliveryMessageId,
            messageRole: "assistant",
            sourceTurnId: source.sourceTurnId,
            ...(transport.parentMessageId ? { parentTransportMessageId: transport.parentMessageId } : {}),
          });
        }
        if (memoryObservationEvaluationMode(projection) === "immediate"
          && projection.limits.maxInferenceCalls === 1) {
          wakeEpisodicEvaluation(api, runtimeSessionKey);
        }
      } catch {
        api.logger.warn?.("engram-memory-observation: post-admission side effect failed; durable admission retained");
      }
      return result;
    },
  };
}

function adapterFor(api: any, runtimeSessionKey: string, channelHook = false): OpenClawObservationRuntimeAdapter | null {
  if (generation.signal.aborted) return null;
  const active = activeWorkspace(api, runtimeSessionKey);
  if (!active) return null;
  if (channelHook && memoryObservationBinding(active.projection, runtimeSessionKey)?.gatewayProfileId) return null;
  return workspaceAdapter(api, active);
}

function workspaceAdapter(api: any, active: ActiveWorkspace) {
  const key = `${active.workspaceId}\0${active.workspace}`;
  let adapter = adapters.get(key);
  if (!adapter) {
    adapter = new OpenClawObservationRuntimeAdapter({
      authority: RUNTIME_AUTHORITY,
      resolveBinding: (key) => bindingFor(api, active, key),
      classifyMissingBinding: (key) => classifyMissingBinding(api, key),
      spoolRoot: join(active.workspace, "memory-state", "memory-observation", "v1", "pre-admission"),
      workspace: active.workspace,
      completionMirrorFeed: {
        enabled: api.pluginConfig?.completionMirrorCapture === true,
        register: request => completionFeedFor(api, active.workspace, request).register(request),
        hasPending: candidateId => [...completionFeeds.values()].some(feed => feed.hasPending(candidateId)),
      },
    });
    adapters.set(key, adapter);
  }
  return adapter;
}

// Dashboard turns lack channel receipts. Only after exact SDK confirmation
// normalize the persisted pair to the existing adapter's OpenClaw transport.
// The source ID is local to Engram. The host transcript is never modified.
async function completeProfileTurn(api: any, event: any, context: any, binding: MemoryObservationBindingV1) {
  try {
    const topic = groupDomainOf(binding) ? await confirmedTopicInput(api.runtime, event, context, "complete") : undefined;
    const profile = binding.gatewayProfileId ? await confirmedProfile(api.runtime, event, context, "complete") : undefined;
    const verified = topic ?? profile;
    const actorId = topic?.actorId ?? profile?.profileId;
    if (!verified?.turn || !actorId) return;
    const { message, response } = verified.turn;
    const messageId = createHash("sha256").update(verified.turn.messageId).digest("hex");
    const { sessionKey, sessionId, runId } = context;
    const active = activeWorkspace(api, sessionKey);
    if (!active || active.workspaceId !== verified.agentId || active.workspace !== verified.workspace) return;
    const live = memoryObservationBinding(active.projection, sessionKey);
    if (!live || live.scopeId !== binding.scopeId) return;
    if (topic) {
      if (groupDomainOf(live)?.domain !== groupDomainOf(binding)?.domain) return;
    } else if (!profile || live.gatewayProfileId !== profile.profileId || live.routeRef !== profile.routeRef
      || live.scopeId !== `domain:${profile.agentId}:${profile.domainName}`) return;
    if (generation.signal.aborted) return;
    const adapter = workspaceAdapter(api, active);
    const channel = "openclaw";
    const sourceId = "channel-user:v1:" + createHash("sha256")
      .update(JSON.stringify([channel, actorId, sessionKey, messageId])).digest("hex");
    const user = { ...message, idempotencyKey: sourceId,
      __openclaw: { senderIsOwner: !topic, senderId: actorId, transport: { channel, messageId } } };
    const run = { sessionKey, sessionId, runId, trigger: "user" };
    safe(api, "profile_turn", () => {
      const received = adapter.captureMessageReceived({ messageId, senderId: actorId,
        content: message.content ?? message.text, timestamp: message.timestamp }, { sessionKey, channelId: channel }, topic?.actorId);
      if (received.status === "ignored") return received;
      adapter.adoptPersistedUser({ message: user }, { sessionKey });
      adapter.attachRun({ currentUserMessageId: sourceId }, run, topic?.actorId);
      return adapter.completeAgentEnd({ success: true, runId, messages: [user, response] }, run);
    });
  } catch {
    api.logger.warn?.("engram-memory-observation: profile turn could not be verified");
  }
}

function reconcileConfiguredSpools(api: any, mode: "startup" | "periodic"): void {
  const runtimeSessionKeys = new Set<string>();
  for (const workspace of configuredWorkspaces(api)) {
    const checkpointScan = new AdmissionStore(workspace, RUNTIME_AUTHORITY).scanCheckpoints();
    for (const checkpoint of checkpointScan.records) runtimeSessionKeys.add(checkpoint.scope.runtimeSessionKey);
    if (checkpointScan.corrupt.length > 0) {
      api.logger.warn?.(`engram-memory-observation: ${checkpointScan.corrupt.length} admission checkpoint record(s) failed validation`);
    }
    const directory = join(workspace, "memory-state", "memory-observation", "v1", "pre-admission");
    if (!existsSync(directory)) continue;
    for (const name of readdirSync(directory).filter((entry) => /^[a-f0-9]{64}\.json$/.test(entry))) {
      try {
        const runtimeSessionKey = readJson(join(directory, name))?.runtimeSessionKey;
        if (typeof runtimeSessionKey === "string" && runtimeSessionKey) runtimeSessionKeys.add(runtimeSessionKey);
      } catch (error) {
        api.logger.warn?.(`engram-memory-observation: admission spool scan failed ${String(error)}`);
      }
    }
  }
  for (const runtimeSessionKey of runtimeSessionKeys) {
    try {
      const active = activeWorkspace(api, runtimeSessionKey);
      const adapter = adapterFor(api, runtimeSessionKey) ?? (active ? null : (() => {
        const agentId = agentIdFromSessionKey(runtimeSessionKey);
        const workspace = agentId ? resolveObservationWorkspace(api, currentConfig(api), agentId) : null;
        return workspace ? new OpenClawObservationRuntimeAdapter({
          authority: RUNTIME_AUTHORITY,
          resolveBinding: (key) => {
            const candidate = activeWorkspace(api, key);
            return candidate ? bindingFor(api, candidate, key) : null;
          },
          classifyMissingBinding: (key) => classifyMissingBinding(api, key),
          spoolRoot: join(workspace, "memory-state", "memory-observation", "v1", "pre-admission"),
          workspace,
        }) : null;
      })());
      if (!adapter) continue;
      const corruptSpoolCount = adapter.scanSpool().corrupt.length;
      if (corruptSpoolCount > 0) {
        api.logger.warn?.(`engram-memory-observation: ${corruptSpoolCount} admission spool record(s) failed validation`);
      }
      const completed = adapter.reconcileCompleted();
      const checkpoints = adapter.reconcileOrphanedCheckpoints(new Date(), mode);
      if (Object.values(completed).some((count) => count > 0) || Object.values(checkpoints).some((count) => count > 0)) {
        api.logger.info?.(`engram-memory-observation: admission reconciliation ${JSON.stringify({ completed, checkpoints })}`);
      }
    } catch (error) {
      api.logger.warn?.(`engram-memory-observation: admission reconciliation failed ${String(error)}`);
    }
  }
}

function runLifecycleMaintenance(api: any, mode: "startup" | "periodic"): void {
  reconcileConfiguredSpools(api, mode);
  purgeConfiguredWorkspaces(api);
}

function supportedChannel(event: any, context: any): "telegram" | "openclaw" | null {
  for (const value of [event?.channel, context?.channel, context?.messageProvider, context?.channelId]) {
    if (value === "telegram" || value === "openclaw") return value;
  }
  return null;
}

function isInternalCronWrite(event: any, context: any): boolean {
  const eventSessionKey = typeof event?.sessionKey === "string" ? event.sessionKey : null;
  const contextSessionKey = typeof context?.sessionKey === "string" ? context.sessionKey : null;
  if (eventSessionKey && contextSessionKey && eventSessionKey !== contextSessionKey) return false;
  const runtimeSessionKey = eventSessionKey ?? contextSessionKey;
  return typeof runtimeSessionKey === "string" && runtimeSessionKey.includes(":cron:");
}

function safe(api: any, stage: string, operation: () => unknown): void {
  try {
    const result = operation() as any;
    if (result?.status === "admitted") api.logger.info?.(`engram-memory-observation: admitted ${result.sourceTurnId}`);
    else api.logger.debug?.(`engram-memory-observation: ${stage} ${result?.status ?? "ignored"}`);
  } catch (error) {
    const diagnostic = observationRuntimeAdapterError(error);
    api.logger.warn?.(`engram-memory-observation: ${stage} fail-closed ${diagnostic.code}: ${diagnostic.message}`);
  }
}

function evaluatorRunnerKey(active: ActiveWorkspace, runtimeSessionKey: string): string {
  return `${active.workspaceId}\0${active.workspace}\0${runtimeSessionKey}`;
}

function currentEvaluatorState(api: any, runtimeSessionKey: string): {
  active: ActiveWorkspace;
  projection: MemoryObservationProjectionV1;
  ledger: MemoryObservationLedger;
} | null {
  const active = activeWorkspace(api, runtimeSessionKey);
  if (!active || memoryObservationEvaluationMode(active.projection) !== "immediate"
    || active.projection.limits.maxInferenceCalls !== 1) return null;
  assertInferenceBoundary(api, runtimeSessionKey, active.projection);
  return { active, projection: active.projection, ledger: ledgerFor(active, active.projection, runtimeSessionKey) };
}

function currentDailyNotePolicy(api: any, runtimeSessionKey: string): {
  active: ActiveWorkspace;
  policy: DailyNoteCanaryPolicy;
} | null {
  const active = activeWorkspace(api, runtimeSessionKey);
  if (!active) return null;
  const dailyNote = memoryObservationDailyNoteCanary(active.projection);
  const binding = memoryObservationBinding(active.projection, runtimeSessionKey);
  if (!dailyNote || !binding) return null;
  if (groupDomainOf(binding)) {
    try { assertGroupHostRoutes(currentConfig(api), active.workspace, active.workspaceId, [binding]); }
    catch { return null; }
  }
  const exactScope = {
    workspaceId: active.workspaceId,
    runtimeSessionKey,
    scopeClass: binding.scopeClass,
    scopeId: binding.scopeId,
  } as const;
  return {
    active,
    policy: buildDailyNoteCanaryPolicy({
      workspaceId: active.workspaceId,
      exactScope,
      applyAfter: dailyNote.applyAfter,
      timezone: dailyNote.timezone,
      allowedObservationClasses: dailyNote.allowedObservationClasses,
      maxAppliesPerWake: dailyNote.maxAppliesPerWake,
      ...(active.projection.evaluation?.mode === "batch-cron"
        ? { allowedBatchEvaluationPolicyDigest: active.projection.evaluation.policyDigest }
        : {}),
      ...(dailyNote.qmdBinding ? { qmdBinding: dailyNote.qmdBinding } : {}),
    }),
  };
}

function runnerFor(api: any, runtimeSessionKey: string): AutonomousEpisodicRunner | null {
  const initial = currentEvaluatorState(api, runtimeSessionKey);
  if (!initial) return null;
  const key = evaluatorRunnerKey(initial.active, runtimeSessionKey);
  let runner = evaluatorRunners.get(key);
  if (runner) return runner;
  const signal = generation.signal;
  runner = new AutonomousEpisodicRunner({
    isActive: () => {
      try { return !signal.aborted && currentEvaluatorState(api, runtimeSessionKey) !== null; }
      catch { return false; }
    },
    processOne: async () => {
      const current = currentEvaluatorState(api, runtimeSessionKey);
      if (!current) return { status: "idle" };
      const evaluator = new EpisodicShadowEvaluator({
        ledger: current.ledger,
        producer: EVALUATOR_AUTHORITY,
        leaseTtlMs: current.projection.limits.claimTtlSeconds * 1_000,
        complete: async (request) => {
          assertInferenceBoundary(api, runtimeSessionKey, current.projection);
          const result = await api.runtime.llm.complete({
            messages: [
              { role: "system", content: request.system },
              { role: "user", content: request.prompt },
            ],
            model: current.projection.inference.model,
            maxTokens: request.maxTokens,
            temperature: request.temperature,
            purpose: "engram-memory-observation-episodic-shadow",
          });
          assertResolvedInferenceModel(current.projection.inference.model, result);
          return result.text;
        },
      });
      const result = await evaluator.processOne();
      if (!signal.aborted && (result.status === "written" || result.status === "resumed")) wakeDailyNoteCanary(api, runtimeSessionKey);
      return result;
    },
    nextDueAt: () => currentEvaluatorState(api, runtimeSessionKey)?.ledger.nextEvaluationAt() ?? null,
    onResult: (result) => api.logger.info?.(`engram-memory-observation: evaluator ${result.status}`),
    onError: (error) => api.logger.warn?.(`engram-memory-observation: evaluator failed ${String(error)}`),
  });
  evaluatorRunners.set(key, runner);
  return runner;
}

function dailyNoteRunnerFor(api: any, runtimeSessionKey: string): AutonomousDailyNoteCanaryRunner | null {
  const initial = currentDailyNotePolicy(api, runtimeSessionKey);
  if (!initial) return null;
  const key = evaluatorRunnerKey(initial.active, runtimeSessionKey);
  let runner = dailyNoteRunners.get(key);
  if (runner) return runner;
  const applicator = new DailyNoteCanaryApplicator({
    workspace: initial.active.workspace,
    resolveActivePolicy: () => currentDailyNotePolicy(api, runtimeSessionKey)?.policy ?? null,
  });
  const signal = generation.signal;
  runner = new AutonomousDailyNoteCanaryRunner({
    isActive: () => !signal.aborted && currentDailyNotePolicy(api, runtimeSessionKey) !== null,
    processOne: async () => applicator.processOne(),
    nextDueAt: () => applicator.nextDueAt(),
    batchLimit: initial.policy.maxAppliesPerWake,
    onResult: (result) => api.logger.info?.(`engram-memory-observation: daily-note canary ${result.status}`),
    onError: (error) => api.logger.warn?.(`engram-memory-observation: daily-note canary failed ${String(error)}`),
  });
  dailyNoteRunners.set(key, runner);
  return runner;
}

function wakeEpisodicEvaluation(api: any, runtimeSessionKey: string): void {
  if (generation.signal.aborted) return;
  try { runnerFor(api, runtimeSessionKey)?.wake(); }
  catch (error) { api.logger.warn?.(`engram-memory-observation: evaluator boundary failed ${String(error)}`); }
}

function wakeDailyNoteCanary(api: any, runtimeSessionKey: string): void {
  if (generation.signal.aborted) return;
  try { dailyNoteRunnerFor(api, runtimeSessionKey)?.wake(); }
  catch (error) { api.logger.warn?.(`engram-memory-observation: daily-note boundary failed ${String(error)}`); }
}

function activeSessionKeys(api: any): string[] {
  const config = currentConfig(api);
  const agentIds = configuredMemoryAgentIds(config);
  const sessionKeys = new Set<string>();
  for (const agentId of agentIds) {
    const workspace = resolveObservationWorkspace(api, config, agentId);
    if (!workspace) continue;
    let workspaceId: string;
    try { workspaceId = readJson(join(workspace, "engram.json"))?.workspace?.id; }
    catch { continue; }
    if (typeof workspaceId !== "string" || !workspaceId.trim()) continue;
    try {
      const projection = resolveMemoryObservationProjection({ workspace, workspaceId, expectedPluginDigest: PLUGIN_DIGEST });
      for (const binding of projection.bindings) {
        if (!binding.runtimeSessionKey.endsWith(":*")) sessionKeys.add(binding.runtimeSessionKey);
      }
    } catch { /* disabled, stale, or unrelated workspace */ }
  }
  return [...sessionKeys];
}

function configuredWorkspaces(api: any): string[] {
  const config = currentConfig(api);
  const agentIds = configuredMemoryAgentIds(config);
  const workspaces = new Set<string>();
  for (const agentId of agentIds) {
    const workspace = resolveObservationWorkspace(api, config, agentId);
    if (workspace) workspaces.add(workspace);
  }
  return [...workspaces];
}

function purgeConfiguredWorkspaces(api: any): void {
  for (const workspace of configuredWorkspaces(api)) {
    try {
      const result = purgeMemoryObservationLifecycle(workspace);
      if (Object.values(result).some((count) => count > 0)) api.logger.info?.(`engram-memory-observation: lifecycle purge ${JSON.stringify(result)}`);
    } catch (error) {
      api.logger.warn?.(`engram-memory-observation: lifecycle purge failed ${String(error)}`);
    }
  }
}

export default definePluginEntry({
  id: "engram-memory-observation",
  name: "Engram memory observation",
  description: "Captures trusted turns, evaluates strict episodic candidates, and supports exact-session or bounded agent-family daily-note canaries.",
  register(api: any) {
    const maintenance = process.env.ENGRAM_UPGRADE_MAINTENANCE || null;
    // Never re-hash the on-disk entry here: staging may have replaced it.
    api.registerGatewayMethod?.("engram.observation.runtime", ({ params, respond }: any) => {
      if (typeof params?.nonce !== "string" || !/^[a-f0-9]{32}$/.test(params.nonce)) {
        return respond(false, undefined, { code: "INVALID_REQUEST", message: "Invalid nonce" });
      }
      respond(true, {
        schema: "engram.observation.runtime.v1", nonce: params.nonce,
        loadedDigest: PLUGIN_DIGEST, serviceStarted, maintenance, pid: process.pid, captureRegistered: !maintenance,
      });
    }, { scope: "operator.read" });
    if (maintenance) return; // No service, timers, enrollment or capture hooks.
    api.registerService({
      id: "engram-memory-observation-evaluator",
      start: () => {
        if (startWork) return startWork;
        if (generation.signal.aborted) generation = new AbortController();
        const signal = generation.signal;
        const work = (async () => {
          restoreCompletionFeeds(api);
          await tickCompletionFeeds(api);
          if (signal.aborted) return;
          runLifecycleMaintenance(api, "startup");
          completionTimer = setInterval(() => { if (!signal.aborted) void tickCompletionFeeds(api); }, 15_000);
          completionTimer.unref?.();
          lifecycleTimer = setInterval(() => { if (!signal.aborted) runLifecycleMaintenance(api, "periodic"); }, LIFECYCLE_INTERVAL_MS);
          lifecycleTimer.unref?.();
          for (const runtimeSessionKey of activeSessionKeys(api)) {
            wakeEpisodicEvaluation(api, runtimeSessionKey);
            wakeDailyNoteCanary(api, runtimeSessionKey);
          }
          if (!signal.aborted) serviceStarted = true;
        })();
        startWork = work;
        void work.catch(() => { if (generation.signal === signal) void stopService(); });
        return work;
      },
      stop: stopService,
    });

    api.on("message_received", (event: any, context: any) => {
      safe(api, "message_received", () => {
        const identity = resolveObservationMessageReceivedIdentity(event || {}, context || {});
        const channel = supportedChannel(event, context);
        if (!channel) return { status: "ignored", reason: "unsupported_transport" };
        const adapter = adapterFor(api, identity.runtimeSessionKey, true);
        if (!adapter) return { status: "ignored", reason: "scope_disabled" };
        return adapter.captureMessageReceived(
          { ...event, sessionKey: identity.runtimeSessionKey, messageId: identity.messageId, senderId: identity.actorId, channel },
          { ...context, sessionKey: identity.runtimeSessionKey, messageId: identity.messageId, senderId: identity.actorId, channelId: channel },
        );
      });
    });

    api.on("before_message_write", (event: any, context: any) => {
      // This hook also observes assistant/tool writes. They are not candidates.
      if (event?.message?.role !== "user") return;
      // Cron prompts are persisted as user-shaped messages but do not represent
      // channel users and intentionally carry no transport/source-turn identity.
      if (isInternalCronWrite(event, context)) return;
      // Web submissions have no inbound channel receipt. Verify the pair at agent_end.
      const meta = event.message.__openclaw;
      if (meta?.senderIdentity?.type === "profile" && !meta.transport?.channel
        && ((context?.agentId && isProfileSession(context.sessionKey, context.agentId))
          || isTopicInput({ sessionKey: context?.sessionKey, channel: meta.requesterOrigin?.messageProvider,
            runId: event.message.idempotencyKey }))) return;
      safe(api, "before_message_write", () => {
        const identity = resolveObservationPersistedUserIdentity(event || {}, context || {});
        const adapter = adapterFor(api, identity.runtimeSessionKey, true);
        if (!adapter) return { status: "ignored", reason: "scope_disabled" };
        return adapter.adoptPersistedUser(
          { ...event, sessionKey: identity.runtimeSessionKey },
          { ...context, sessionKey: identity.runtimeSessionKey },
        );
      });
    });

    const attach = (event: any, context: any) => {
      if (isTopicInput(context)) return;
      try {
        const identity = resolveObservationAgentRunIdentity(event || {}, context || {});
        const adapter = adapterFor(api, identity.runtimeSessionKey, true);
        if (!adapter) return { status: "ignored", reason: "scope_disabled" };
        if (context?.trigger !== "user") return;
        if (event?.currentUserMessageId === undefined)
          throw new RuntimeAdapterError("CURRENT_USER_SOURCE_ID_UNAVAILABLE", "host current user source identity is unavailable");
        const runContext = {...context, runId: identity.runId, sessionKey: identity.runtimeSessionKey};
        safe(api, "run_attach", () => adapter.attachRun(event, runContext));
      } catch (error) {
        const diagnostic = observationRuntimeAdapterError(error);
        api.logger.warn?.(`engram-memory-observation: run_attach fail-closed ${diagnostic.code}: ${diagnostic.message}`);
      }
    };
    // Some hosts prepare before the exact current user row is exposed. Defer
    // that hook, rather than scan a history prefix or guess among old sources.
    api.on("agent_turn_prepare", (event: any, context: any) => {
      if (event?.currentUserMessageId !== undefined) return attach(event, context);
    });
    // Before context delivery (default priority). Only prompt hooks expose
    // the host lifetime guard needed to avoid writing after cancellation.
    api.on("before_prompt_build", async (event: any, context: any) => {
      try {
        const profile = await confirmedProfile(api.runtime, event, context, "enroll");
        if (profile) enrollSession(profile, () => context.hookInvocation.assertActive());
      } catch {
        api.logger.warn?.("engram-memory-observation: project enrollment skipped");
      }
      return attach(event, context);
    }, { priority: 1 });

    api.on("agent_end", (event: any, context: any) => {
      if (isTopicInput(context) || (context?.sessionKey && context?.agentId && isProfileSession(context.sessionKey, context.agentId))) {
        const active = activeWorkspace(api, context.sessionKey);
        const binding = active && memoryObservationBinding(active.projection, context.sessionKey);
        if (binding && (binding.gatewayProfileId || (groupDomainOf(binding) && isTopicInput(context)))) return completeProfileTurn(api, event, context, binding);
      }
      safe(api, "agent_end", () => {
        const identity = resolveObservationAgentRunIdentity(event || {}, context || {});
        const adapter = adapterFor(api, identity.runtimeSessionKey);
        if (!adapter) return { status: "ignored", reason: "scope_disabled" };
        return adapter.completeAgentEnd(
          { ...event, runId: identity.runId },
          { ...context, runId: identity.runId, sessionKey: identity.runtimeSessionKey },
        );
      });
    });

    api.on("message_sent", (event: any, context: any) => {
      safe(api, "message_sent", () => {
        if (event?.sourceReply?.final !== true) {
          const runtimeSessionKey = typeof event?.sessionKey === "string"
            ? event.sessionKey
            : context?.sessionKey;
          if (typeof runtimeSessionKey !== "string" || !runtimeSessionKey) {
            return { status: "ignored", reason: "session_key_missing" };
          }
          const adapter = adapterFor(api, runtimeSessionKey);
          if (!adapter) return { status: "ignored", reason: "scope_disabled" };
          return adapter.recordMessageSent(event, context);
        }
        const identity = resolveObservationMessageSentIdentity(event || {}, context || {});
        const adapter = adapterFor(api, identity.runtimeSessionKey);
        if (!adapter) return { status: "ignored", reason: "scope_disabled" };
        return adapter.completeMessageSent(
          {
            ...event,
            sessionKey: identity.runtimeSessionKey,
            runId: identity.runId,
            sourceReply: {
              ...event.sourceReply,
              sourceTurnId: identity.sourceTurnId,
              toolCallId: identity.toolCallId,
            },
          },
          {
            ...context,
            sessionKey: identity.runtimeSessionKey,
            runId: identity.runId,
          },
        );
      });
    });
  },
});
