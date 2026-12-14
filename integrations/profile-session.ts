import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isProfileSession, readSessionDomains, validGatewayProfile } from "../src/domain-sessions.ts";

// Both plugins verify independently. Neither a client-supplied profile nor an
// already bound session key proves who is sending this particular message.
export async function confirmedProfile(runtime: any, event: any, ctx: any, purpose: "enroll" | "deliver" | "complete",
  readFacts = async (target: any, query: any) => {
    const sdk = await import("openclaw/plugin-sdk/session-transcript-runtime");
    // OpenClaw serializes indexed reads with transcript updates. Never append or rewrite here.
    return sdk.withSessionTranscriptWrite(target, (storage: any) => storage.readMessageFacts(query));
  }) {
  const { agentId, sessionKey, sessionId, workspaceDir, runId } = ctx;
  if (ctx.trigger !== "user" || ctx.incognito || !sessionId || typeof runId !== "string" || !runId
    || !isProfileSession(sessionKey, agentId)) return;
  const final = purpose === "complete" ? ctx.completedTurn : undefined;
  if (purpose === "complete" && (event.success !== true || event.runId !== runId || ctx.turnTainted !== false
    || final?.sessionId !== sessionId || !final.entryId)) return;
  const workspace = realpathSync(workspaceDir);
  if (workspace !== realpathSync(runtime.agent.resolveAgentWorkspaceDir(runtime.config.current(), agentId))) return;
  const registry = readSessionDomains(workspace, agentId);
  if ((!registry.profiles.size && !registry.routes.size) || registry.owners.has(sessionKey) !== (purpose !== "enroll")) return;
  const bound = registry.owners.get(sessionKey);
  if (purpose !== "enroll" && (!bound || !registry.domain(bound)?.gatewayProfileId)) return;
  if (JSON.parse(readFileSync(join(workspace, "engram.json"), "utf8")).workspace?.id !== agentId) return;

  // The host persists this exact user key on dashboard runs. An explicit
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
  // The trusted ingress chooses the route. This checksum only detects a
  // mismatched session or submission, it does not authenticate a caller.
  const ticket = registry.profiles.has(sender.id) ? null : /^d1-([a-f0-9]{32})-([a-f0-9]{24})-([a-f0-9]{32})$/.exec(runId);
  const routeRef = ticket?.[1];
  if (ticket && createHash("sha256").update(JSON.stringify([routeRef, ticket[2], sessionKey, sessionId]))
    .digest("hex").slice(0, 32) !== ticket[3]) return;
  const domainName = routeRef ? registry.routes.get(routeRef) : registry.profiles.get(sender.id);
  if (!domainName || (bound && bound !== domainName)) return;
  const domain = registry.domain(domainName);
  if (!domain || domain.gatewayProfileId !== sender.id || domain.routeRef !== routeRef) return;

  // Read ownership last, including explicit transfers after creation.
  const entry = await runtime.agent.session.getSessionEntryAsync({ agentId, sessionKey, readConsistency: "latest" });
  const creator = entry?.createdActor;
  const owner = entry?.owner === undefined ? creator : entry.owner?.actor;
  if (entry?.sessionId !== sessionId || entry.incognito || entry.forkSource || entry.createdVia !== "operator" || entry.chatType !== "direct"
    || creator?.source !== "profile" || creator.type !== "human" || creator.delegatedBy || creator.id !== sender.id
    || owner?.type !== "human" || owner.id !== sender.id || owner.delegatedBy) return;
  return { workspace, agentId, sessionKey, domainName, profileId: sender.id,
    ...(routeRef ? { routeRef } : {}),
    ...(final ? { turn: { messageId, message, response } } : {}) };
}
