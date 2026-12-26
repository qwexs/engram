# Upstream SDK: staged migration rehearsal (not a deployment)
Run bun scale.ts offline; --live only via managed Gateway for synthetic API traffic.
223 collections, 12,785 files, 68 unique texts; ten literal queries then ten
paraphrases, rank 0 means missing. Last query is an exclusion check. Timings:
total, lexical, vector including network, remaining including rerank (ms).
Not a representative indexing bill or quality corpus.
Run FORK_CLI=/absolute/path/to/src/cli/qmd.ts bun rollback.ts for isolated lexical recovery.
This exercises a lab selector only, not host routing or vector rollback.

## Gates before activation
1. Keep the existing deployment and database intact. Inventory paths, registry,
   permissions, masks, realpath identities, scheduler, baseline generation and active writers.
   Budget disk for both indexes, WAL, temp files and recovery. No in-place migrations.
2. Finish SDK runtime binding and policy review, including token lifetime, stable transport
   ownership across processes and contention. Compare authorized queries on both backends;
   measure cold and warm latency on representative data. Reject cross-scope candidates
   before remote calls. Exercise provider failures, missing secrets, restart and large files.
3. After explicit approval only: build a distinct green database through the sole coordinator.
   Journal changes from the baseline. Verify collection/file/hash coverage, query isolation,
   durable generation, and zero embedding work after reopen. No parallel writer.
4. Drain in-flight operations, replay changes to a stable watermark, atomically select the
   matching backend/config/index/state bundle. Validate actual read paths and receipts;
   retain old database, credentials, config and rollback journal.
5. On leakage, missing hits, partial maintenance or latency regression, stop new dispatch,
   drain, refresh old index from canonical files through the old coordinator (including
   deletes and vector catch-up), verify before routing back. Never open green with old code.
   Check scoped text/vector reads, dirty state and scheduler after rollback. Do not remove
   either database until recovery is verified and cleanup separately authorized.
