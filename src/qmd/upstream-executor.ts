import type { QmdMaintenanceExecutor } from "./maintenance.ts";
import { assertCurrentDecision, operationRecord } from "./runner.ts";
import { verifyBatch } from "./upstream-completion.ts";
import type { UpstreamBatchStore } from "./upstream-batch.ts";

type Store = UpstreamBatchStore & {
  update(options: {signal: AbortSignal}): Promise<{collections:number; skipped:number}>;
};

// Only inject via runQmdMaintenance with a trusted, explicitly bound SDK store.
// The coordinator owns the lease and generation check. No CLI fallback.
export function upstreamExecutor(dbPath: string, store: Store): QmdMaintenanceExecutor {
  return async (ctx, inv, {caller, decision}) => {
    assertCurrentDecision(ctx, inv, caller, decision);
    if (caller.kind !== "coordinator" || dbPath !== ctx.physicalIndex.path ||
        inv.indexKey !== ctx.physicalIndex.key || !["update","embed"].includes(inv.operation)) {
      throw new Error("SDK maintenance binding mismatch");
    }
    const start = Date.now();
    const signal = AbortSignal.timeout(inv.timeoutMs);
    let ok = false;
    let structuredData: unknown;
    try {
      if (inv.operation === "update") {
        const expected = await store.listCollections();
        const result = await store.update({signal});
        ok = expected.length > 0 && result.collections === expected.length && result.skipped === 0;
        structuredData = result;
      } else {
        const report = await verifyBatch(store, inv.collections, caller.allowedCollections ?? [], signal);
        ok = report.status === "verified" && !signal.aborted;
        structuredData = {schema:"qmd.embed.v1", status:ok ? "ok" : "partial",
          verification:"sdk-second-pass", report};
      }
    } catch { ok = false; }
    ok = ok && !signal.aborted;
    const exitCode = ok ? 0 : 1;
    const end = Date.now();
    return {schema:"engram.qmd.run.v1", ok, exitCode, structuredData,
      stdout:JSON.stringify(structuredData) ?? "", stderr: ok ? "" : "SDK maintenance incomplete",
      timedOut:signal.aborted, signal:null,
      operationRecord:operationRecord(ctx,inv,new Date(start).toISOString(),new Date(end).toISOString(),
        end-start,exitCode,null,signal.aborted,caller,decision)};
  };
}
