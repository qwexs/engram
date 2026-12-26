# Upstream SDK: staged migration rehearsal (not a deployment)
Run bun scale.ts offline; --live only via managed Gateway for synthetic API traffic.
223 collections, 12,785 files, 68 unique texts; ten literal queries then ten
paraphrases, rank 0 means missing. Last query is an exclusion check. Timings:
total, lexical, vector including network, remaining including rerank (ms).
Not a representative indexing bill or quality corpus.
Run FORK_CLI=/absolute/path/to/src/cli/qmd.ts bun rollback.ts for isolated lexical and vector recovery.
Uses deterministic loopback vectors and a control file. Verify both query winners
before and after the edit on both engines. The selector is simulated; this does
not prove host routing, cloud recovery, delete handling or restart safety.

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

## Planner gate
Run bun scale.ts --profile offline (diagnostic connection only). Timings are
cumulative settings: baseline, ANALYZE, larger cache, mmap. No cache or mmap
override in the proposed route. Compare bun scale.ts --live --analyze against
--live via managed Gateway only. The flag runs ANALYZE once after the build,
before closing the writer. It persists SQLite statistics, not embeddings.
For green only, under exclusive coordinator ownership, after bulk catch-up
and before routing: gather statistics, close, reopen and check scopes,
rankings and latency. Reject a degraded plan. Never analyze on query paths.

2026-12-26 synthetic live comparison (20 queries per run, not paired network
conditions): baseline median/p95 4554/7890 ms, ANALYZE 2506.5/3597 ms.
Both top-10 20/20, top-1 17/20, scope check passed. Target median <2000 ms
not met. Offline 223 resolver calls fell from 2124–2495 to 108–109 ms total.
