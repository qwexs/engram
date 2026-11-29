import { readFileSync, readdirSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import {
  computeHandoffDigest, computeOperationId, RETHINK_HANDOFF_SCHEMA,
  type RethinkHandoffV2,
} from "./handoff-v2";
import { computeHandoffDigestV3, RETHINK_HANDOFF_V3_SCHEMA, type RethinkHandoffV3 } from "./handoff-v3";
import type { DiscoveredWorkspaceV1, FrozenRegistrySnapshotV1 } from "./nightly-discovery";
import { candidateApplyOperationId } from "./memory-candidate-runtime-v2";
import { nightlyBatchDirectory, type NightlyBatchEventV1, type NightlyBatchStateV1 } from "./nightly-state-store";

export type NightlyRuleActivations =
  | { status: "confirmed"; count: number }
  | { status: "unconfirmed"; count: null; reason: string };

interface AuditRow {
  schema: string;
  workspaceId: string;
  type: string;
  to?: string;
  actionId?: string;
  operationId?: string;
  artifactRef?: string;
}

interface ApplyEvent {
  schema: string;
  sequence: number;
  workspaceId: string;
  runId: string;
  actionId: string | null;
  operationId: string | null;
  transition: string;
  projectionDigest: string | null;
  artifactRef: string | null;
}

function read<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function readRows<T>(path: string, missingAllowed = false): T[] {
  let files: string[];
  try {
    files = readdirSync(path);
  } catch (error) {
    if (missingAllowed && (error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return files.filter((file) => /^\d{8}-.+\.json$/.test(file)).sort()
    .map((file) => read<T>(join(path, file)));
}

function requireEvidence(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function countAppliedRun(
  stateRoot: string, batchId: string, workspace: DiscoveredWorkspaceV1, completion: NightlyBatchEventV1,
): number {
  const { workspaceId, workspacePath, config } = workspace;
  const { runId } = completion;
  requireEvidence(runId && /^[a-zA-Z0-9_-]+$/.test(runId), "invalid completed run ID");
  const oll = join(workspacePath, "memory-state", "oll");
  const handoff = read<RethinkHandoffV2 | RethinkHandoffV3>(join(oll, "handoffs", "applied", `${runId}.json`));
  requireEvidence(handoff.batchId === batchId && handoff.workspaceId === workspaceId && handoff.runId === runId
    && Array.isArray(handoff.actions), "applied handoff identity mismatch");
  const digest = handoff.schema === RETHINK_HANDOFF_V3_SCHEMA ? computeHandoffDigestV3(handoff)
    : handoff.schema === RETHINK_HANDOFF_SCHEMA ? computeHandoffDigest(handoff) : null;
  requireEvidence(digest && digest === handoff.handoffDigest, "applied handoff digest mismatch");
  if (handoff.actions.length === 0) return 0;

  const candidatePlan = handoff.schema === RETHINK_HANDOFF_V3_SCHEMA
    && handoff.actions.some((action) => action.payload.sourceCandidates.length > 0);
  if (candidatePlan) {
    const mode = config.oll?.adaptation?.mode;
    requireEvidence(["active", "observe-only", "disabled"].includes(mode), "candidate adaptation mode is unavailable");
    if (mode !== "active") return 0;
  }

  const companyRoot = resolve(String(config.oll?.adaptation?.companyRuleStore || "${ENGRAM_STATE_ROOT}/oll/company-rules")
    .replaceAll("${ENGRAM_STATE_ROOT}", stateRoot));
  requireEvidence(companyRoot === stateRoot || companyRoot.startsWith(stateRoot + sep), "company audit is outside Engram state");
  const localAudit = readRows<AuditRow>(join(oll, "audit"), true);
  const companyAudit = candidatePlan ? [] : readRows<AuditRow>(join(companyRoot, "audit"), true);
  const audit = [...localAudit, ...companyAudit].filter((row) => row.schema === "oll.adaptation-audit-event.v1"
    && row.workspaceId === workspaceId);

  if (candidatePlan) {
    // Optimistic candidate plans use one operation for all of their actions.
    const candidateRevisions = Object.fromEntries(handoff.candidateDispositions
      .filter((item) => item.disposition === "consumed").map((item) => [item.candidateId, item.expectedRevision]));
    const operationId = candidateApplyOperationId(digest, candidateRevisions);
    return handoff.actions.reduce((count, action) => {
      const matches = audit.filter((row) => row.operationId === operationId && row.actionId === action.actionId
        && row.type === "rule_optimistic_activated" && row.artifactRef);
      requireEvidence(matches.length === 1, "candidate activation receipt missing or ambiguous");
      return count + 1;
    }, 0);
  }

  const journal = readRows<ApplyEvent>(join(oll, "apply-journal", runId, "events"));
  requireEvidence(journal.every((event, index) => event.schema === "oll.apply-journal-event.v1"
    && event.sequence === index + 1 && event.workspaceId === workspaceId && event.runId === runId),
  "invalid apply journal");
  requireEvidence(journal.some((event) => event.transition === "terminal"
    && event.projectionDigest === completion.details.projectionDigest), "terminal apply receipt missing");
  return handoff.actions.reduce((count, action) => {
    const operationId = computeOperationId(workspaceId, runId, action.actionId);
    const actionEvents = journal.filter((event) => event.operationId === operationId && event.actionId === action.actionId);
    const disposition = actionEvents.find((event) => ["verified", "review_pending", "policy_rejected"].includes(event.transition));
    requireEvidence(disposition, "terminal action receipt missing");
    if (disposition.transition !== "verified") return count;

    // Use historical transitions, not current rule status or the rule's creation batch.
    const operationAudit = audit.filter((row) => row.operationId === operationId && row.artifactRef);
    const transitions = operationAudit.filter((row) => row.actionId === action.actionId && row.type === "rule_transition");
    const activations = transitions.filter((row) => row.to === "active");
    const expectedStatus = {
      propose_rule: null, activate_rule: "active", supersede_rule: "superseded",
      suspend_rule: "suspended", reject_rule: "rejected",
    }[action.type];
    if (expectedStatus) {
      requireEvidence(transitions.some((row) => row.to === expectedStatus), "rule transition receipt missing");
    } else {
      const intent = actionEvents.find((event) => event.transition === "intent_recorded");
      requireEvidence(intent?.artifactRef && disposition.artifactRef, "rule proposal receipt missing");
      if (intent.artifactRef === disposition.artifactRef) {
        requireEvidence(operationAudit.some((row) => row.type === "rule_proposed"), "rule proposal audit missing");
      }
    }
    requireEvidence(activations.length <= 1, "ambiguous rule activation receipts");
    return count + activations.length;
  }, 0);
}

/** Read-only reporting. A missing receipt is not a zero or a batch execution failure. */
export function readNightlyRuleActivations(stateRoot: string, batchId: string): NightlyRuleActivations {
  let subject = "batch";
  try {
    requireEvidence(/^nightly-[\dT:.Z-]+$/.test(batchId), "invalid batch ID");
    const root = resolve(stateRoot);
    const directory = nightlyBatchDirectory(join(root, "oll-nightly"), batchId);
    const batch = read<NightlyBatchStateV1>(join(directory, "batch.json"));
    requireEvidence(batch.batchId === batchId && batch.status === "completed" && !batch.activeWorkspace
      && batch.failed.length === 0 && batch.workspaceQueue.length === batch.completed.length
      && new Set(batch.workspaceQueue).size === batch.completed.length
      && batch.workspaceQueue.every((id) => batch.completed.includes(id)), "batch is not fully completed");
    const snapshot = read<FrozenRegistrySnapshotV1>(join(directory, "registry-snapshot.json"));
    requireEvidence(snapshot.schema === "oll.workspace-registry-snapshot.v1"
      && snapshot.registryDigest === batch.registryDigest && snapshot.configDigest === batch.configDigest
      && snapshot.quarantined.length === 0, "batch registry mismatch or quarantine");
    const events = readRows<NightlyBatchEventV1>(join(directory, "events"));
    requireEvidence(events.every((event, index) => event.schema === "oll.nightly-batch-event.v1"
      && event.sequence === index + 1 && event.batchId === batchId), "invalid batch journal");
    let count = 0;
    for (const id of batch.completed) {
      subject = id;
      const workspace = snapshot.entries.find((entry) => entry.workspaceId === id);
      const completed = events.filter((event) => event.workspaceId === id && event.transition === "completed");
      requireEvidence(workspace && completed.length === 1, "workspace completion receipt missing or ambiguous");
      const completion = completed[0];
      if (completion.runId) {
        count += countAppliedRun(root, batchId, workspace, completion);
      } else {
        requireEvidence(events.some((event) => event.workspaceId === id && event.transition === "skipped"
          && event.runId === null && event.sequence < completion.sequence), "workspace skip receipt missing");
      }
    }
    return { status: "confirmed", count };
  } catch (error) {
    const reason = error instanceof Error && !(error as NodeJS.ErrnoException).code && !(error instanceof SyntaxError)
      ? error.message : "activation evidence could not be read";
    return { status: "unconfirmed", count: null, reason: `${subject}: ${reason}` };
  }
}
