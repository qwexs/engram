# Engram QMD SDK

Production entry: runtime.ts. Keep package.json, bun.lock and the local dependency tree together.
From the Engram root use `bun scripts/install-qmd.js --check`. The remaining benchmarks
and migration notes are historical or synthetic tooling, not production entry points.

## Lab scripts


Run bun probe.ts --batch for loopback only. Adding --live requires managed Gateway execution
and spends OpenRouter credits on synthetic strings. Test-only port 39147, alias allowlist
and input cap; not a production transport. No retries, coordinator, Jina or production data.

Coordinator integration: bun coordinator.ts (offline), or --live via managed
Gateway only (synthetic data, OpenRouter + Jina, loopback port 39148).
Checks same-index lease contention, interruption before the second collection,
recovery, dirty generation, second-pass quiescence and scoped search.
This is opt-in. The SDK store must be bound to the trusted index by its owner.
No production route or scheduler is changed. A single oversized document can
exceed the transport deadline. Do not mix independent writers on the index.

## Offline routing experiment
Run FORK_CLI=/absolute/path/to/src/cli/qmd.ts bun focus-bench.ts > results.jsonl
for current A/C modes. For the historical three-mode run use commit ea00f5c and python3 focus-summary.py < focus-results.jsonl. Reference run: fork cccf690
(Bun CLI, fresh processes) vs upstream SDK 2.9.0 (open store). A full CLI,
B legacy lexical preselection, C full SDK. 200 single-document collections, five exact
and five no-overlap queries repeated at five scope sizes. Deterministic local
embedding and rerank doubles encode the expected matches: measures routing,
not real model accuracy. Calls count local requests; CLI caches carry over.
CPU/RSS: CLI child CPU sum and largest child max RSS via GNU time; SDK process
CPU and sampled RSS including fixture. Not equivalent process footprints.
Per-size p95 is max of ten. No cloud latency or deployment startup included for SDK.
Do not infer production latency. Keep full scope in SDK, retain legacy option
until caller migration. Long-note test: bun long-note.ts --paced uses mock
responses with real 30 RPM pacing, not a network timeout test.
