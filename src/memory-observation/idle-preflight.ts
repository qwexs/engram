import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { persistedDailyEffectProof } from "./applied-observation-proof.ts";
import { sha256 } from "./ledger.ts";
import type { MemoryObservationProjectionV1 } from "./projection.ts";

type Projection = Pick<MemoryObservationProjectionV1, "schema" | "workspaceId">;

// A later exact topic binding must never promote a historical family receipt.
export function isMainSelfReceipt(projection: Projection, scope: Record<string, unknown> | undefined): boolean {
  return projection.schema === "engram.memory-observation-rollout.v6" && projection.workspaceId === "main"
    && scope?.workspaceId === "main" && scope.scopeClass === "self" && scope.scopeId === "workspace:main";
}

function exemptFromDomain(name: string, receipt: Record<string, any>, projection?: Projection): boolean {
  if (!projection) return false;
  const scope = receipt.scope;
  const direct = projection.workspaceId === "main" && projection.schema === "engram.memory-observation-rollout.v6"
    && scope?.workspaceId === "main" && scope.scopeClass === "self"
    && /^telegram:[0-9]+$/.test(scope.scopeId) && scope.runtimeSessionKey === "agent:main:telegram:direct:" + scope.scopeId.slice(9);
  if (!direct && !isMainSelfReceipt(projection, scope)) return false;
  const ref = receipt.sourceObservationRef;
  if (receipt.schema !== "engram.memory-apply-receipt.v1" || receipt.consumer !== "daily-note"
    || receipt.status !== "applied" || receipt.canonicalMutation !== true
    || typeof receipt.scope.runtimeSessionKey !== "string" || !/^agent:main:[^*\s]+$/.test(receipt.scope.runtimeSessionKey)
    || typeof ref !== "string" || !/^sha256:[a-f0-9]{64}$/.test(ref)) return false;
  const entry = sha256("engram.daily-note-entry.v1\0" + ref);
  const operation = sha256("engram.memory-apply.v1\0daily-note\0" + ref + "\0" + entry);
  return receipt.destinationEntryId === entry && receipt.operationId === operation && name === operation.slice(7) + ".json"
    && receipt.receiptId === sha256("engram.memory-apply-receipt.v1\0" + operation);
}

/** A conservative, read-only shortcut, not a second scheduler or policy engine.
 * Even future retries take the full path. Unknown/corrupt state never means idle.
 * Concurrent arrivals are left untouched and picked up on the next cron tick.
 */
export function memoryBatchIsIdle(workspace: string, includeDomains: boolean, projection?: Projection,
  blocked?: (observation: Record<string,any>) => boolean): boolean {
  const root = join(workspace, "memory-state/memory-observation");
  function records(directory: string): Map<string, Record<string, any>> {
    let names: string[];
    try { names = readdirSync(directory); }
    catch (error: any) { if (error.code === "ENOENT") return new Map(); throw error; }
    return new Map(names.filter(name => name.endsWith(".json")).map(name => {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) throw new Error("unknown record name");
      const value = JSON.parse(readFileSync(join(directory, name), "utf8"));
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid record");
      return [name, value];
    }));
  }
  const missing = (source: Map<string, unknown>, destination: Map<string, unknown>) =>
    [...source.keys()].some(name => !destination.has(name));
  try {
    const evaluator = records(join(root, "v1/queues/evaluator"));
    if ([...evaluator.values()].some(row => row.schema !== "engram.memory-observation-ledger-queue.v1" || row.status !== "terminal")) return false;
    const daily = records(join(root, "v1/consumers/daily-note/queue"));
    let batch: ReturnType<typeof records> | undefined;
    for (const [name,row] of daily) {
      if (row.schema !== "engram.memory-observation-consumer-queue.v1") return false;
      if (row.status === "terminal") continue;
      if (!blocked || row.status !== "qmd_pending" || row.phase !== "qmd"
        || row.reasonCode !== "qmd_binding_unavailable" || row.claimToken !== null || row.claimedAt !== null
        || row.observationId !== "sha256:" + name.slice(0,-5)) return false;
      batch ??= records(join(root, "v1/observations/batch"));
      const observation = batch.get(name);
      if (!observation || observation.observationId !== row.observationId || !blocked(observation)) return false;
    }

    // Interrupted publication may leave a source without its queue entry.
    if (missing(records(join(root, "v1/envelopes")), evaluator)
      || [...(batch ?? records(join(root, "v1/observations/batch")))].some(([name, value]) =>
        !daily.has(name) && (value.observationId !== "sha256:" + name.slice(0,-5)
          || !persistedDailyEffectProof(workspace,value).verified))
      || missing(records(join(root, "v1/observations/typed")), daily)) return false;
    const batchRoot = join(root, "batch-live-store/memory-batch-live/v1");
    if (missing(records(join(batchRoot, "jobs")), records(join(batchRoot, "done")))) return false;

    if (includeDomains) {
      const domainRoot = join(workspace, "memory-state/domain-effects/v1");
      const applied = records(join(domainRoot, "receipts"));
      // Keep QMD recovery alive even after the original observation was purged.
      if (missing(applied, records(join(domainRoot, "dirty")))) return false;
      for (const [name, receipt] of records(join(root, "v1/receipts/by-operation"))) {
        if (!applied.has(name) && !exemptFromDomain(name, receipt, projection)) return false;
      }
    }
    // Published QMD dirty generations belong to the maintenance coordinator;
    // it continues independently of this worker's idle shortcut.
    return true;
  } catch { return false; }
}
