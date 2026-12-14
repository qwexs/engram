import { join } from "node:path";
import { withDailyNoteLock } from "../daily-note-lock.ts";
import { isProfileSession, readSessionDomains, writeDomainRegistry } from "../domain-sessions.ts";

export function enrollSession({ workspace, agentId, sessionKey, domainName, profileId, routeRef }: {
  workspace: string; agentId: string; sessionKey: string; domainName: string; profileId: string; routeRef?: string;
}, assertActive: () => void) {
  if (!isProfileSession(sessionKey, agentId)) return;
  const path = join(workspace, "memory", "domains", "registry.json");
  return withDailyNoteLock(path, () => {
    const { registry, domain, owners, profiles, routes } = readSessionDomains(workspace, agentId);
    if (owners.has(sessionKey) || (routeRef ? routes.get(routeRef) : profiles.get(profileId)) !== domainName) return;
    const target = domain(domainName);
    if (!target || target.gatewayProfileId !== profileId || target.routeRef !== routeRef) return;
    registry.domains[domainName].sessionKeys = [...target.keys, sessionKey];
    writeDomainRegistry(path, registry, assertActive);
  }, { waitMs: 100 });
}
