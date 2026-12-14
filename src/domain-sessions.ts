import { existsSync, readFileSync, realpathSync } from "node:fs";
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
  archived?: unknown; pending?: unknown; enabled?: unknown; sessionKeys?: unknown;
};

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
  let domains: Record<string, DomainEntry> = {};
  if (existsSync(path)) {
    if (realpathSync(path) !== path) throw new Error("non-canonical domain registry");
    domains = JSON.parse(readFileSync(path, "utf8")).domains;
    if (!domains || typeof domains !== "object" || Array.isArray(domains)) throw new Error("invalid domain registry");
  }
  const owners = new Map<string, string | null>();
  for (const [name, entry] of Object.entries(domains)) {
    if (!Array.isArray(entry?.sessionKeys)) continue;
    for (const key of entry.sessionKeys) owners.set(key, owners.has(key) ? null : name);
  }
  function domain(domainName: string) {
    const entry = domains[domainName];
    if (!entry || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(domainName)) throw new Error("invalid project domain");
    if (entry.archived || entry.pending || entry.enabled === false) return null;
    const keys = projectSessionKeys(entry, agentId);
    if (keys.some(key => owners.get(key) !== domainName)) throw new Error("ambiguous project session binding");
    const domainDir = join(root, domainName);
    if (realpathSync(domainDir) !== domainDir) throw new Error("non-canonical project domain");
    return { keys, domainDir };
  }
  return { owners, domain };
}

export function resolveSessionDomain(workspace: string, agentId: string, key: string) {
  if (!isProjectSession(key, agentId)) return null;
  const registry = readSessionDomains(workspace, agentId);
  const domainName = registry.owners.get(key);
  if (domainName === undefined) return null;
  if (!domainName) throw new Error("ambiguous project session binding");
  const domain = registry.domain(domainName);
  if (!domain) throw new Error("inactive project session binding");
  return { domainName, domainDir: domain.domainDir, domainType: "dev-project" as const, kgEntity: null };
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
