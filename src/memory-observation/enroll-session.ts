import { join } from "node:path";
import { withDailyNoteLock } from "../daily-note-lock.ts";
import { isProfileSession, readSessionDomains, writeDomainRegistry } from "../domain-sessions.ts";

export function enrollSession({ workspace, agentId, sessionKey, domainName, profileId }: {
  workspace: string; agentId: string; sessionKey: string; domainName: string; profileId: string;
}, assertActive: () => void) {
  if (!isProfileSession(sessionKey, agentId)) return;
  const path = join(workspace, "memory", "domains", "registry.json");
  return withDailyNoteLock(path, () => {
    const { registry, domain, owners, profiles } = readSessionDomains(workspace, agentId);
    if (owners.has(sessionKey) || profiles.get(profileId) !== domainName) return;
    const target = domain(domainName);
    if (!target || target.gatewayProfileId !== profileId) return;
    registry.domains[domainName].sessionKeys = [...target.keys, sessionKey];
    writeDomainRegistry(path, registry, assertActive);
  }, { waitMs: 100 });
}
