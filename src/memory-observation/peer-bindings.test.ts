import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveDomainFromEvent } from "../../hooks/_lib/domain-resolve.ts";
import { parseCanonicalSessionKey } from "../context-delivery/contracts.ts";
import { resolveExactDomainBinding } from "../context-delivery/domain-source.ts";
import { splitCanonicalSessionKey } from "../session-key.ts";
import { assertPeerHostRoutes, configuredPeerBinding, PEER_PROJECTION_SCHEMA } from "./peer-bindings.ts";
import { memoryObservationBinding, memoryObservationCaptureOwner, resolveMemoryObservationProjection, type MemoryObservationProjectionV1 } from "./projection.ts";

test("account-scoped peers resolve separate domains, roots and Worker bindings without a family fallback", () => {
  const workspace = mkdtempSync(join(tmpdir(), "engram-peers-"));
  try {
    const domains = {
      first: { type: "peer-direct", peer: { chatId: "42" } },
      second: { type: "peer-direct", peer: { chatId: "42", accountId: "other" } },
      third: { type: "peer-direct", peer: { chatId: "43" } },
    };
    for (const name of Object.keys(domains)) mkdirSync(join(workspace, "memory/domains", name), { recursive: true });
    const registry = join(workspace, "memory/domains/registry.json");
    writeFileSync(registry, JSON.stringify({ domains }));
    const keys = ["agent:team:telegram:default:direct:42", "agent:team:telegram:other:direct:42", "agent:team:telegram:default:direct:43"];
    const bindings = keys.map(key => configuredPeerBinding(workspace, "team", key));
    const host = { agents: { entries: [{ id: "team", workspace }] }, bindings: keys.map(key => {
      const [, , , accountId, , id] = key.split(":");
      return { agentId: "team", match: { channel: "telegram", peer: { kind: "direct", id }, accountId },
        session: { dmScope: "per-account-channel-peer" } };
    }) };
    expect(() => assertPeerHostRoutes(host, workspace, "team", bindings)).not.toThrow();
    expect(() => assertPeerHostRoutes({ ...host, bindings: [...host.bindings, host.bindings[0]] }, workspace, "team", bindings)).toThrow();
    expect(() => assertPeerHostRoutes({ ...host, bindings: host.bindings.slice(1) }, workspace, "team", bindings)).toThrow();

    for (const [index, key] of keys.entries()) {
      const domainName = Object.keys(domains)[index];
      const scope = parseCanonicalSessionKey(key)!;
      expect(resolveExactDomainBinding({ workspace, workspaceId: "team", scope })?.domainName).toBe(domainName);
      expect(resolveDomainFromEvent({ type: "agent", action: "bootstrap", sessionKey: key,
        context: { workspaceDir: workspace } }, { kinds: ["peer-direct"] })?.domainName).toBe(domainName);
    }
    expect(new Set(keys.map(key => splitCanonicalSessionKey(key)!.sessionKey)).size).toBe(3);
    const at = "2026-09-07T10:00:00.000Z";
    const hash = `sha256:${"a".repeat(64)}` as const;
    const projection: MemoryObservationProjectionV1 = {
      schema: PEER_PROJECTION_SCHEMA, workspaceId: "team", enabled: true, mode: "canary", bindings,
      pluginDigest: hash, inference: { provider: "openai", model: "openai/test", evaluateAfter: at },
      evaluation: { mode: "batch-cron", policyDigest: hash, batch: { sourcePolicyDigest: hash, inactivityGapSeconds: 300, maxTurns: 8,
        maxEvidenceBytes: 262144, maxAgeSeconds: 900, maxInferenceCallsPerRun: 1, schedulerId: "peer-worker" } },
      limits: { evidenceTtlHours: 72, maxJobs: 1000, maxBytes: 67108864, maxQueueAgeHours: 168, maxAttempts: 2, claimTtlSeconds: 300, maxInferenceCalls: 1 },
      consumers: { dailyNote: { mode: "canary", applyAfter: at, timezone: "UTC", allowedObservationClasses: ["episodic.event", "episodic.decision"],
        maxAppliesPerWake: 1, qmdBinding: { resolver: "exact-session-registry", manifestPath: join(workspace, "manifest.json"), workspaceRegistryDigest: hash } } },
      captureOwnership: { owner: "observer", effectiveAfter: at, foregroundDailyNoteCapture: "disabled" }, approvedBy: "operator", approvedAt: at,
    };
    mkdirSync(join(workspace, "memory-state/memory-observation"), { recursive: true });
    writeFileSync(join(workspace, "memory-state/memory-observation/projection.json"), JSON.stringify(projection));
    const current = resolveMemoryObservationProjection({ workspace, workspaceId: "team" });
    for (const key of keys) expect(memoryObservationCaptureOwner(current, key, new Date(at))).toBe("observer");
    expect(memoryObservationBinding(current, "agent:team:telegram:default:direct:44")).toBeNull();

    writeFileSync(registry, JSON.stringify({ domains: { ...domains, duplicate: domains.first } }));
    expect(() => resolveMemoryObservationProjection({ workspace, workspaceId: "team" })).toThrow("ambiguous");
    expect(resolveDomainFromEvent({ type: "agent", action: "bootstrap", sessionKey: keys[0],
      context: { workspaceDir: workspace } }, { kinds: ["peer-direct"] })).toBeNull();
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
