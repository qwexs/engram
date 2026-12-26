// Opt-in only. Structural subset of @tobilu/qmd 2.9.0, not a maintenance receipt.
interface Counts {
  docsProcessed: number;
  chunksEmbedded: number;
  chunksCopied: number;
  errors: number;
  nothingToDo: boolean;
}

export interface UpstreamBatchStore {
  listCollections(): Promise<readonly { name: string }[]>;
  embed(options: { collection: string; signal?: AbortSignal; maxDocsPerBatch?: number; maxBatchBytes?: number }): Promise<
    Counts & { failures?: readonly unknown[] }
  >;
}

export interface UpstreamBatchReport {
  status: "processed" | "partial";
  results: (Counts & { collection: string })[];
  failedCollection?: string;
  reason?: string;
}

/**
 * Caller supplies already authorized names. Registration is not authorization.
 * SDK locks each call separately; neither the batch nor preflight is atomic.
 * Processed means all calls returned without reported failures, not pendingAfter=0.
 * A partial run may have written vectors; never clear dirty state on this alone.
 */
export async function embedBatch(
  store: UpstreamBatchStore,
  collections: readonly string[],
  signal?: AbortSignal,
): Promise<UpstreamBatchReport> {
  const results: UpstreamBatchReport["results"] = [];
  let current: string | undefined;
  const partial = (reason: string): UpstreamBatchReport => ({
    status: "partial", results, reason,
    ...(current === undefined ? {} : { failedCollection: current }),
  });

  if (!Array.isArray(collections) || !collections.length ||
      collections.some(name => typeof name !== "string" || !name.trim() || name.trim() !== name)) {
    return partial("invalid-scope");
  }
  const names = [...new Set<string>(collections)];
  try {
    signal?.throwIfAborted();
    const available = new Set((await store.listCollections()).map(row => row.name));
    signal?.throwIfAborted();
    current = names.find(name => !available.has(name));
    if (current !== undefined) return partial("unknown-collection");

    for (const collection of names) {
      current = collection;
      signal?.throwIfAborted();
      const { docsProcessed, chunksEmbedded, chunksCopied, errors, nothingToDo, failures } =
        await store.embed({ collection, signal, maxDocsPerBatch: 4, maxBatchBytes: 12000 });
      signal?.throwIfAborted();
      if (![docsProcessed, chunksEmbedded, chunksCopied, errors].every(
        n => Number.isSafeInteger(n) && n >= 0,
      ) || typeof nothingToDo !== "boolean" ||
          (failures !== undefined && !Array.isArray(failures))) {
        return partial("invalid-result");
      }
      results.push({ collection, docsProcessed, chunksEmbedded, chunksCopied, errors, nothingToDo });
      if (errors || failures?.length) return partial("chunk-failure");
    }
    return { status: "processed", results };
  } catch {
    // Don't forward SDK error text: it can include document paths or provider details.
    return partial(signal?.aborted ? "aborted" : current === undefined ? "list-failed" : "embed-failed");
  }
}
