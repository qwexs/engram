import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { splitCanonicalSessionKey } from "./session-key.ts";

// A full host key is the identity. Never match a lossy filesystem segment,
// a family selector, or a built-in route with its own admission policy.
export function isProjectSession(key: string, agentId: string): boolean {
  const prefix = `agent:${agentId}:`;
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(agentId) || !key.startsWith(prefix)) return false;
  const suffix = key.slice(prefix.length);
  return key.length <= 512 && /^[a-zA-Z0-9_][a-zA-Z0-9_.@-]*(?::[a-zA-Z0-9_][a-zA-Z0-9_.@-]*)*$/.test(suffix)
    && !/^(?:main|telegram|cron|subagent|acp|heartbeat)(?:$|[:-])/i.test(suffix);
}

type DomainEntry = {
  type?: unknown; topic?: unknown; group?: unknown; peer?: unknown;
  sessionRoute?: { sender: string; ref: string };
  archived?: unknown; pending?: unknown; enabled?: unknown; sessionKeys?: unknown; gatewayProfileId?: unknown;
};

export function isProfileSession(key: unknown, agentId: string): key is string {
  return typeof key === "string" && agentId !== "main" && isProjectSession(key, agentId)
    && /^dashboard:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(key.slice(`agent:${agentId}:`.length));
}

export function validGatewayProfile(id: unknown): id is string {
  return typeof id === "string" && id !== "gateway-owner" && /^[^\s\p{Cc}]{1,128}$/u.test(id);
}

export function projectSessionKeys(entry: DomainEntry | undefined, agentId: string): string[] {
  const keys = entry?.sessionKeys === undefined ? [] : entry.sessionKeys;
  if (entry?.type !== "dev-project" || entry.topic || entry.group || entry.peer
    || !Array.isArray(keys) || new Set(keys).size !== keys.length
    || !keys.every(key => typeof key === "string" && isProjectSession(key, agentId))) {
    throw new Error("expected distinct exact project session keys for this workspace");
  }
  return keys;
}

// Build the lookup once per registry read. Inactive domains still count as
// claims, so archiving a domain cannot silently transfer a session to another.
export function readSessionDomains(workspace: string, agentId: string) {
  const root = join(realpathSync(workspace), "memory", "domains");
  const path = join(root, "registry.json");
  let registry: { domains: Record<string, DomainEntry> } = { domains: {} };
  if (existsSync(path)) {
    if (realpathSync(path) !== path) throw new Error("non-canonical domain registry");
    registry = JSON.parse(readFileSync(path, "utf8"));
    const { domains } = registry;
    if (!domains || typeof domains !== "object" || Array.isArray(domains)) throw new Error("invalid domain registry");
  }
  const { domains } = registry;
  const profiles = new Map<string, string | null>();
  const routes = new Map<string, string>();
  const owners = new Map<string, string | null>();
  for (const [name, entry] of Object.entries(domains)) {
    const id = entry?.gatewayProfileId;
    if (validGatewayProfile(id)) profiles.set(id, profiles.has(id) ? null : name);
    const route = entry?.sessionRoute;
    if (route !== undefined) {
      if (!route || id !== undefined || agentId === "main" || !validGatewayProfile(route.sender)
        || typeof route.ref !== "string" || !/^[a-f0-9]{32}$/.test(route.ref) || routes.has(route.ref)
        || !projectSessionKeys(entry, agentId).every(key => isProfileSession(key, agentId)))
        throw new Error("invalid or ambiguous project session route");
      routes.set(route.ref, name);
    }
    if (!Array.isArray(entry?.sessionKeys)) continue;
    for (const key of entry.sessionKeys) owners.set(key, owners.has(key) ? null : name);
  }
  // A shared sender can never fall back to a single personal domain.
  for (const name of routes.values()) {
    if (profiles.has(domains[name].sessionRoute!.sender)) throw new Error("mixed project sender");
  }
  function domain(domainName: string) {
    const entry = domains[domainName];
    if (!entry || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(domainName)) throw new Error("invalid project domain");
    if (entry.archived || entry.pending || entry.enabled === false) return null;
    const keys = projectSessionKeys(entry, agentId);
    if (keys.some(key => owners.get(key) !== domainName)) throw new Error("ambiguous project session binding");
    const domainDir = join(root, domainName);
    if (realpathSync(domainDir) !== domainDir) throw new Error("non-canonical project domain");
    if (entry.sessionRoute) return { keys, domainDir, gatewayProfileId: entry.sessionRoute.sender, routeRef: entry.sessionRoute.ref };
    const id = entry.gatewayProfileId;
    if (id === undefined) return { keys, domainDir };
    if (!validGatewayProfile(id) || profiles.get(id) !== domainName || agentId === "main")
      throw new Error("invalid or ambiguous project profile binding");
    return { keys, domainDir, gatewayProfileId: id };
  }
  return { owners, domain, profiles, routes, registry };
}

export function resolveSessionDomain(workspace: string, agentId: string, key: string) {
  if (!isProjectSession(key, agentId)) return null;
  const registry = readSessionDomains(workspace, agentId);
  const domainName = registry.owners.get(key);
  if (domainName === undefined) return null;
  if (!domainName) throw new Error("ambiguous project session binding");
  const domain = registry.domain(domainName);
  if (!domain) throw new Error("inactive project session binding");
  return { domainName, domainDir: domain.domainDir,
    ...(domain.gatewayProfileId ? { gatewayProfileId: domain.gatewayProfileId } : {}),
    ...(domain.routeRef ? { routeRef: domain.routeRef } : {}),
    domainType: "dev-project" as const, kgEntity: null };
}

/** Only the daily destination is shared. Scope and receipt keep the original key. */
export function dailyNoteDirectory(workspace: string, key: string, scopeId?: string): string {
  const split = splitCanonicalSessionKey(key);
  if (!split) throw new Error("invalid daily session key");
  const domain = resolveSessionDomain(workspace, split.agentId, key);
  if (scopeId && isProjectSession(key, split.agentId)
    && (domain || scopeId.startsWith("domain:"))
    && (!domain || scopeId !== `domain:${split.agentId}:${domain.domainName}`)) {
    throw new Error("project session binding changed");
  }
  return domain?.domainDir ?? join(workspace, "memory", "agent-" + split.agentId, split.sessionKey);
}

// Legacy installations can share a linked registry. Lock and replace its
// target. A dangling link must fail resolution, never become a local file.
export function writableRegistryPath(domainsDir: string, sessionDomain = false): string {
  const path = join(domainsDir, "registry.json");
  const target = lstatSync(path, { throwIfNoEntry: false }) ? realpathSync(path) : path;
  if (sessionDomain && (target !== path || (existsSync(domainsDir) && realpathSync(domainsDir) !== domainsDir))) {
    throw new Error("non-canonical domain registry");
  }
  return target;
}

// Writers hold the registry lock. Readers see either complete snapshot.
export function writeDomainRegistry(path: string, registry: unknown, beforeCommit?: () => void) {
  const tmp = path + "." + randomUUID();
  const text = JSON.stringify(registry, null, 2) + "\n";
  try {
    writeFileSync(tmp, text, { flag: "wx", mode: statSync(path, { throwIfNoEntry: false })?.mode ?? 0o600 });
    beforeCommit?.();
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}
