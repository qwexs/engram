import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isProfileSession, readSessionDomains, validGatewayProfile } from "../src/domain-sessions.ts";

// Both plugins verify independently. Neither a client-supplied profile nor an
// already bound session key proves who is sending this particular message.
export async function confirmedProfile(runtime: any, event: any, ctx: any, purpose: "enroll" | "deliver" | "complete",
  readFacts = readTranscript) {
  const { agentId, sessionKey, sessionId, workspaceDir, runId } = ctx;
  if (ctx.trigger !== "user" || ctx.incognito || !sessionId || typeof runId !== "string" || !runId
    || !isProfileSession(sessionKey, agentId)) return;
  const final = purpose === "complete" ? ctx.completedTurn : undefined;
  if (purpose === "complete" && (event.success !== true || event.runId !== runId || ctx.turnTainted !== false
    || final?.sessionId !== sessionId || !final.entryId)) return;
  const workspace = realpathSync(workspaceDir);
  if (workspace !== realpathSync(runtime.agent.resolveAgentWorkspaceDir(runtime.config.current(), agentId))) return;
  const registry = readSessionDomains(workspace, agentId);
  if (!registry.routes.size || registry.owners.has(sessionKey) !== (purpose !== "enroll")) return;
  const bound = registry.owners.get(sessionKey);
  if (purpose !== "enroll" && !bound) return;
  // The trusted ingress chooses the route. This checksum only detects a
  // mismatched session or submission, it does not authenticate a caller.
  const ticket = /^d1-([a-f0-9]{32})-([a-f0-9]{24})-([a-f0-9]{32})$/.exec(runId);
  if (!ticket) return;
  const routeRef = ticket[1]!;
  if (createHash("sha256").update(JSON.stringify([routeRef, ticket[2], sessionKey, sessionId]))
    .digest("hex").slice(0, 32) !== ticket[3]) return;
  const domainName = registry.routes.get(routeRef);
  if (!domainName || (bound && bound !== domainName)) return;
  const domain = registry.domain(domainName);
  if (!domain || domain.routeRef !== routeRef) return;
  if (JSON.parse(readFileSync(join(workspace, "engram.json"), "utf8")).workspace?.id !== agentId) return;

  const pair = await readPair(event, ctx, final, readFacts);
  if (!pair) return;
  const { sender, messageId, message, response } = pair;
  if (domain.gatewayProfileId !== sender.id) return;

  // Read ownership last, including explicit transfers after creation.
  const entry = await runtime.agent.session.getSessionEntryAsync({ agentId, sessionKey, readConsistency: "latest" });
  const creator = entry?.createdActor;
  const owner = entry?.owner === undefined ? creator : entry.owner?.actor;
  if (entry?.sessionId !== sessionId || entry.incognito || entry.forkSource || entry.createdVia !== "operator" || entry.chatType !== "direct"
    || creator?.source !== "profile" || creator.type !== "human" || creator.delegatedBy || creator.id !== sender.id
    || owner?.type !== "human" || owner.id !== sender.id || owner.delegatedBy) return;
  return { workspace, agentId, sessionKey, domainName, profileId: sender.id,
    routeRef,
    ...(final ? { turn: { messageId, message, response } } : {}) };
}

async function readTranscript(target: any, query: any) {
  const sdk = await import("openclaw/plugin-sdk/session-transcript-runtime");
  return sdk.withSessionTranscriptWrite(target, (storage: any) => storage.readMessageFacts(query));
}

async function readPair(event: any, ctx: any, final: any, readFacts: typeof readTranscript) {
  const { agentId, sessionKey, sessionId, runId } = ctx;
  // The host persists this exact user key on chat.send runs. An explicit
  // currentUserMessageId must agree with the key or the SDK entry anchor.
  const current = event.currentUserMessageId;
  if (current !== undefined && (typeof current !== "string" || !current)) return;
  const messageId = runId + ":user";
  const facts = await readFacts({ agentId, sessionKey, sessionId }, {
    idempotencyKeys: [messageId], activeBranchOnly: true, ...(final && { sourceRunId: runId }),
  });
  const message = facts.messagesByIdempotencyKey.get(messageId);
  if (message?.role !== "user" || (current !== undefined && current !== messageId
    && current !== facts.anchorsByIdempotencyKey.get(messageId)?.entryId)) return;
  let response;
  if (final) {
    // Drop ambiguous turns if another user intervened before completion.
    const user = event.messages?.findLast((m: any) => m.role === "user");
    if (user?.idempotencyKey !== messageId || message.__openclaw?.steerTargetRunId) return;
    response = facts.sourceEvents?.find((row: any) => row.id === final.entryId)?.message;
    if (response?.role !== "assistant" || response.__openclaw?.runId !== runId
      || response.stopReason !== "stop" || response.__openclaw.runTerminal === false
      || (response.phase ?? response.channel ?? "final") !== "final") return;
  }
  const sender = message?.__openclaw?.senderIdentity;
  const origin = message?.__openclaw?.requesterOrigin;
  const delivery = message?.__openclaw?.chatSendDelivery;
  if (delivery?.deliver !== false || delivery.originatingChannel || delivery.originatingTo
    || delivery.originatingAccountId || delivery.originatingThreadId) return;
  if (message?.provenance?.kind !== "external_user" || sender?.type !== "profile" || !validGatewayProfile(sender.id)
    || origin?.operatorProfileId !== sender.id || origin.sessionKey !== sessionKey || origin.chatType !== "direct"
    || origin.delegatedCreatorProfileId !== undefined) return;
  return { messageId, message, response, sender, origin };
}

export function isTopicInput(ctx: any) {
  return !!process.env.ENGRAM_TOPIC_AUTHORS_FILE && ctx?.channel === "webchat"
    && typeof ctx.runId === "string" && ctx.runId.startsWith("t1.")
    && /^agent:[a-zA-Z0-9._-]+:telegram:group:-[1-9]\d*(?::topic:[1-9]\d*)?$/.test(ctx.sessionKey);
}

// Only a trusted ingress can attest the individual behind a shared profile.
// Re-read both the session and the operator's mapping at completion.
export async function confirmedTopicInput(runtime: any, event: any, ctx: any, purpose: "deliver" | "complete",
  readFacts = readTranscript) {
  if (!isTopicInput(ctx)) return;
  const { agentId, sessionKey, sessionId, workspaceDir, runId } = ctx;
  const ticket = /^t1\.([\w-]{16})\.([\w-]{16})\.([\w-]{86})$/.exec(runId);
  if (!ticket || ctx.trigger !== "user" || ctx.incognito || !sessionId || sessionKey.split(":")[1] !== agentId) return;
  const final = purpose === "complete" ? ctx.completedTurn : undefined;
  if (purpose === "complete" && (event.success !== true || (event.runId !== undefined && event.runId !== runId)
    || ctx.turnTainted !== false || final?.sessionId !== sessionId || !final.entryId)) return;
  const workspace = realpathSync(workspaceDir);
  if (workspace !== realpathSync(runtime.agent.resolveAgentWorkspaceDir(runtime.config.current(), agentId))) return;
  const pair = await readPair(event, ctx, final, readFacts);
  if (!pair || pair.origin.messageProvider !== "webchat" || pair.message.__openclaw.transport?.channel) return;
  const entry = await runtime.agent.session.getSessionEntryAsync({ agentId, sessionKey, readConsistency: "latest" });
  if (entry?.sessionId !== sessionId || entry.incognito || entry.forkSource) return;
  const rule = JSON.parse(readFileSync(process.env.ENGRAM_TOPIC_AUTHORS_FILE!, "utf8"))[sessionKey];
  const [, ref, nonce, encoded] = ticket;
  const actorId = rule?.actors?.[ref!];
  if (rule?.profileId !== pair.sender.id || typeof actorId !== "string" || !/^[1-9]\d{0,15}$/.test(actorId)) return;
  const content = pair.message.content;
  const text = Array.isArray(content) && content.length === 1 && content[0]?.type === "text"
    ? content[0].text : content;
  if (typeof text !== "string" || !text.trim() || typeof rule.publicKey !== "string") return;
  const key = createPublicKey(rule.publicKey);
  const signature = Buffer.from(encoded!, "base64url");
  const payload = JSON.stringify(["atlas:topic-input:v1", ref, nonce, sessionKey, sessionId, text]);
  if (key.asymmetricKeyType !== "ed25519" || signature.toString("base64url") !== encoded
    || !verify(null, Buffer.from(payload), key, signature)) return;
  return { workspace, agentId, actorId, turn: { ...pair, message: { ...pair.message, content: text } } };
}
