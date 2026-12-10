import { DomainInstructionsBudgetError } from "../../src/context-delivery/domain-context.ts";
import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { resolveDomainFromEvent } from "../_lib/domain-resolve.js";
import {
  computeContextHash,
  resolveAgentsBody,
  buildDomainPayload,
  type DomainSourceFiles,
} from "../_lib/domain-inject.js";
import { legacyDeliveryAllowed } from "../../src/context-delivery/legacy-policy.js";

/**
 * engram-peer-domain-load (v4 — bootstrap delivery)
 *
 * On `agent:bootstrap`, if the session is a Telegram DM or group without
 * topics bound to a domain, inject Domain Context + AGENTS into the
 * bootstrap event's `messages` array. This makes the context part of the
 * agent's initial system prompt — no separate system event, no extra
 * agent turn, no spam.
 *
 * Handles two session kinds:
 *   - `peer-direct`  — DM chats (positive chatId = user id)
 *   - `group-direct` — groups without topic structure (negative chatId, no topicId)
 */
const handler = async (event: any) => {
  const preflight = resolveDomainFromEvent(event, {
    kinds: ["peer-direct", "group-direct"],
    reactivateArchived: false,
  });
  if (!preflight || !legacyDeliveryAllowed(preflight.workspaceDir, event)) return;
  const resolved = preflight.domainEntry.archived === true
    ? resolveDomainFromEvent(event, { kinds: ["peer-direct", "group-direct"] })
    : preflight;
  if (!resolved) return;

  const {
    domainName,
    domainEntry,
    sessionKind,
    sessionSegment,
    sessionLocation,
    absChatId,
    chatId,
    agentId,
    workspaceDir,
    sessionKey,
  } = resolved;

  // --- Source files ---
  const domainDir = join(workspaceDir, "memory", "domains", domainName);
  const files: DomainSourceFiles = {
    decisionsPath: join(domainDir, "decisions.md"),
    statusPath: join(domainDir, "status.md"),
    changelogPath: join(domainDir, "changelog.md"),
    agentsPath: join(domainDir, "agents.md"),
  };

  // --- Workspace config for agents fallback ---
  let qmdIndex = "default";
  let kgCollection = "life";
  const engramConfigPath = join(workspaceDir, "engram.json");
  if (existsSync(engramConfigPath)) {
    try {
      const cfg = JSON.parse(readFileSync(engramConfigPath, "utf-8"));
      qmdIndex = cfg.qmd?.index || qmdIndex;
      kgCollection = cfg.qmd?.workspaceKgCollection || kgCollection;
    } catch {}
  }

  // --- Hash + agents ---
  const contentHash = computeContextHash(files);
  const agents = resolveAgentsBody(files, {
    qmdIndex,
    kgCollection,
    agentId,
    domainName,
    sessionSegment,
    kgEntity: domainEntry.kgEntity,
  });

  // --- Build payload ---
  let payload: string;
  try {
    payload = buildDomainPayload({
      domainName,
      domainEntry,
      sessionKind,
      sessionLocation,
      contentHash,
      agents,
      files,
    });
  } catch (error) {
    if (!(error instanceof DomainInstructionsBudgetError)) throw error;
    console.warn(`[engram-domain-load] Skipped domain "${domainName}": ${error.message}`);
    return;
  }

  // --- Inject via event.messages (becomes part of bootstrap context) ---
  if (Array.isArray(event.messages)) {
    event.messages.push(payload);
  }

  console.log(
    `[engram-peer-domain-load] Injected domain context + agents for "${domainName}" → ${sessionKind} ${absChatId} via bootstrap (hash ${contentHash}, agents ${agents.source}, ${Buffer.byteLength(payload, "utf-8")} bytes)`,
  );
};

export default handler;
