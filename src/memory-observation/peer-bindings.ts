import { join } from "node:path";
import { readFileSync, realpathSync } from "node:fs";
import { resolveExactDomainBinding } from "../context-delivery/domain-source.ts";
import { parseAccountDirectKey } from "../session-key.ts";
import type { MemoryObservationBindingV1 } from "./projection.ts";

export const PEER_PROJECTION_SCHEMA = "engram.memory-observation-rollout.v7" as const;

export function validPeerBinding(binding: MemoryObservationBindingV1, workspaceId?: string): boolean {
  return parseAccountDirectKey(binding.runtimeSessionKey)?.agentId !== "main" && exactPeer(binding, workspaceId);
}

function exactPeer(binding: MemoryObservationBindingV1, workspaceId?: string): boolean {
  const peer = parseAccountDirectKey(binding.runtimeSessionKey);
  return Boolean(peer && (!workspaceId || peer.agentId === workspaceId)
    && binding.scopeClass === "project" && binding.requireOwner === false
    && !binding.topicDomain && !binding.groupDomain
    && typeof binding.scopeId === "string" && binding.scopeId.startsWith(`domain:${peer.agentId}:`)
    && binding.allowedChannels?.length === 1 && binding.allowedChannels[0] === "telegram");
}

export function configuredPeerBinding(workspace: string, workspaceId: string, runtimeSessionKey: string): MemoryObservationBindingV1 {
  const peer = parseAccountDirectKey(runtimeSessionKey);
  if (!peer || peer.agentId === "main" || peer.agentId !== workspaceId) throw new Error("expected an account-scoped non-main Telegram DM");
  return domainBinding(workspace, workspaceId, runtimeSessionKey);
}

function domainBinding(workspace: string, workspaceId: string, runtimeSessionKey: string): MemoryObservationBindingV1 {
  const peer = parseAccountDirectKey(runtimeSessionKey)!;
  const domain = resolveExactDomainBinding({ workspace, workspaceId, scope: {
    sessionKey: runtimeSessionKey, agentId: peer.agentId, actorId: peer.chatId, accountId: peer.accountId, kind: "peer-direct",
  } });
  if (domain?.domainType !== "peer-direct") throw new Error("expected an active exact peer-direct domain");
  return { runtimeSessionKey, scopeClass: "project", scopeId: `domain:${workspaceId}:${domain.domainName}`,
    requireOwner: false, allowedChannels: ["telegram"] };
}

// v7 remains non-main. Only a mixed main projection may use these bindings.
export function isMainPeer(binding: MemoryObservationBindingV1): boolean {
  return exactPeer(binding, "main") && binding.gatewayProfileId === undefined && binding.routeRef === undefined;
}

export function configuredMainPeers(workspace: string): MemoryObservationBindingV1[] {
  const config = JSON.parse(readFileSync(join(workspace, "engram.json"), "utf8"));
  const keys: unknown = config.memoryObservation?.mainPeerSessionKeys;
  if (config.workspace?.id !== "main" || !Array.isArray(keys) || !keys.length || new Set(keys).size !== keys.length)
    throw new Error("main peer enrollment requires an explicit list of unique keys");
  const peers = keys.map(key => {
    if (typeof key !== "string" || parseAccountDirectKey(key)?.agentId !== "main" || key !== key.toLowerCase())
      throw new Error("expected an exact account-scoped main Telegram DM");
    return domainBinding(workspace, "main", key);
  });
  if (new Set(peers.map(b => b.scopeId)).size !== peers.length) throw new Error("duplicate main peer domain");
  return peers.sort((a, b) => a.runtimeSessionKey.localeCompare(b.runtimeSessionKey));
}

export function assertMainPeers(workspace: string, bindings: MemoryObservationBindingV1[]): void {
  const expected = configuredMainPeers(workspace);
  if (expected.length !== bindings.length || expected.some(peer => !bindings.some(b =>
    isMainPeer(b) && b.runtimeSessionKey === peer.runtimeSessionKey && b.scopeId === peer.scopeId)))
    throw new Error("main peer enrollment changed");
}

export function assertPeerDomains(workspace: string, workspaceId: string, bindings: MemoryObservationBindingV1[]): void {
  if (new Set(bindings.map(binding => binding.scopeId)).size !== bindings.length) throw new Error("duplicate peer domain");
  for (const binding of bindings) {
    if (!validPeerBinding(binding, workspaceId)
      || configuredPeerBinding(workspace, workspaceId, binding.runtimeSessionKey).scopeId !== binding.scopeId) {
      throw new Error("peer domain binding changed");
    }
  }
}

export function assertPeerHostRoutes(config: any, workspace: string, workspaceId: string, bindings: MemoryObservationBindingV1[]): void {
  const entries = config?.agents?.entries;
  const agent = Array.isArray(entries) ? entries.find(entry => entry.id === workspaceId) : entries?.[workspaceId];
  if (!agent?.workspace || realpathSync(agent.workspace) !== realpathSync(workspace)) throw new Error("peer workspace mismatch");
  for (const binding of bindings) {
    const peer = parseAccountDirectKey(binding.runtimeSessionKey);
    if (!peer || !(workspaceId === "main" ? isMainPeer(binding) : validPeerBinding(binding, workspaceId))) throw new Error("invalid peer route binding");
    const routes = (config.bindings ?? []).filter((route: any) => route.match?.channel === "telegram"
      && route.match.peer?.kind === "direct" && String(route.match.peer.id) === peer.chatId
      && (route.match.accountId === peer.accountId || route.match.accountId === "*" || !route.match.accountId));
    if (workspaceId === "main" && routes.some((route: any) =>
      Object.keys(route.match).some(k => !["channel", "accountId", "peer"].includes(k))
      || route.match.peer.id !== peer.chatId))
      throw new Error("main peer route must be unconditional and exact");
    if (routes.length !== 1 || routes[0].agentId !== workspaceId || (routes[0].type ?? "route") !== "route"
      || routes[0].match.accountId !== peer.accountId || routes[0].session?.dmScope !== "per-account-channel-peer") {
      throw new Error("expected one explicit account-scoped Telegram DM route");
    }
  }
}
