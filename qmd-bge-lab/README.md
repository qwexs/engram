Synthetic SDK experiment only. Install with bun install --frozen-lockfile --ignore-scripts.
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
