import { groupDomainOf } from "./group-bindings.ts";
import { ObservationHookIdentityError, observationHookIdentityDiagnostic } from './hook-identity.ts';
import type { TopicDomainBinding } from "./topic-bindings.ts";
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
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  AdmissionStore,
  deriveAdmissionCandidateId,
  type AdmissionCheckpointV1,
  type AdmissionFailureStage,
  type AdmissionGapReasonCode,
} from "./admission-store.ts";
import type { Digest, JsonValue, ProducerRef, TrustedCompletedTurn } from "./ledger.ts";
import { inspectMemoryObservationAdmission, ObservationLedgerError, sanitizeEvidence, sha256 } from "./ledger.ts";
import { MAX_REPLY_CONTEXT_PAIRS, type ReplyContextResult } from "./reply-context.ts";
import { CompletionMirrorFeed, type CompletionRequest, type NativeCompletion } from "./completion-mirror-feed.ts";

type Row = Record<string, unknown>;

export type RuntimeObservationBinding = {
  workspaceId: string;
  scopeClass: "self" | "managers" | "company" | "project";
  scopeId: string;
  requireOwner: boolean;
  expectedActorId?: string;
  expectedAccountId?: string;
  topicDomain?: TopicDomainBinding;
  groupDomain?: import("./group-bindings.ts").GroupDirectDomainBinding;
  allowedChannels: readonly ("telegram" | "openclaw")[];
  admit: (
    source: TrustedCompletedTurn,
    completedAt: Date,
    transport: {
      channel: "telegram" | "openclaw";
      inboundMessageId: string;
      parentMessageId?: string;
      deliveryMessageId?: string;
    },
  ) => unknown;
  resolveReplyContext?: (params: {
    scope: TrustedCompletedTurn["scope"];
    channel: "telegram" | "openclaw";
    replyToId?: string;
    maxPairs: number;
    now: Date;
  }) => ReplyContextResult;
  resolveEpisodeContext?: (params: {scope:TrustedCompletedTurn["scope"];channel:"telegram"|"openclaw";before:Date;now:Date}) => {status:"candidates";pairs:import("./reply-context.ts").ReplyContextPair[];maxPairs:number;maxBytes:number}|null;
  recordTransportLink?: (params: {
    scope: TrustedCompletedTurn["scope"];
    channel: "telegram" | "openclaw";
    messageId: string;
    messageRole: "user" | "assistant";
    sourceTurnId: string;
    parentMessageId?: string;
  }) => unknown;
};

export type RuntimeAdapterResult =
  | { status: "ignored"; reason: string }
  | { status: "captured" | "adopted" | "attached" | "duplicate"; sourceTurnId?: string }
  | { status: "admitted"; sourceTurnId: string; result: unknown };

export const RUNTIME_ADMISSION_SPOOL_SCHEMA = "engram.memory-runtime-admission-spool.v2" as const;
const LEGACY_RUNTIME_ADMISSION_SPOOL_SCHEMA = "engram.memory-runtime-admission-spool.v1" as const;

export type RuntimeAdmissionSpoolRecordV1 = {
  schema: typeof RUNTIME_ADMISSION_SPOOL_SCHEMA;
  candidateId: Digest;
  sourceTurnId: string;
  runtimeSessionKey: string;
  bindingFingerprint: Digest;
  source: TrustedCompletedTurn | null;
  transport: {
    channel: "telegram" | "openclaw";
    inboundMessageId: string;
    parentMessageId?: string;
    deliveryMessageId?: string;
  };
  payloadDigest: Digest;
  sealedPayloadDigest: Digest;
  status: "completed" | "admitted" | "terminal";
  createdAt: string;
  updatedAt: string;
  admittedAt: string | null;
  terminalAt: string | null;
  reasonCode: string | null;
};

type LegacyRuntimeAdmissionSpoolRecordV1 = Omit<RuntimeAdmissionSpoolRecordV1, "schema" | "candidateId" | "sealedPayloadDigest" | "source"> & {
  schema: typeof LEGACY_RUNTIME_ADMISSION_SPOOL_SCHEMA;
  source: TrustedCompletedTurn;
};

export type RuntimeAdapterFaultPoint = "after_completed_spool" | "after_admission";

type PendingTurn = {
  runId?: string;
  candidateId: Digest;
  runtimeSessionKey: string;
  messageId: string;
  actorId: string;
  channel: "telegram" | "openclaw";
  replyToId?: string;
  observedAt: number;
  bindingFingerprint: Digest;
};

type AdoptedTurn = PendingTurn & {
  steerTargetRunId?: string;
  sourceTurnId: string;
  userText: string;
  senderIsOwner: boolean;
  bindingFingerprint: string;
};

type BoundRun = AdoptedTurn & {
  runId: string;
  sessionId?: string;
  attachedAt: number;
};

type CompletedRun = {
  runtimeSessionKey: string;
  sourceTurnId: string;
  channel: "telegram" | "openclaw";
  replyToId?: string;
  bindingFingerprint: string;
  completedAt: number;
};

export type SteeringSourceSnapshot = {
  runtimeSessionKey: string;
  fingerprint: Digest;
  sourceTurnIds: string[];
};

export class RuntimeAdapterError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "RuntimeAdapterError";
  }
}

function row(value: unknown): Row | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : null;
}

function token(label: string, value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 2_048) {
    throw new RuntimeAdapterError("INVALID_TURN", `${label} is missing or invalid`);
  }
  return value;
}

function sharedToken(label: string, left: unknown, right: unknown): string {
  const leftValue = left === undefined ? null : token(label, left);
  const rightValue = right === undefined ? null : token(label, right);
  if (leftValue && rightValue && leftValue !== rightValue) {
    throw new RuntimeAdapterError("IDENTITY_CONFLICT", `${label} differs across runtime surfaces`);
  }
  if (!leftValue && !rightValue) throw new RuntimeAdapterError("INVALID_TURN", `${label} is missing`);
  return leftValue ?? rightValue!;
}

function optionalToken(label: string, value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  return token(label, value);
}

function sharedOptionalToken(label: string, left: unknown, right: unknown): string | undefined {
  const leftValue = optionalToken(label, left);
  const rightValue = optionalToken(label, right);
  if (leftValue && rightValue && leftValue !== rightValue) {
    throw new RuntimeAdapterError("IDENTITY_CONFLICT", `${label} differs across runtime surfaces`);
  }
  return leftValue ?? rightValue;
}

function channel(value: unknown): "telegram" | "openclaw" {
  if (value !== "telegram" && value !== "openclaw") {
    throw new RuntimeAdapterError("UNSUPPORTED_TRANSPORT", "runtime transport is unsupported");
  }
  return value;
}

function messageText(value: unknown, depth = 0): string[] {
  if (depth > 5 || value === null || value === undefined) return [];
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap((item) => messageText(item, depth + 1));
  const object = row(value);
  if (!object) return [];
  const type = typeof object.type === "string" ? object.type : "";
  if (["image", "image_url", "audio", "video", "file", "tool", "tool_result",
    "custom", "reasoning", "thinking", "toolCall", "tool_use", "function_call"].includes(type)) return [];
  const fragments: unknown[] = [];
  if (typeof object.text === "string") fragments.push(object.text);
  if (typeof object.output_text === "string") fragments.push(object.output_text);
  if (typeof object.content === "string" || Array.isArray(object.content)) fragments.push(object.content);
  return fragments.flatMap((item) => messageText(item, depth + 1));
}

function extractText(message: Row, maxChars: number): string {
  return messageText(message.content ?? message.text)
    .map((fragment) => fragment.trim())
    .filter(Boolean)
    .join("\n")
    .slice(0, maxChars)
    .trim();
}

function timestamp(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return value < 10_000_000_000 ? value * 1_000 : value;
}

function flushDirectory(path: string): void {
  if (process.platform === "win32") return;
  const descriptor = openSync(path, "r");
  try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
}

export class OpenClawObservationRuntimeAdapter {
  private readonly pending = new Map<string, PendingTurn>();
  private readonly adopted = new Map<string, AdoptedTurn>();
  private readonly runs = new Map<string, BoundRun>();
  private readonly completed = new Map<string, CompletedRun>();
  private readonly spoolRoot: string | null;
  private readonly admissionStore: AdmissionStore | null;

  constructor(private readonly options: {
    authority: ProducerRef;
    resolveBinding: (runtimeSessionKey: string) => RuntimeObservationBinding | null;
    classifyMissingBinding?: (runtimeSessionKey: string) => "revoked" | "unavailable";
    now?: () => Date;
    stateTtlMs?: number;
    spoolRoot?: string;
    workspace?: string;
    completionMirrorFeed?: {
      enabled?: boolean;
      register: (request: CompletionRequest) => void;
      hasPending: (candidateId: string) => boolean;
    };
    fault?: (point: RuntimeAdapterFaultPoint) => void;
  }) {
    if (options.stateTtlMs !== undefined && (!Number.isInteger(options.stateTtlMs) || options.stateTtlMs < 1)) {
      throw new RuntimeAdapterError("INVALID_CONFIG", "runtime adapter state TTL is invalid");
    }
    this.spoolRoot = options.spoolRoot ? resolve(options.spoolRoot) : null;
    this.admissionStore = options.workspace ? new AdmissionStore(options.workspace, options.authority) : null;
  }

  captureMessageReceived(eventValue: unknown, contextValue: unknown, verifiedTopicActor?: string): RuntimeAdapterResult {
    const now = this.now();
    this.sweep(now.getTime());
    const event = row(eventValue) ?? {};
    const context = row(contextValue) ?? {};
    const runtimeSessionKey = sharedToken("sessionKey", event.sessionKey, context.sessionKey);
    // Native command routing is not a conversational source turn. Do not wait
    // for a persisted user/completion pair that this transport never promises.
    if (/^agent:[^:]+:telegram:slash:[^:]+$/.test(runtimeSessionKey)) {
      return { status: "ignored", reason: "native_command_session" };
    }
    const binding = this.options.resolveBinding(runtimeSessionKey);
    if (!binding) return { status: "ignored", reason: "scope_disabled" };
    const runtimeChannel = channel(context.channelId ?? event.channel);
    if (!binding.allowedChannels.includes(runtimeChannel)
      && !(groupDomainOf(binding) && runtimeChannel === "openclaw" && verifiedTopicActor && verifiedTopicActor === event.senderId)) return { status: "ignored", reason: "transport_disabled" };
    const replyToId = sharedOptionalToken("replyToIdFull", event.replyToIdFull, context.replyToIdFull)
      ?? sharedOptionalToken("replyToId", event.replyToId, context.replyToId);
    const messageId = sharedToken("messageId", event.messageId, context.messageId);
    const actorId = sharedToken("senderId", event.senderId, context.senderId);
    if (binding.expectedActorId && actorId !== binding.expectedActorId) {
      throw new RuntimeAdapterError("IDENTITY_CONFLICT", "sender does not match the configured direct peer");
    }
    if (binding.expectedAccountId && [context.accountId, event.accountId, row(event.metadata)?.accountId]
      .some(id => id !== undefined && id !== binding.expectedAccountId)) {
      throw new RuntimeAdapterError("IDENTITY_CONFLICT", "account does not match the configured direct peer");
    }
    // Commands can arrive on the ordinary conversation key without a subsequent user turn.
    if (extractText(event, 1) === "/") return { status: "ignored", reason: "slash_command" };
    const inboundRunId = sharedOptionalToken("runId", event.runId, context.runId);
    const bindingFingerprint = this.bindingFingerprint(binding);
    const scope: TrustedCompletedTurn["scope"] = {
      workspaceId: binding.workspaceId,
      runtimeSessionKey,
      scopeClass: binding.scopeClass,
      scopeId: binding.scopeId,
    };
    const candidateId = deriveAdmissionCandidateId({
      workspaceId: binding.workspaceId,
      runtimeSessionKey,
      channel: runtimeChannel,
      inboundMessageId: messageId,
    });
    let checkpoint: AdmissionCheckpointV1 | undefined;
    let checkpointStatus: "written" | "duplicate" | undefined;
    try {
      const recorded = this.admissionStore?.recordCheckpoint({
        scope,
        bindingFingerprint,
        channel: runtimeChannel,
        inboundMessageId: messageId,
        actorId,
        replyToId: replyToId ?? null,
        sourceTurnId: null,
        runId: inboundRunId ?? null,
        sessionId: null,
        sourceText: null,
        stage: "received",
        now,
      });
      checkpoint = recorded?.checkpoint;
      checkpointStatus = recorded?.status;
    } catch (error) {
      if (error instanceof ObservationLedgerError && error.code === "TERMINAL_DISPOSITION") {
        return { status: "duplicate" };
      }
      if (error instanceof ObservationLedgerError && error.code === "CONTENT_CONFLICT") {
        const current = this.admissionStore?.readCheckpoint(candidateId);
        if (current) {
          this.publishGap(current, this.failureStage(current), "identity_conflict", now);
          this.clearCandidate(candidateId);
          for (const [runId, run] of this.runs) if (run.candidateId === candidateId) this.runs.delete(runId);
        }
      }
      throw error;
    }
    if (checkpointStatus === "duplicate" && checkpoint?.stage !== "received") {
      return { status: "duplicate", ...(checkpoint?.sourceTurnId ? { sourceTurnId: checkpoint.sourceTurnId } : {}) };
    }
    const candidate: PendingTurn = {
      ...(inboundRunId ? { runId: inboundRunId } : {}),
      candidateId,
      runtimeSessionKey,
      messageId,
      actorId,
      channel: runtimeChannel,
      ...(replyToId ? { replyToId } : {}),
      observedAt: timestamp(event.timestamp, now.getTime()),
      bindingFingerprint,
    };
    const current = this.pending.get(candidateId) ?? this.adopted.get(candidateId);
    if (current) {
      if (this.samePending(current, candidate)) return { status: "duplicate" };
      if (checkpoint) this.publishGap(checkpoint, "received", "identity_conflict", now);
      throw new RuntimeAdapterError("IDENTITY_CONFLICT", "inbound message identity changed");
    }
    this.pending.set(candidateId, candidate);
    return { status: "captured" };
  }

  adoptPersistedUser(eventValue: unknown, contextValue: unknown): RuntimeAdapterResult {
    const now = this.now();
    this.sweep(now.getTime());
    const event = row(eventValue) ?? {};
    const context = row(contextValue) ?? {};
    const message = row(event.message);
    if (!message || message.role !== "user") throw new RuntimeAdapterError("INVALID_TURN", "persisted message is not a user turn");
    const metadata = row(message.__openclaw);
    const transport = row(metadata?.transport);
    const runtimeSessionKey = sharedToken("sessionKey", event.sessionKey, context.sessionKey);
    const binding = this.options.resolveBinding(runtimeSessionKey);
    if (!binding) return { status: "ignored", reason: "scope_disabled" };
    if (binding.expectedAccountId && ((metadata?.senderId !== undefined && metadata.senderId !== binding.expectedActorId)
      || [context.accountId, event.accountId, transport?.accountId].some(id => id !== undefined && id !== binding.expectedAccountId))) {
      throw new RuntimeAdapterError("IDENTITY_CONFLICT", "persisted direct peer changed");
    }
    const transportChannel = channel(transport?.channel);
    const messageId = token("transport.messageId", transport?.messageId);
    const transportReplyToId = optionalToken("transport.replyToId", transport?.replyToId);
    const senderIsOwner = metadata?.senderIsOwner;
    if (typeof senderIsOwner !== "boolean") throw new RuntimeAdapterError("INVALID_TURN", "persisted sender ownership is missing");
    if (binding.requireOwner && !senderIsOwner) throw new RuntimeAdapterError("OWNER_REQUIRED", "runtime scope requires an owner turn");
    const sourceTurnId = token("sourceTurnId", message.idempotencyKey);
    if (!/^channel-user:v1:[a-f0-9]{64}$/.test(sourceTurnId)) {
      throw new RuntimeAdapterError("INVALID_TURN", "persisted source identity is invalid");
    }
    const userText = extractText(message, 50_000);
    if (!userText) throw new RuntimeAdapterError("INVALID_TURN", "persisted user turn has no text evidence");
    const sanitizedUserText = String(sanitizeEvidence(userText as unknown as JsonValue));
    // Protected host metadata is present before the write hook. Native runId
    // annotations can arrive later; steering is NOT a standalone runId.
    const steerTargetRunId = optionalToken("steerTargetRunId", metadata?.steerTargetRunId);
    const persistedRunId = optionalToken("runId", metadata?.runId);
    if (steerTargetRunId && (persistedRunId || this.pending.get(deriveAdmissionCandidateId({
      workspaceId: binding.workspaceId, runtimeSessionKey, channel: transportChannel, inboundMessageId: messageId,
    }))?.runId)) throw new RuntimeAdapterError("IDENTITY_CONFLICT", "steering source cannot own a standalone run");
    const durableProgressed = this.admissionStore?.findOpenBySession(runtimeSessionKey, [
      "persisted",
      "run_attached",
      "completion_observed",
      "ledger_admitted",
      "terminal_gap",
    ]).filter((entry) => entry.channel === transportChannel && entry.inboundMessageId === messageId)
      .filter((entry) => ["ledger_admitted", "terminal_gap"].includes(entry.stage) || this.durableCheckpointPending(entry, now)) ?? [];
    if (durableProgressed.length > 1) {
      for (const entry of durableProgressed) this.publishGap(entry, this.failureStage(entry), "identity_ambiguous", now);
      throw new RuntimeAdapterError("AMBIGUOUS_TURN", "multiple durable candidates match one persisted turn");
    }
    if (durableProgressed[0]) {
      if (durableProgressed[0].stage === "terminal_gap") return { status: "duplicate" };
      if (durableProgressed[0].stage === "ledger_admitted"
        && durableProgressed[0].sourceTurnId === sourceTurnId
        && durableProgressed[0].replyToId === (transportReplyToId ?? null)) {
        return { status: "duplicate", sourceTurnId };
      }
      if (durableProgressed[0].sourceTurnId === sourceTurnId
        && durableProgressed[0].sourceText === sanitizedUserText
        && durableProgressed[0].steerTargetRunId === steerTargetRunId
        && durableProgressed[0].replyToId === (transportReplyToId ?? null)) {
        return { status: "duplicate", ...(durableProgressed[0].sourceTurnId ? { sourceTurnId: durableProgressed[0].sourceTurnId } : {}) };
      }
      this.publishGap(durableProgressed[0], this.failureStage(durableProgressed[0]), "identity_conflict", now);
      throw new RuntimeAdapterError("IDENTITY_CONFLICT", "persisted source identity changed after durable progress");
    }
    const candidateId = deriveAdmissionCandidateId({ workspaceId: binding.workspaceId,
      runtimeSessionKey, channel: transportChannel, inboundMessageId: messageId });
    const current = this.adopted.get(candidateId);
    if (current) {
      if (current.sourceTurnId === sourceTurnId
        && current.messageId === messageId
        && current.channel === transportChannel
        && current.userText === sanitizedUserText
        && current.steerTargetRunId === steerTargetRunId
        && current.replyToId === transportReplyToId) {
        return { status: "duplicate", sourceTurnId };
      }
      this.publishBoundGap(current, "persisted", "identity_conflict", now);
      throw new RuntimeAdapterError("AMBIGUOUS_TURN", "multiple persisted turns compete for one runtime session");
    }
    const durablePending = this.admissionStore?.findOpenBySession(runtimeSessionKey, ["received"])
      .filter((entry) => entry.channel === transportChannel && entry.inboundMessageId === messageId)
      .filter((entry) => this.durableCheckpointPending(entry, now)) ?? [];
    if (!this.pending.has(candidateId) && durablePending.length > 1) {
      for (const entry of durablePending) this.publishGap(entry, "received", "identity_ambiguous", now);
      throw new RuntimeAdapterError("AMBIGUOUS_TURN", "multiple durable inbound turns match one persisted turn");
    }
    const pending = this.pending.get(candidateId) ?? (durablePending[0] ? this.pendingFromCheckpoint(durablePending[0]) : null);
    if (!pending && userText.startsWith("/")) return { status: "ignored", reason: "slash_command" };
    if (!pending) throw new RuntimeAdapterError("TURN_NOT_FOUND", "persisted user turn has no trusted inbound capture");
    if (pending.channel !== transportChannel || pending.messageId !== messageId
      || (binding.expectedActorId && pending.actorId !== binding.expectedActorId)) {
      this.publishBoundGap(pending, "received", "identity_conflict", now);
      throw new RuntimeAdapterError("IDENTITY_CONFLICT", "persisted turn does not match trusted inbound identity");
    }
    if (pending.replyToId && transportReplyToId && pending.replyToId !== transportReplyToId) {
      this.publishBoundGap(pending, "received", "identity_conflict", now);
      throw new RuntimeAdapterError("IDENTITY_CONFLICT", "persisted reply target does not match trusted inbound identity");
    }
    const adopted: AdoptedTurn = {
      ...pending,
      ...(steerTargetRunId ? { steerTargetRunId } : {}),
      ...(transportReplyToId ? { replyToId: transportReplyToId } : {}),
      sourceTurnId,
      userText: sanitizedUserText,
      senderIsOwner,
      bindingFingerprint: pending.bindingFingerprint,
    };
    this.recordCheckpoint(adopted, "persisted", now);
    this.pending.delete(candidateId);
    this.adopted.set(candidateId, adopted);
    return { status: "adopted", sourceTurnId };
  }

  /** Snapshot only unresolved ordinary-shaped sources. No transcript inference
   * by timestamp/last message, and no historical terminal recovery. */
  steeringSourceSnapshot(contextValue: unknown): SteeringSourceSnapshot | null {
    const context = row(contextValue) ?? {};
    if (context.trigger !== "user") return null;
    const runtimeSessionKey = token("sessionKey", context.sessionKey);
    const runId = token("runId", context.runId);
    if (this.runs.has(runId) || this.admissionStore?.findOpenByRun(runId,
      ["run_attached", "completion_observed", "ledger_admitted", "terminal_gap"]).length) return null;
    this.sweep(this.now().getTime());
    const candidates = [...this.unboundCandidates(runtimeSessionKey).values()];
    const exact = candidates.filter(turn => turn.runId === runId);
    if (exact.length === 1 || candidates.filter(turn => !turn.runId || turn.runId === runId).length < 2) return null;
    return { runtimeSessionKey, fingerprint: sha256(candidates as unknown as JsonValue),
      sourceTurnIds: candidates.map(c => c.sourceTurnId) };
  }

  /** Only the host SDK read path calls this method. Validate the complete set
   * before any enrichment; ordinary hook replay retains its immutable guard. */
  confirmLateSteering(snapshot: SteeringSourceSnapshot, messages: unknown[]): void {
    const now = this.now();
    const binding = this.options.resolveBinding(snapshot.runtimeSessionKey);
    if (!binding) throw new RuntimeAdapterError("SCOPE_REVOKED", "steering binding unavailable");
    const candidates = [...this.unboundCandidates(snapshot.runtimeSessionKey).values()];
    if (sha256(candidates as unknown as JsonValue) !== snapshot.fingerprint) {
      throw new RuntimeAdapterError("IDENTITY_CONFLICT", "steering candidates changed during host read");
    }
    const updates: Array<{turn: AdoptedTurn; target: string; checkpoint: AdmissionCheckpointV1 | null}> = [];
    for (const turn of candidates) {
      if (this.bindingFingerprint(binding) !== turn.bindingFingerprint) {
        throw new RuntimeAdapterError("SCOPE_REVOKED", "steering binding changed during host read");
      }
      const matching = messages.map(row).filter(m => m?.role === "user" && m.idempotencyKey === turn.sourceTurnId);
      if (matching.length !== 1) throw new RuntimeAdapterError("STEERING_SOURCE_UNVERIFIED", "exact host source missing or duplicated");
      const message = matching[0]!, metadata = row(message.__openclaw), transport = row(metadata?.transport);
      const target = optionalToken("steerTargetRunId", metadata?.steerTargetRunId);
      const transportReply = optionalToken("replyToId", transport?.replyToId);
      const metadataReply = optionalToken("replyToId", metadata?.replyToId);
      // No enrichment is needed for ordinary sources, but validate them too so
      // a missing/mutated competing source can never authorize partial selection.
      if (transport?.channel !== turn.channel || transport.messageId !== turn.messageId
        || metadata?.senderId !== turn.actorId || typeof metadata.senderIsOwner !== "boolean"
        || (binding.requireOwner && !metadata.senderIsOwner)
        || String(sanitizeEvidence(extractText(message, 50_000) as unknown as JsonValue)) !== turn.userText
        || (transportReply !== undefined && metadataReply !== undefined && transportReply !== metadataReply)
        || (transportReply ?? metadataReply ?? null) !== (turn.replyToId ?? null)
        || (target && (metadata.runId !== undefined && metadata.runId !== null || turn.runId))) {
        throw new RuntimeAdapterError("IDENTITY_CONFLICT", "host steering source evidence differs from captured source");
      }
      const checkpoint = this.admissionStore?.readCheckpoint(turn.candidateId) ?? null;
      if (checkpoint && (checkpoint.stage !== "persisted" || checkpoint.runId !== null
        || Date.parse(checkpoint.expiresAt) <= now.getTime())) {
        throw new RuntimeAdapterError("STEERING_SOURCE_UNVERIFIED", "steering source no longer unbound");
      }
      if (target) updates.push({turn, target, checkpoint});
    }
    for (const {turn, target, checkpoint} of updates) {
      if (checkpoint) this.admissionStore!.confirmSteeringTarget(turn.candidateId, checkpoint.checkpointDigest, target, now);
      this.adopted.set(turn.candidateId, {...turn, steerTargetRunId: target});
    }
  }

  private unboundCandidates(runtimeSessionKey: string): Map<Digest, AdoptedTurn> {
    const candidates = new Map([...this.adopted.values()]
      .filter(turn => turn.runtimeSessionKey === runtimeSessionKey && !turn.steerTargetRunId).map(turn => [turn.candidateId, turn]));
    for (const checkpoint of this.admissionStore?.findOpenBySession(runtimeSessionKey, ["persisted"]) ?? []) {
      if (!checkpoint.steerTargetRunId && this.durableCheckpointPending(checkpoint, this.now())) {
        candidates.set(checkpoint.candidateId, this.adoptedFromCheckpoint(checkpoint));
      }
    }
    return candidates;
  }

  attachRun(eventValue: unknown, contextValue: unknown, verifiedTopicActor?: string): RuntimeAdapterResult {
    const now = this.now();
    const event = row(eventValue) ?? {};
    if (event.currentUserMessageId === undefined) this.sweep(now.getTime());
    const context = row(contextValue) ?? {};
    if (context.trigger !== "user") return { status: "ignored", reason: "non_user_trigger" };
    const runId = token("runId", context.runId);
    const runtimeSessionKey = token("sessionKey", context.sessionKey);
    // This field is supplied by the host before_prompt_build hook, not parsed
    // from prompt text or selected by recency. It names the exact inbound row
    // admitted to this run even when other unresolved sources share the scope.
    const sourceTurnId = event.currentUserMessageId === undefined ? undefined
      : token("currentUserMessageId", event.currentUserMessageId);
    if (sourceTurnId && !/^channel-user:v1:[a-f0-9]{64}$/.test(sourceTurnId))
      throw new RuntimeAdapterError("INVALID_TURN", "current user source identity is invalid");
    const assertRequested = (turn: AdoptedTurn | AdmissionCheckpointV1, sessionId?: string | null) => {
      const turnSource = turn.sourceTurnId;
      const turnSession = "scope" in turn ? turn.scope.runtimeSessionKey : turn.runtimeSessionKey;
      const turnText = "sourceText" in turn ? turn.sourceText : turn.userText;
      const turnRun = turn.runId;
      if (turnSession !== runtimeSessionKey || (sourceTurnId && turnSource !== sourceTurnId)
        || (turnRun && turnRun !== runId) || (sessionId && sessionId !== context.sessionId)
        || turn.steerTargetRunId)
        throw new RuntimeAdapterError("IDENTITY_CONFLICT", "current source differs from the bound run identity");
      if (sourceTurnId && event.currentUserMessage !== undefined
        && (typeof event.currentUserMessage !== "string"
          || (turnText !== null && String(sanitizeEvidence(extractText({content:event.currentUserMessage}, 50_000) as JsonValue)) !== turnText)))
        throw new RuntimeAdapterError("IDENTITY_CONFLICT", "current host source content differs from captured source");
      if (sourceTurnId) {
        const binding = this.options.resolveBinding(runtimeSessionKey);
        if (!binding || this.bindingFingerprint(binding) !== turn.bindingFingerprint)
          throw new RuntimeAdapterError("SCOPE_REVOKED", "current source binding changed before run attachment");
        if ((!binding.allowedChannels.includes(turn.channel)
          && !(groupDomainOf(binding) && turn.channel === "openclaw" && verifiedTopicActor && verifiedTopicActor === turn.actorId))
          || (binding.requireOwner && "senderIsOwner" in turn && !turn.senderIsOwner))
          throw new RuntimeAdapterError("IDENTITY_CONFLICT", "current source transport or ownership is not authorized");
      }
    };
    const current = this.runs.get(runId);
    if (current) {
      assertRequested(current, current.sessionId);
      return { status: "duplicate", sourceTurnId: current.sourceTurnId };
    }
    const progressedRuns = this.admissionStore?.findOpenByRun(runId, ["run_attached", "completion_observed", "ledger_admitted", "terminal_gap"])
      ?? [];
    if (progressedRuns.some(entry => entry.scope.runtimeSessionKey !== runtimeSessionKey))
      throw new RuntimeAdapterError("IDENTITY_CONFLICT", "run identity crossed runtime sessions");
    if (progressedRuns.length > 1) {
      for (const entry of progressedRuns) this.publishGap(entry, this.failureStage(entry), "identity_ambiguous", now);
      throw new RuntimeAdapterError("AMBIGUOUS_TURN", "multiple durable candidates share one run identity");
    }
    if (progressedRuns[0]) {
      assertRequested(progressedRuns[0], progressedRuns[0].sessionId);
      return { status: "duplicate", ...(progressedRuns[0].sourceTurnId ? { sourceTurnId: progressedRuns[0].sourceTurnId } : {}) };
    }
    const candidates = sourceTurnId
      ? new Map([...this.adopted.values()].filter(turn => turn.runtimeSessionKey === runtimeSessionKey
        && turn.sourceTurnId === sourceTurnId && !turn.steerTargetRunId).map(turn => [turn.candidateId, turn]))
      : this.unboundCandidates(runtimeSessionKey);
    if (sourceTurnId && this.admissionStore) {
      for (const cp of this.admissionStore.findOpenBySession(runtimeSessionKey, ["persisted"])) {
        if (cp.sourceTurnId === sourceTurnId && !cp.steerTargetRunId)
          candidates.set(cp.candidateId, this.adoptedFromCheckpoint(cp));
      }
    }
    if (sourceTurnId) {
      const exact = [...candidates.values()].filter(turn => turn.sourceTurnId === sourceTurnId);
      if (!exact.length && typeof event.currentUserMessage === "string" && event.currentUserMessage.trimStart().startsWith("/"))
        return { status: "ignored", reason: "slash_command" };
      if (exact.length !== 1) throw new RuntimeAdapterError("TURN_NOT_FOUND", "current host source has no exact live persisted capture");
      const checkpoint = this.admissionStore?.readCheckpoint(exact[0]!.candidateId);
      if (checkpoint && (checkpoint.stage !== "persisted" || Date.parse(checkpoint.expiresAt) <= now.getTime()))
        throw new RuntimeAdapterError("TURN_NOT_FOUND", "current host source is not an unbound live persisted capture");
      if (!this.admissionStore && exact[0]!.observedAt < now.getTime()-this.stateTtlMs())
        throw new RuntimeAdapterError("TURN_NOT_FOUND", "current host source has expired from the runtime cache");
      assertRequested(exact[0]!, checkpoint?.sessionId);
      candidates.clear(); candidates.set(exact[0]!.candidateId, exact[0]!);
    }
    const exactRunCandidates = [...candidates.values()].filter(turn => turn.runId === runId);
    if (exactRunCandidates.length === 1) {
      candidates.clear(); candidates.set(exactRunCandidates[0]!.candidateId, exactRunCandidates[0]!);
    } else {
      for (const [id, turn] of candidates) if (turn.runId && turn.runId !== runId) candidates.delete(id);
    }
    if (candidates.size > 1) {
      // The host does not identify the triggering source here. Never guess by recency.
      for (const turn of candidates.values()) this.publishBoundGap(turn, "persisted", "identity_ambiguous", now);
      throw new RuntimeAdapterError("AMBIGUOUS_TURN", "multiple persisted turns compete for one run");
    }
    const adopted = [...candidates.values()][0];
    if (!adopted) throw new RuntimeAdapterError("TURN_NOT_FOUND", "run has no adopted trusted user turn");
    this.adopted.delete(adopted.candidateId);
    const bound = {
      ...adopted,
      runId,
      ...(typeof context.sessionId === "string" && context.sessionId ? { sessionId: context.sessionId } : {}),
      attachedAt: now.getTime(),
    };
    this.recordCheckpoint(bound, "run_attached", now);
    this.runs.set(runId, bound);
    return { status: "attached", sourceTurnId: adopted.sourceTurnId };
  }

  completeAgentEnd(eventValue: unknown, contextValue: unknown): RuntimeAdapterResult {
    const now = this.now();
    this.sweep(now.getTime());
    const event = row(eventValue) ?? {};
    const context = row(contextValue) ?? {};
    const runId = sharedToken("runId", event.runId, context.runId);
    const runtimeSessionKey = token("sessionKey", context.sessionKey);
    const bound = this.runs.get(runId) ?? this.boundFromDurableRun(runId, runtimeSessionKey);
    if (!bound) return { status: "ignored", reason: "unbound_run" };
    try {
      if (context.trigger !== "user" || event.success !== true || bound.runtimeSessionKey !== runtimeSessionKey
        || (bound.sessionId && context.sessionId !== undefined && context.sessionId !== bound.sessionId)) {
        this.publishBoundGap(bound, "run_attached", event.success === true ? "identity_conflict" : "run_failed", now);
        return { status: "ignored", reason: event.success === true ? "runtime_identity_mismatch" : "run_failed" };
      }
      const binding = this.options.resolveBinding(runtimeSessionKey);
      if (!binding || this.bindingFingerprint(binding) !== bound.bindingFingerprint) {
        if (!binding && this.missingBindingState(runtimeSessionKey) === "unavailable") {
          throw new RuntimeAdapterError("BINDING_UNAVAILABLE", "runtime observation binding is temporarily unavailable");
        }
        this.publishBoundGap(bound, "run_attached", "scope_revoked", now);
        throw new RuntimeAdapterError("SCOPE_REVOKED", "runtime observation scope changed before admission");
      }
      const messages = Array.isArray(event.messages) ? event.messages : [];
      const sourceIndexes = messages.map((message, index) => ({ message: row(message), index }))
        .filter((entry) => entry.message?.role === "user" && entry.message.idempotencyKey === bound.sourceTurnId);
      // Compaction/model continuation can omit the original source from the
      // terminal model transcript. The exact durable run attachment remains
      // authoritative; only a protected native terminal for that same run may
      // supply its outcome. An adjacent/unphased reply is never sufficient.
      if (sourceIndexes.length === 0 && this.admissionStore && bound.sessionId === context.sessionId) {
        const checkpoint = this.admissionStore.readCheckpoint(bound.candidateId);
        const finals = messages.map(row).filter(message => message?.role === "assistant"
          && message.provider === "openai" && message.stopReason === "stop"
          && (message.phase ?? message.channel ?? "final") === "final"
          && row(message.__openclaw)?.mirrorOrigin === "codex-app-server"
          && row(message.__openclaw)?.runTerminal === true && row(message.__openclaw)?.runId === runId
          && typeof row(message.__openclaw)?.mirrorIdentity === "string"
          && (row(message.__openclaw)!.mirrorIdentity as string).endsWith(":assistant"));
        const conflict = messages.map(row).some(message => message?.role === "user"
          && typeof message.idempotencyKey === "string" && message.idempotencyKey.startsWith("channel-user:v1:")
          && row(message.__openclaw)?.runId === runId);
        if (checkpoint?.stage === "run_attached" && checkpoint.sourceTurnId === bound.sourceTurnId
          && checkpoint.runId === runId && checkpoint.sessionId === bound.sessionId
          && checkpoint.sourceText === bound.userText && !checkpoint.steerTargetRunId && !conflict && finals.length === 1) {
          const final = finals[0]!, text = extractText(final, 50_001);
          if (text.length > 50_000) throw new RuntimeAdapterError("INVALID_TURN", "native final text exceeds evidence limit");
          const completed = this.recordCheckpoint(bound, "completion_observed", now);
          const result = this.admitCompletedTurn({bound, binding, runtimeSessionKey, assistantText: text,
            now: completed ? new Date(completed.updatedAt) : now});
          this.completed.set(runId, {runtimeSessionKey, sourceTurnId: bound.sourceTurnId,
            channel: bound.channel, ...(bound.replyToId ? {replyToId: bound.replyToId} : {}),
            bindingFingerprint: bound.bindingFingerprint, completedAt: now.getTime()});
          return result;
        }
      }
      if (sourceIndexes.length !== 1) {
        this.publishBoundGap(bound, "run_attached", "evidence_missing", now);
        throw new RuntimeAdapterError("TURN_NOT_FOUND", "terminal transcript does not contain exactly one bound source turn");
      }
      const terminalUserText = extractText(sourceIndexes[0]!.message!, 50_000);
      if (!terminalUserText || String(sanitizeEvidence(terminalUserText as unknown as JsonValue)) !== bound.userText) {
        this.publishBoundGap(bound, "run_attached", "identity_conflict", now);
        throw new RuntimeAdapterError("IDENTITY_CONFLICT", "terminal transcript source content changed after durable persistence");
      }
      const finals = new Set<string>();
      const unphased = new Set<string>();
      let toolPath = false;
      for (const value of messages.slice(sourceIndexes[0]!.index + 1)) {
        const message = row(value);
        // A queued/steered successor cannot supply this turn's outcome.
        if (message?.role === "user") break;
        if (message?.role !== "assistant") continue;
        const metadata = row(message.__openclaw);
        if ([metadata?.runId, message.runId].some(id => id != null && id !== runId)) continue;
        if (Array.isArray(message.content) && message.content.some(part =>
          ["toolCall", "tool_use", "function_call"].includes(part?.type))) {
          toolPath = true;
          continue;
        }
        if (metadata?.runTerminal === false || message.stopReason === "aborted"
          || [message.phase, message.channel].some(phase => phase != null && phase !== "final")) continue;
        const terminal = message.phase === "final" || message.channel === "final"
          || (metadata?.runTerminal === true && metadata.runId === runId);
        const text = extractText(message, 50_000);
        if (text) (terminal ? finals : unphased).add(text);
      }
      // Never resolve a tie by transcript position. Retain the single unmarked
      // reply used by ordinary providers, but never infer it after a tool call.
      const explicitFinal = finals.size === 1;
      const assistantText = explicitFinal ? [...finals][0]!
        : !toolPath && !finals.size && unphased.size === 1 ? [...unphased][0]! : "";
      if (this.options.completionMirrorFeed && this.options.completionMirrorFeed.enabled !== false
        && !explicitFinal && (toolPath || !assistantText) && bound.sessionId) {
        const agentId = runtimeSessionKey.match(/^agent:([^:]+):/)?.[1];
        if (!agentId) throw new RuntimeAdapterError("INVALID_TURN", "bound session has no agent identity");
        this.options.completionMirrorFeed.register({agentId, sessionKey: runtimeSessionKey, sessionId: bound.sessionId,
          candidateId: bound.candidateId, runId, sourceTurnId: bound.sourceTurnId});
        this.recordCheckpoint(bound, "completion_observed", now);
        return {status: "captured", sourceTurnId: bound.sourceTurnId};
      }
      // Successful runtime completion and the exact persisted user source have
      // already been verified. A tool-delivered/non-text reply need not appear
      // in this transcript. Preserve the source without inventing an outcome.
      const completionCheckpoint = this.recordCheckpoint(bound, "completion_observed", now);
      const completionAt = completionCheckpoint ? new Date(completionCheckpoint.updatedAt) : now;
      const result = this.admitCompletedTurn({ bound, binding, runtimeSessionKey, assistantText, now: completionAt });
      this.completed.set(runId, {
        runtimeSessionKey,
        sourceTurnId: bound.sourceTurnId,
        channel: bound.channel,
        ...(bound.replyToId ? { replyToId: bound.replyToId } : {}),
        bindingFingerprint: bound.bindingFingerprint,
        completedAt: completionAt.getTime(),
      });
      return result;
    } finally {
      this.runs.delete(runId);
    }
  }

  completeMessageSent(eventValue: unknown, contextValue: unknown): RuntimeAdapterResult {
    const now = this.now();
    this.sweep(now.getTime());
    const event = row(eventValue) ?? {};
    const context = row(contextValue) ?? {};
    const sourceReply = row(event.sourceReply);
    if (!sourceReply) return { status: "ignored", reason: "not_source_reply" };
    if (sourceReply.final !== true) return { status: "ignored", reason: "non_terminal_source_reply" };
    const runId = sharedToken("runId", event.runId, context.runId);
    const runtimeSessionKey = sharedToken("sessionKey", event.sessionKey, context.sessionKey);
    const bound = this.runs.get(runId) ?? this.boundFromDurableRun(runId, runtimeSessionKey);
    if (!bound) return { status: "ignored", reason: "unbound_run" };
    try {
      if (event.success !== true) {
        this.publishBoundGap(bound, "run_attached", "delivery_failed", now);
        return { status: "ignored", reason: "delivery_failed" };
      }
      const sourceTurnId = token("sourceTurnId", sourceReply.sourceTurnId);
      token("toolCallId", sourceReply.toolCallId);
      if (
        bound.runtimeSessionKey !== runtimeSessionKey ||
        (typeof context.sessionId === "string" && bound.sessionId !== context.sessionId) ||
        bound.sourceTurnId !== sourceTurnId
      ) {
        this.publishBoundGap(bound, "run_attached", "identity_conflict", now);
        throw new RuntimeAdapterError(
          "IDENTITY_CONFLICT",
          "delivered source reply does not match the bound run",
        );
      }
      const binding = this.options.resolveBinding(runtimeSessionKey);
      if (!binding || this.bindingFingerprint(binding) !== bound.bindingFingerprint) {
        if (!binding && this.missingBindingState(runtimeSessionKey) === "unavailable") {
          throw new RuntimeAdapterError("BINDING_UNAVAILABLE", "runtime observation binding is temporarily unavailable");
        }
        this.publishBoundGap(bound, "run_attached", "scope_revoked", now);
        throw new RuntimeAdapterError(
          "SCOPE_REVOKED",
          "runtime observation scope changed before admission",
        );
      }
      const assistantText = typeof event.content === "string"
        ? event.content.slice(0, 50_000).trim()
        : "";
      // A provider-settled final delivery may contain only an attachment.
      // The verified source remains useful even when no reply text is exposed.
      const deliveryMessageId = optionalToken("messageId", event.messageId);
      const completionCheckpoint = this.recordCheckpoint(bound, "completion_observed", now);
      const completionAt = completionCheckpoint ? new Date(completionCheckpoint.updatedAt) : now;
      return this.admitCompletedTurn({
        bound,
        binding,
        runtimeSessionKey,
        assistantText,
        now: completionAt,
        ...(deliveryMessageId ? { deliveryMessageId } : {}),
      });
    } finally {
      this.runs.delete(runId);
    }
  }

  recordMessageSent(eventValue: unknown, contextValue: unknown): RuntimeAdapterResult {
    const now = this.now();
    this.sweep(now.getTime());
    const event = row(eventValue) ?? {};
    const context = row(contextValue) ?? {};
    if (event.success !== true) return { status: "ignored", reason: "delivery_failed" };
    const runId = sharedOptionalToken("runId", event.runId, context.runId);
    if (!runId) return { status: "ignored", reason: "delivery_run_id_missing" };
    const runtimeSessionKey = sharedToken("sessionKey", event.sessionKey, context.sessionKey);
    const messageId = optionalToken("messageId", event.messageId);
    if (!messageId) return { status: "ignored", reason: "delivery_message_id_missing" };
    const completed = this.completed.get(runId) ?? (() => {
      const matches = this.admissionStore?.findOpenByRun(runId, ["ledger_admitted"])
        .filter(entry => entry.scope.runtimeSessionKey === runtimeSessionKey) ?? [];
      if (matches.length !== 1 || !matches[0]!.sourceTurnId) return undefined;
      const checkpoint = matches[0]!;
      return { runtimeSessionKey, sourceTurnId: checkpoint.sourceTurnId!, channel: checkpoint.channel,
        replyToId: checkpoint.replyToId ?? undefined, bindingFingerprint: checkpoint.bindingFingerprint };
    })();
    if (!completed) return { status: "ignored", reason: "unbound_completed_run" };
    if (completed.runtimeSessionKey !== runtimeSessionKey) {
      throw new RuntimeAdapterError("IDENTITY_CONFLICT", "delivered message crossed runtime sessions");
    }
    const binding = this.options.resolveBinding(runtimeSessionKey);
    if (!binding || this.bindingFingerprint(binding) !== completed.bindingFingerprint) {
      throw new RuntimeAdapterError("SCOPE_REVOKED", "runtime observation scope changed before delivery link");
    }
    if (!binding.recordTransportLink) return { status: "ignored", reason: "transport_link_disabled" };
    binding.recordTransportLink({
      scope: {
        workspaceId: binding.workspaceId,
        runtimeSessionKey,
        scopeClass: binding.scopeClass,
        scopeId: binding.scopeId,
      },
      channel: completed.channel,
      messageId,
      messageRole: "assistant",
      sourceTurnId: completed.sourceTurnId,
      ...(completed.replyToId ? { parentMessageId: completed.replyToId } : {}),
    });
    return { status: "attached", sourceTurnId: completed.sourceTurnId };
  }

  /** Called only with exact host-visible provenance validated by the feed. No
   * fake message-tool receipt or inferred transport delivery is manufactured. */
  completeNativeFinal(request: CompletionRequest, completion: NativeCompletion): RuntimeAdapterResult {
    const checkpoint = this.admissionStore?.readCheckpoint(request.candidateId as Digest);
    if (checkpoint && ["terminal_gap", "ledger_admitted"].includes(checkpoint.stage)) {
      return {status: "ignored", reason: checkpoint.stage};
    }
    const bound = this.runs.get(request.runId) ?? this.boundFromDurableRun(request.runId, request.sessionKey);
    if (!bound) return {status: "ignored", reason: "unbound_run"};
    if (request.agentId !== /^agent:([^:]+):/.exec(request.sessionKey)?.[1]
      || bound.candidateId !== request.candidateId || bound.sessionId !== request.sessionId
      || bound.sourceTurnId !== request.sourceTurnId || bound.runtimeSessionKey !== request.sessionKey
      || completion.kind !== "native_run_terminal" || completion.runId !== request.runId
      || completion.sourceTurnId !== request.sourceTurnId || !completion.entryId || !completion.sourceEntryId
      || !completion.sourceMirrorIdentity.endsWith(":prompt") || !completion.finalMirrorIdentity.endsWith(":assistant")
      || completion.sourceMirrorIdentity.slice(0, -7) !== completion.finalMirrorIdentity.slice(0, -10)
      || completion.sourceTextDigest !== sha256(bound.userText) || completion.text.length > 50000) {
      throw new RuntimeAdapterError("IDENTITY_CONFLICT", "native terminal does not match the exact bound source");
    }
    const now = this.now();
    if (checkpoint && Date.parse(checkpoint.expiresAt) <= now.getTime()) {
      this.publishGap(checkpoint, this.failureStage(checkpoint), "expired_before_completion", now);
      return {status: "ignored", reason: "expired_before_completion"};
    }
    const binding = this.options.resolveBinding(request.sessionKey);
    if (!binding || this.bindingFingerprint(binding) !== bound.bindingFingerprint) {
      if (!binding && this.missingBindingState(request.sessionKey) === "unavailable")
        throw new RuntimeAdapterError("BINDING_UNAVAILABLE", "native final binding temporarily unavailable");
      this.publishBoundGap(bound, "completion_observed", "scope_revoked", now);
      throw new RuntimeAdapterError("SCOPE_REVOKED", "native final scope changed");
    }
    const {text, ...provenance} = completion;
    const completed = this.recordCheckpoint(bound, "completion_observed", now);
    return this.admitCompletedTurn({bound, binding, runtimeSessionKey: request.sessionKey,
      assistantText: text, now: completed ? new Date(completed.updatedAt) : now, completion: provenance});
  }

  completeWithoutDeliveredFinal(request: CompletionRequest): RuntimeAdapterResult {
    const checkpoint = this.admissionStore?.readCheckpoint(request.candidateId as Digest);
    if (!checkpoint || checkpoint.stage !== "completion_observed") return {status:"ignored",reason:"completion_not_observed"};
    const bound = this.boundFromDurableRun(request.runId, request.sessionKey);
    if (!bound || bound.candidateId !== request.candidateId || bound.sessionId !== request.sessionId
      || bound.sourceTurnId !== request.sourceTurnId) throw new RuntimeAdapterError("IDENTITY_CONFLICT","pending final identity changed");
    const binding = this.options.resolveBinding(request.sessionKey);
    if (!binding || this.bindingFingerprint(binding) !== bound.bindingFingerprint) throw new RuntimeAdapterError("SCOPE_REVOKED","pending final scope changed");
    return this.admitCompletedTurn({bound,binding,runtimeSessionKey:request.sessionKey,assistantText:"",now:new Date(checkpoint.updatedAt)});
  }

  dropRun(runId: string | undefined): void {
    if (runId) this.runs.delete(runId);
  }

  stateCounts(): { pending: number; adopted: number; runs: number } {
    return { pending: this.pending.size, adopted: this.adopted.size, runs: this.runs.size };
  }

  reconcileCompleted(now = this.now()): { admitted: number; retained: number; terminal: number } {
    const result = { admitted: 0, retained: 0, terminal: 0 };
    for (const record of this.scanSpool().records.filter((entry) => entry.status === "completed")) {
      try {
        const outcome = this.admissionStore
          ? this.admissionStore.withCandidateDisposition(record.candidateId, () => this.reconcileCompletedRecord(record, now))
          : this.reconcileCompletedRecord(record, now);
        result[outcome]++;
      } catch {
        result.retained++;
      }
    }
    return result;
  }

  private reconcileCompletedRecord(record: RuntimeAdmissionSpoolRecordV1, now: Date): "admitted" | "retained" | "terminal" {
    const terminalGap = this.admissionStore?.readGapReceiptForCandidate(record.candidateId);
    if (terminalGap) {
      this.finishSpool(record, "terminal", now, `admission_gap_${terminalGap.reasonCode}`);
      return "terminal";
    }
    if (!record.source) return "retained";
    const checkpoint = this.admissionStore?.readCheckpoint(record.candidateId) ?? null;
    const binding = this.options.resolveBinding(record.runtimeSessionKey);
    const durableAdmission = this.durableAdmissionState(record.source);
    if (durableAdmission === "admitted") {
      this.finishSpool(record, "admitted", now, "ledger_admission_confirmed_after_recovery");
      this.markCheckpointAdmitted(record.candidateId, now);
      return "admitted";
    }
    if (durableAdmission === "partial") {
      if (!binding || this.bindingFingerprint(binding) !== record.bindingFingerprint) return "retained";
    } else if (durableAdmission === "unavailable") {
      return "retained";
    } else if (durableAdmission === "conflict") {
      if (!checkpoint) return "retained";
      this.publishCheckpointGapLocked(record.candidateId, "completion_observed", "identity_conflict", now);
      this.finishSpool(record, "terminal", now, "durable_admission_identity_conflict");
      return "terminal";
    }
    if (!binding) {
      if (this.missingBindingState(record.runtimeSessionKey) === "unavailable") return "retained";
      if (!checkpoint) return "retained";
      this.publishCheckpointGapLocked(record.candidateId, "completion_observed", "scope_revoked", now);
      this.finishSpool(record, "terminal", now, "scope_revoked_before_admission");
      return "terminal";
    }
    if (this.bindingFingerprint(binding) !== record.bindingFingerprint) {
      if (!checkpoint) return "retained";
      this.publishCheckpointGapLocked(record.candidateId, "completion_observed", "scope_revoked", now);
      this.finishSpool(record, "terminal", now, "scope_revoked_before_admission");
      return "terminal";
    }
    try {
      binding.admit(record.source, new Date(record.source.sourceCompletedAt), record.transport);
      this.finishSpool(record, "admitted", now, "ledger_admitted_after_recovery");
      this.markCheckpointAdmitted(record.candidateId, now);
      return "admitted";
    } catch {
      const afterFailure = this.durableAdmissionState(record.source);
      if (afterFailure === "admitted") {
        this.finishSpool(record, "admitted", now, "ledger_admission_confirmed_after_recovery");
        this.markCheckpointAdmitted(record.candidateId, now);
        return "admitted";
      }
      if (afterFailure === "partial" || afterFailure === "unavailable") return "retained";
      if (!checkpoint || Date.parse(checkpoint.expiresAt) > now.getTime()) return "retained";
      this.publishGapLocked(checkpoint, "completion_observed", afterFailure === "conflict" ? "identity_conflict" : "evidence_invalid", now);
      this.finishSpool(record, "terminal", now, afterFailure === "conflict" ? "durable_admission_identity_conflict" : "admission_retry_expired");
      return "terminal";
    }
  }

  listSpool(): RuntimeAdmissionSpoolRecordV1[] {
    return this.scanSpool().records;
  }

  scanSpool(): { records: RuntimeAdmissionSpoolRecordV1[]; corrupt: string[] } {
    if (!this.spoolRoot || !existsSync(this.spoolRoot)) return { records: [], corrupt: [] };
    const records: RuntimeAdmissionSpoolRecordV1[] = [];
    const corrupt: string[] = [];
    for (const name of readdirSync(this.spoolRoot).filter((entry) => /^[a-f0-9]{64}\.json$/.test(entry)).sort()) {
      try { records.push(this.readSpool(join(this.spoolRoot, name))); }
      catch { corrupt.push(join(this.spoolRoot, name)); }
    }
    return { records, corrupt };
  }

  reconcileOrphanedCheckpoints(
    now = this.now(),
    mode: "startup" | "periodic" = "startup",
  ): { admitted: number; gaps: number; retained: number; corrupt: number; errors: number } {
    const result = { admitted: 0, gaps: 0, retained: 0, corrupt: 0, errors: 0 };
    if (!this.admissionStore) return result;
    const scan = this.admissionStore.scanCheckpoints();
    result.corrupt = scan.corrupt.length;
    const spools = new Map(this.listSpool().map((record) => [record.candidateId, record]));
    for (const checkpoint of scan.records) {
      try {
        if (checkpoint.stage === "ledger_admitted" || checkpoint.stage === "terminal_gap") continue;
        const spool = spools.get(checkpoint.candidateId);
        if (spool?.status === "admitted") {
          this.markCheckpointAdmitted(checkpoint.candidateId, now);
          result.admitted++;
          continue;
        }
        if (spool?.status === "completed") { result.retained++; continue; }
        // Validate terminal receipts, durable expiry and current scope before
        // treating a checkpoint as recoverable. Neither startup nor cache
        // eviction proves that a host-owned run failed.
        if (!this.durableCheckpointPending(checkpoint, now)) { result.gaps++; continue; }
        if (Date.parse(checkpoint.expiresAt) > now.getTime()) {
          // The service map is a cache, not ownership. A restart or temporarily
          // unavailable active binding must not hide an exact durable wait.
          const durablePending = this.options.workspace && checkpoint.sessionId && checkpoint.runId && checkpoint.sourceTurnId
            ? CompletionMirrorFeed.hasDurablePending(join(this.options.workspace, "memory-state/memory-observation/v1/completion-mirrors"), {
                agentId: /^agent:([^:]+):/.exec(checkpoint.scope.runtimeSessionKey)?.[1] ?? "",
                sessionKey: checkpoint.scope.runtimeSessionKey, sessionId: checkpoint.sessionId,
                candidateId: checkpoint.candidateId, runId: checkpoint.runId, sourceTurnId: checkpoint.sourceTurnId,
              }) : false;
          if (durablePending || this.options.completionMirrorFeed?.hasPending(checkpoint.candidateId)) { result.retained++; continue; }
        }
        if (Date.parse(checkpoint.expiresAt) > now.getTime()) {
          result.retained++;
          continue;
        }
        const failureStage = checkpoint.stage === "completion_observed" ? "completion_observed" : checkpoint.stage;
        const reason = checkpoint.stage === "completion_observed"
          ? "evidence_missing"
          : mode === "startup" ? "restart_before_completion" : "expired_before_completion";
        this.publishGap(checkpoint, failureStage, reason, now);
        result.gaps++;
      } catch {
        result.errors++;
      }
    }
    return result;
  }

  private now(): Date { return this.options.now?.() ?? new Date(); }
  private stateTtlMs(): number { return this.options.stateTtlMs ?? 30 * 60 * 1_000; }

  private missingBindingState(runtimeSessionKey: string): "revoked" | "unavailable" {
    return this.options.classifyMissingBinding?.(runtimeSessionKey) ?? "revoked";
  }

  private durableAdmissionState(source: TrustedCompletedTurn): "absent" | "partial" | "admitted" | "conflict" | "unavailable" {
    if (!this.options.workspace) return "absent";
    try { return inspectMemoryObservationAdmission(this.options.workspace, source); }
    catch (error) {
      return error instanceof ObservationLedgerError && error.code === "CONTENT_CONFLICT"
        ? "conflict"
        : "unavailable";
    }
  }

  private sweep(nowMs: number): void {
    const cutoff = nowMs - this.stateTtlMs();
    const now = new Date(nowMs);
    if (this.admissionStore) for (const turn of [...this.pending.values(), ...this.adopted.values(), ...this.runs.values()]) {
      const durable = this.admissionStore.readCheckpoint(turn.candidateId);
      if (!durable) throw new RuntimeAdapterError("STATE_CORRUPT", "cached admission checkpoint is missing");
      if (!this.durableCheckpointPending(durable, now)) this.clearCandidate(turn.candidateId);
    }
    // Durable checkpoints own the recovery deadline. The short in-memory TTL
    // bounds caches only; exact late hooks rehydrate through AdmissionStore.
    for (const [key, value] of this.pending) if (value.observedAt < cutoff) {
      if (!this.admissionStore) this.publishBoundGap(value, "received", "expired_before_completion", now);
      this.pending.delete(key);
    }
    for (const [key, value] of this.adopted) if (value.observedAt < cutoff) {
      if (!this.admissionStore) this.publishBoundGap(value, "persisted", "expired_before_completion", now);
      this.adopted.delete(key);
    }
    for (const [key, value] of this.runs) if (value.attachedAt < cutoff) {
      if (!this.admissionStore) this.publishBoundGap(value, "run_attached", "expired_before_completion", now);
      this.runs.delete(key);
    }
    for (const [key, value] of this.completed) if (value.completedAt < cutoff) this.completed.delete(key);
  }

  /** Checks recovery eligibility, never invents a successful completion or
   * reopens an immutable terminal gap. Transient binding outages retain debt. */
  private durableCheckpointPending(checkpoint: AdmissionCheckpointV1, now: Date): boolean {
    if (["ledger_admitted", "terminal_gap"].includes(checkpoint.stage)) return false;
    const gap = this.admissionStore?.readGapReceiptForCandidate(checkpoint.candidateId);
    if (gap) {
      this.publishGap(checkpoint, gap.failureStage, gap.reasonCode, now);
      return false;
    }
    if (Date.parse(checkpoint.expiresAt) <= now.getTime()) {
      this.publishGap(checkpoint, this.failureStage(checkpoint), "expired_before_completion", now);
      return false;
    }
    const binding = this.options.resolveBinding(checkpoint.scope.runtimeSessionKey);
    if (!binding && this.missingBindingState(checkpoint.scope.runtimeSessionKey) === "unavailable") return true;
    if (!binding || this.bindingFingerprint(binding) !== checkpoint.bindingFingerprint) {
      this.publishGap(checkpoint, this.failureStage(checkpoint), "scope_revoked", now);
      throw new RuntimeAdapterError("SCOPE_REVOKED", "durable admission scope changed before recovery");
    }
    return true;
  }

  private pendingFromCheckpoint(checkpoint: AdmissionCheckpointV1): PendingTurn {
    return {
      candidateId: checkpoint.candidateId,
      ...(checkpoint.runId ? { runId: checkpoint.runId } : {}),
      runtimeSessionKey: checkpoint.scope.runtimeSessionKey,
      messageId: checkpoint.inboundMessageId,
      actorId: checkpoint.actorId,
      channel: checkpoint.channel,
      ...(checkpoint.replyToId ? { replyToId: checkpoint.replyToId } : {}),
      observedAt: Date.parse(checkpoint.createdAt),
      bindingFingerprint: checkpoint.bindingFingerprint,
    };
  }

  private adoptedFromCheckpoint(checkpoint: AdmissionCheckpointV1): AdoptedTurn {
    if (!checkpoint.sourceTurnId || !checkpoint.sourceText) {
      throw new RuntimeAdapterError("STATE_CORRUPT", "persisted admission checkpoint lacks source evidence");
    }
    return {
      ...this.pendingFromCheckpoint(checkpoint),
      ...(checkpoint.steerTargetRunId ? { steerTargetRunId: checkpoint.steerTargetRunId } : {}),
      sourceTurnId: checkpoint.sourceTurnId,
      userText: checkpoint.sourceText,
      senderIsOwner: true,
    };
  }

  private boundFromDurableRun(runId: string, runtimeSessionKey: string): BoundRun | null {
    if (!this.admissionStore) return null;
    const matches = this.admissionStore.findOpenByRun(runId, ["run_attached", "completion_observed"])
      .filter((entry) => entry.scope.runtimeSessionKey === runtimeSessionKey)
      .filter((entry) => this.durableCheckpointPending(entry, this.now()));
    if (matches.length > 1) {
      const now = this.now();
      for (const checkpoint of matches) {
        const failureStage: AdmissionFailureStage = checkpoint.stage === "completion_observed" ? "completion_observed" : "run_attached";
        this.publishGap(checkpoint, failureStage, "identity_ambiguous", now);
      }
      throw new RuntimeAdapterError("AMBIGUOUS_TURN", "multiple durable turns share one run identity");
    }
    if (!matches[0]) return null;
    const adopted = this.adoptedFromCheckpoint(matches[0]);
    return {
      ...adopted,
      runId,
      ...(matches[0].sessionId ? { sessionId: matches[0].sessionId } : {}),
      attachedAt: Date.parse(matches[0].updatedAt),
    };
  }

  private recordCheckpoint(
    turn: PendingTurn & Partial<Pick<AdoptedTurn, "sourceTurnId" | "userText">> & Partial<Pick<BoundRun, "runId" | "sessionId">>,
    stage: AdmissionCheckpointV1["stage"],
    now: Date,
    stripSource = false,
  ): AdmissionCheckpointV1 | null {
    if (!this.admissionStore) return null;
    const current = this.admissionStore.readCheckpoint(turn.candidateId);
    if (!current) throw new RuntimeAdapterError("STATE_CORRUPT", "durable admission checkpoint is missing");
    return this.admissionStore.recordCheckpoint({
      scope: current.scope,
      bindingFingerprint: turn.bindingFingerprint,
      channel: turn.channel,
      inboundMessageId: turn.messageId,
      actorId: turn.actorId,
      replyToId: turn.replyToId ?? null,
      sourceTurnId: turn.sourceTurnId ?? current.sourceTurnId,
      runId: turn.runId ?? current.runId,
      ...((turn as Partial<AdoptedTurn>).steerTargetRunId || current.steerTargetRunId
        ? { steerTargetRunId: (turn as Partial<AdoptedTurn>).steerTargetRunId ?? current.steerTargetRunId } : {}),
      sessionId: turn.sessionId ?? current.sessionId,
      sourceText: stripSource ? null : turn.userText ?? current.sourceText,
      stage,
      now,
    }).checkpoint;
  }

  private markCheckpointAdmitted(candidateId: Digest, now: Date): void {
    if (!this.admissionStore) return;
    const current = this.admissionStore.readCheckpoint(candidateId);
    if (!current || current.stage === "ledger_admitted") return;
    this.recordCheckpoint(this.turnFromCheckpoint(current), "ledger_admitted", now, true);
  }

  private publishCheckpointGap(candidateId: Digest, failureStage: AdmissionFailureStage, reasonCode: AdmissionGapReasonCode, now: Date): void {
    const checkpoint = this.admissionStore?.readCheckpoint(candidateId);
    if (checkpoint) this.publishGap(checkpoint, failureStage, reasonCode, now);
  }

  private publishCheckpointGapLocked(candidateId: Digest, failureStage: AdmissionFailureStage, reasonCode: AdmissionGapReasonCode, now: Date): void {
    const checkpoint = this.admissionStore?.readCheckpoint(candidateId);
    if (checkpoint) this.publishGapLocked(checkpoint, failureStage, reasonCode, now);
  }

  private publishBoundGap(
    turn: PendingTurn & Partial<Pick<AdoptedTurn, "sourceTurnId" | "userText">> & Partial<Pick<BoundRun, "runId" | "sessionId">>,
    failureStage: AdmissionFailureStage,
    reasonCode: AdmissionGapReasonCode,
    now: Date,
  ): void {
    this.publishCheckpointGap(turn.candidateId, failureStage, reasonCode, now);
    if (!this.admissionStore) this.clearCandidate(turn.candidateId);
  }

  private clearCandidate(candidateId: Digest): void {
    this.pending.delete(candidateId);
    this.adopted.delete(candidateId);
    for (const [runId, run] of this.runs) if (run.candidateId === candidateId) this.runs.delete(runId);
  }

  private publishGap(checkpoint: AdmissionCheckpointV1, failureStage: AdmissionFailureStage, reasonCode: AdmissionGapReasonCode, now: Date): void {
    if (!this.admissionStore) { this.clearCandidate(checkpoint.candidateId); return; }
    if (checkpoint.stage === "ledger_admitted" || checkpoint.stage === "terminal_gap") {
      this.clearCandidate(checkpoint.candidateId); return;
    }
    this.admissionStore.withCandidateDisposition(checkpoint.candidateId, () => {
      this.publishGapLocked(checkpoint, failureStage, reasonCode, now);
    });
  }

  private publishGapLocked(checkpoint: AdmissionCheckpointV1, failureStage: AdmissionFailureStage, reasonCode: AdmissionGapReasonCode, now: Date): void {
    if (!this.admissionStore) return;
    const current = this.admissionStore.readCheckpoint(checkpoint.candidateId);
    if (!current) return;
    if (current.stage === "ledger_admitted" || current.stage === "terminal_gap") {
      this.clearCandidate(checkpoint.candidateId); return;
    }
    const spool = this.scanSpool().records.find((record) => record.candidateId === checkpoint.candidateId && record.status === "completed");
    if (spool?.source) {
      const admission = this.durableAdmissionState(spool.source);
      if (admission === "admitted") {
        this.finishSpool(spool, "admitted", now, "ledger_admission_confirmed_before_gap");
        this.markCheckpointAdmitted(checkpoint.candidateId, now);
        return;
      }
      if (admission === "partial" || admission === "unavailable") return;
    }
    this.admissionStore.publishGapReceipt({
      checkpoint: current,
      failureStage: current.checkpointDigest === checkpoint.checkpointDigest ? failureStage : this.failureStage(current),
      reasonCode,
      terminalAt: now,
    });
    this.clearCandidate(checkpoint.candidateId);
  }

  private failureStage(checkpoint: AdmissionCheckpointV1): AdmissionFailureStage {
    return checkpoint.stage === "persisted" || checkpoint.stage === "run_attached" || checkpoint.stage === "completion_observed"
      ? checkpoint.stage
      : "received";
  }

  private turnFromCheckpoint(checkpoint: AdmissionCheckpointV1): PendingTurn & Partial<Pick<AdoptedTurn, "sourceTurnId" | "userText">> & Partial<Pick<BoundRun, "runId" | "sessionId">> {
    return {
      ...this.pendingFromCheckpoint(checkpoint),
      ...(checkpoint.sourceTurnId ? { sourceTurnId: checkpoint.sourceTurnId } : {}),
      ...(checkpoint.sourceText ? { userText: checkpoint.sourceText } : {}),
      ...(checkpoint.runId ? { runId: checkpoint.runId } : {}),
      ...(checkpoint.sessionId ? { sessionId: checkpoint.sessionId } : {}),
    };
  }

  private samePending(left: PendingTurn, right: PendingTurn): boolean {
    return left.runtimeSessionKey === right.runtimeSessionKey
      && left.messageId === right.messageId
      && left.actorId === right.actorId
      && left.channel === right.channel
      && left.replyToId === right.replyToId;
  }

  private admitCompletedTurn(params: {
    bound: BoundRun;
    binding: RuntimeObservationBinding;
    runtimeSessionKey: string;
    assistantText: string;
    now: Date;
    deliveryMessageId?: string;
    completion?: Omit<NativeCompletion, "text">;
  }): RuntimeAdapterResult {
    const scope: TrustedCompletedTurn["scope"] = {
      workspaceId: params.binding.workspaceId,
      runtimeSessionKey: params.runtimeSessionKey,
      scopeClass: params.binding.scopeClass,
      scopeId: params.binding.scopeId,
    };
    const replyContext = params.bound.replyToId && params.bound.replyToId !== params.binding.topicDomain?.topicId
      ? params.binding.resolveReplyContext?.({
        scope,
        channel: params.bound.channel,
        replyToId: params.bound.replyToId,
        maxPairs: MAX_REPLY_CONTEXT_PAIRS,
        now: params.now,
      }) ?? {
        status: "partial" as const,
        requestedReplyToId: params.bound.replyToId,
        maxPairs: MAX_REPLY_CONTEXT_PAIRS,
        pairs: [],
        reasonCode: "reply_resolver_unavailable",
      }
      : null;
    const episodeContext=!replyContext?.pairs.length ? params.binding.resolveEpisodeContext?.({scope,channel:params.bound.channel,
      before:new Date(params.bound.observedAt),now:params.now})??null : null;
    const evidenceDigest = sha256({
      sourceTurnId: params.bound.sourceTurnId,
      userText: params.bound.userText,
      assistantText: params.assistantText,
      ...(params.completion ? {completion: params.completion} : {}),
      ...(replyContext ? { replyContext } : {}),
      ...(episodeContext?.pairs.length ? { episodeContext } : {}),
    });
    const source: TrustedCompletedTurn = {
      sourceTurnId: params.bound.sourceTurnId,
      scope,
      sourceCompletedAt: params.now.toISOString(),
      authority: this.options.authority,
      evidenceRefs: [
        { kind: "source-turn", ref: params.bound.sourceTurnId, digest: evidenceDigest },
        ...([...(replyContext?.pairs??[]),...(episodeContext?.pairs??[])].map((pair) => ({
          kind: "message" as const,
          ref: `${params.runtimeSessionKey}#${pair.transportMessageId}`,
          digest: pair.evidenceDigest,
        })) ?? []),
      ],
      redactedEvidence: sanitizeEvidence({
        source: { role: "user", text: params.bound.userText,
          observedAt: new Date(params.bound.observedAt).toISOString(),
          messageId: params.bound.messageId,
          ...(params.bound.replyToId && params.bound.replyToId !== params.binding.topicDomain?.topicId
            ? { replyToMessageId: params.bound.replyToId } : {}),
          ...(groupDomainOf(params.binding) ? { actorId: params.bound.actorId, attribution: "speaker-only" } : {}) },
        outcome: { role: "assistant", text: params.assistantText,
          ...(params.assistantText && params.completion ? {status: "reported_not_verified"} : {}),
          ...(!params.assistantText ? { status: "unknown", reasonCode: "assistant_text_unavailable" } : {}) },
        ...(params.completion ? {completion: params.completion} : {}),
        ...(replyContext ? { replyContext } : {}),
        ...(episodeContext?.pairs.length ? { episodeContext } : {}),
      } as unknown as JsonValue),
      trustedInputs: [
        "completed-source-turn",
        "runtime-session-key",
        "workspace-binding",
        "source-completion-time",
      ],
    };
    const transport = {
      channel: params.bound.channel,
      inboundMessageId: params.bound.messageId,
      ...(params.bound.replyToId ? { parentMessageId: params.bound.replyToId } : {}),
      ...(params.deliveryMessageId ? { deliveryMessageId: params.deliveryMessageId } : {}),
    };
    const admit = (): RuntimeAdapterResult => {
      if (this.admissionStore?.readGapReceiptForCandidate(params.bound.candidateId)) {
        throw new RuntimeAdapterError("TERMINAL_DISPOSITION", "runtime candidate already has a terminal gap disposition");
      }
      const spool = this.persistCompletedSpool(source, params.bound.candidateId, params.bound.bindingFingerprint, transport, params.now);
      this.options.fault?.("after_completed_spool");
      const result = params.binding.admit(source, params.now, transport);
      this.options.fault?.("after_admission");
      if (spool) this.finishSpool(spool, "admitted", params.now, "ledger_admitted");
      this.recordCheckpoint(params.bound, "ledger_admitted", params.now, true);
      return {
        status: "admitted",
        sourceTurnId: params.bound.sourceTurnId,
        result,
      };
    };
    return this.admissionStore
      ? this.admissionStore.withCandidateDisposition(params.bound.candidateId, admit)
      : admit();
  }

  private persistCompletedSpool(
    source: TrustedCompletedTurn,
    candidateId: Digest,
    bindingFingerprint: Digest,
    transport: RuntimeAdmissionSpoolRecordV1["transport"],
    now: Date,
  ): RuntimeAdmissionSpoolRecordV1 | null {
    if (!this.spoolRoot) return null;
    const sealedPayloadDigest = sha256({ source, transport, bindingFingerprint } as unknown as JsonValue);
    const path = this.spoolPath(source.sourceTurnId);
    if (existsSync(path)) {
      const current = this.readSpool(path);
      if (current.sourceTurnId !== source.sourceTurnId || current.candidateId !== candidateId
        || current.sealedPayloadDigest !== sealedPayloadDigest) {
        throw new RuntimeAdapterError("IDENTITY_CONFLICT", "completed source identity has different durable admission content");
      }
      if (current.status === "terminal") {
        throw new RuntimeAdapterError("SCOPE_REVOKED", "durable completed source already has a terminal disposition");
      }
      return current;
    }
    const record: RuntimeAdmissionSpoolRecordV1 = {
      schema: RUNTIME_ADMISSION_SPOOL_SCHEMA,
      candidateId,
      sourceTurnId: source.sourceTurnId,
      runtimeSessionKey: source.scope.runtimeSessionKey,
      bindingFingerprint,
      source,
      transport,
      payloadDigest: sealedPayloadDigest,
      sealedPayloadDigest,
      status: "completed",
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      admittedAt: null,
      terminalAt: null,
      reasonCode: null,
    };
    if (this.writeInitialSpool(path, record)) return record;
    const current = this.readSpool(path);
    if (current.sourceTurnId !== source.sourceTurnId || current.candidateId !== candidateId
      || current.sealedPayloadDigest !== sealedPayloadDigest) {
      throw new RuntimeAdapterError("IDENTITY_CONFLICT", "completed source identity has different durable admission content");
    }
    return current;
  }

  private finishSpool(
    record: RuntimeAdmissionSpoolRecordV1,
    status: "admitted" | "terminal",
    now: Date,
    reasonCode: string,
  ): void {
    if (!this.spoolRoot) return;
    const next: RuntimeAdmissionSpoolRecordV1 = {
      ...record,
      source: null,
      status,
      updatedAt: now.toISOString(),
      admittedAt: status === "admitted" ? now.toISOString() : null,
      terminalAt: status === "terminal" ? now.toISOString() : null,
      reasonCode,
    };
    next.payloadDigest = sha256({
      source: next.source,
      transport: next.transport,
      bindingFingerprint: next.bindingFingerprint,
    } as unknown as JsonValue);
    this.writeSpool(this.spoolPath(record.sourceTurnId), next);
  }

  private spoolPath(sourceTurnId: string): string {
    if (!this.spoolRoot || !/^channel-user:v1:[a-f0-9]{64}$/.test(sourceTurnId)) {
      throw new RuntimeAdapterError("INVALID_TURN", "durable source identity is invalid");
    }
    return join(this.spoolRoot, `${sourceTurnId.slice(-64)}.json`);
  }

  private readSpool(path: string): RuntimeAdmissionSpoolRecordV1 {
    let value: RuntimeAdmissionSpoolRecordV1 | LegacyRuntimeAdmissionSpoolRecordV1;
    try { value = JSON.parse(readFileSync(path, "utf8")) as RuntimeAdmissionSpoolRecordV1 | LegacyRuntimeAdmissionSpoolRecordV1; }
    catch { throw new RuntimeAdapterError("STATE_CORRUPT", "durable admission spool is unreadable"); }
    const record = value.schema === LEGACY_RUNTIME_ADMISSION_SPOOL_SCHEMA
      ? this.migrateLegacySpool(path, value)
      : value;
    if (record.schema !== RUNTIME_ADMISSION_SPOOL_SCHEMA
      || !/^sha256:[a-f0-9]{64}$/.test(record.candidateId)
      || !/^channel-user:v1:[a-f0-9]{64}$/.test(record.sourceTurnId)
      || (record.source !== null && record.runtimeSessionKey !== record.source.scope?.runtimeSessionKey)
      || (record.status === "completed" && record.source === null)
      || !/^sha256:[a-f0-9]{64}$/.test(record.sealedPayloadDigest)
      || record.payloadDigest !== sha256({
        source: record.source,
        transport: record.transport,
        bindingFingerprint: record.bindingFingerprint,
      } as unknown as JsonValue)) {
      throw new RuntimeAdapterError("STATE_CORRUPT", "durable admission spool failed validation");
    }
    return record;
  }

  private migrateLegacySpool(path: string, legacy: LegacyRuntimeAdmissionSpoolRecordV1): RuntimeAdmissionSpoolRecordV1 {
    const legacyDigest = sha256({
      source: legacy.source,
      transport: legacy.transport,
      bindingFingerprint: legacy.bindingFingerprint,
    } as unknown as JsonValue);
    if (legacy.payloadDigest !== legacyDigest
      || legacy.runtimeSessionKey !== legacy.source?.scope?.runtimeSessionKey
      || !/^channel-user:v1:[a-f0-9]{64}$/.test(legacy.sourceTurnId)
      || legacy.sourceTurnId !== legacy.source?.sourceTurnId
      || !/^sha256:[a-f0-9]{64}$/.test(legacy.bindingFingerprint)) {
      throw new RuntimeAdapterError("STATE_CORRUPT", "legacy durable admission spool failed validation");
    }
    const sanitizedSource: TrustedCompletedTurn = {
      ...legacy.source,
      redactedEvidence: sanitizeEvidence(legacy.source.redactedEvidence),
    };
    const candidateId = deriveAdmissionCandidateId({
      workspaceId: sanitizedSource.scope.workspaceId,
      runtimeSessionKey: legacy.runtimeSessionKey,
      channel: legacy.transport.channel,
      inboundMessageId: legacy.transport.inboundMessageId,
    });
    const sealedPayloadDigest = sha256({
      source: sanitizedSource,
      transport: legacy.transport,
      bindingFingerprint: legacy.bindingFingerprint,
    } as unknown as JsonValue);
    const migrated: RuntimeAdmissionSpoolRecordV1 = {
      ...legacy,
      schema: RUNTIME_ADMISSION_SPOOL_SCHEMA,
      candidateId,
      source: legacy.status === "completed" ? sanitizedSource : null,
      sealedPayloadDigest,
      payloadDigest: sha256({
        source: legacy.status === "completed" ? sanitizedSource : null,
        transport: legacy.transport,
        bindingFingerprint: legacy.bindingFingerprint,
      } as unknown as JsonValue),
    };
    this.writeSpool(path, migrated);
    return migrated;
  }

  private writeSpool(path: string, record: RuntimeAdmissionSpoolRecordV1): void {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.tmp-${process.pid}-${randomUUID()}`;
    const descriptor = openSync(temp, "wx", 0o600);
    try { writeFileSync(descriptor, `${JSON.stringify(record, null, 2)}\n`, "utf8"); fsyncSync(descriptor); }
    finally { closeSync(descriptor); }
    renameSync(temp, path);
    flushDirectory(dirname(path));
  }

  private writeInitialSpool(path: string, record: RuntimeAdmissionSpoolRecordV1): boolean {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.tmp-${process.pid}-${randomUUID()}`;
    const descriptor = openSync(temp, "wx", 0o600);
    try { writeFileSync(descriptor, `${JSON.stringify(record, null, 2)}\n`, "utf8"); fsyncSync(descriptor); }
    finally { closeSync(descriptor); }
    try { linkSync(temp, path); }
    catch (error: any) {
      unlinkSync(temp);
      if (error?.code === "EEXIST") return false;
      throw error;
    }
    unlinkSync(temp);
    flushDirectory(dirname(path));
    return true;
  }

  private bindingFingerprint(binding: RuntimeObservationBinding): Digest {
    return sha256({
      workspaceId: binding.workspaceId,
      scopeClass: binding.scopeClass,
      scopeId: binding.scopeId,
      requireOwner: binding.requireOwner,
      ...(binding.topicDomain ? { topicDomain: binding.topicDomain } : {}),
      ...(binding.groupDomain ? { groupDomain: binding.groupDomain } : {}),
      allowedChannels: [...binding.allowedChannels].sort(),
    });
  }
}

export function observationRuntimeAdapterError(error: unknown): { code: string; message: string } {
  if (error instanceof ObservationHookIdentityError) return observationHookIdentityDiagnostic(error);
  if (error instanceof RuntimeAdapterError || error instanceof ObservationLedgerError) {
    return { code: error.code, message: error.message.replace(/[\r\n]+/g, " ").slice(0, 500) };
  }
  return { code: "RUNTIME_ADAPTER_FAILED", message: "runtime observation adapter failed closed" };
}
