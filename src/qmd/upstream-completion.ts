import { embedBatch, type UpstreamBatchReport, type UpstreamBatchStore } from "./upstream-batch.ts";

export type CompletionReport =
  | { status: "verified"; first: UpstreamBatchReport; second: UpstreamBatchReport }
  | { status: "partial"; reason: string; first?: UpstreamBatchReport; second?: UpstreamBatchReport };

/**
 * Opt-in SDK probe, not an atomic coordinator receipt. Both passes may write.
 * Supply a trusted allowlist and hold the index lock across this call. Check
 * the dirty generation separately before acknowledging any work.
 */
export async function verifyBatch(
  store: UpstreamBatchStore,
  collections: readonly string[],
  allowed: readonly string[],
  signal?: AbortSignal,
): Promise<CompletionReport> {
  if (!Array.isArray(collections) || !collections.length || !Array.isArray(allowed)) {
    return { status: "partial", reason: "invalid-scope" };
  }
  const scope = [...new Set<string>(collections)];
  const permit = new Set(allowed);
  if (scope.some(name => typeof name !== "string" || !name.trim() ||
      name.trim() !== name || !permit.has(name))) {
    return { status: "partial", reason: "invalid-scope" };
  }

  const first = await embedBatch(store, scope, signal);
  if (first.status !== "processed" || signal?.aborted) {
    return { status: "partial", reason: first.reason ?? "aborted", first };
  }
  const second = await embedBatch(store, scope, signal);
  if (second.status !== "processed" || signal?.aborted) {
    return { status: "partial", reason: second.reason ?? "aborted", first, second };
  }
  // QMD 2.9 can report nothingToDo after copying vectors into a new collection.
  if (second.results.length !== scope.length || second.results.some((row, i) =>
    row.collection !== scope[i] || !row.nothingToDo || row.chunksCopied !== 0 ||
    row.docsProcessed !== 0 || row.chunksEmbedded !== 0 || row.errors !== 0)) {
    return { status: "partial", reason: "not-quiescent", first, second };
  }
  return { status: "verified", first, second };
}
