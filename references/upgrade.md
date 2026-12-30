# Staged Memory Observation upgrade

Run from the **isolated reviewed candidate checkout**, not the checkout used
by live Workers. This is a local release coordinator, not a package downloader,
a general schema migrator or a Gateway plugin installer. Never switch live
sources before the barrier. A supervisor independent of the Gateway and of
the live checkout must own the operation.

- Use the target profile's trusted PATH, absolute OPENCLAW_STATE_DIR and
  ENGRAM_RELEASE_DIR containing reviewed attestation.json and fleet.json
  per [rebind](memory-recovery-operators.md#workspace-paths-and-downgrade-safety).
- `engram upgrade` checks source, installed bytes, host inventory and plan.
  Without ENGRAM_UPGRADE_HOST, plan-only-no-host is NOT deployment readiness.
  With the adapter, ready means host preflight also passed. Private plans
  and receipts are written under OPENCLAW_STATE_DIR/engram-upgrades.
- `engram upgrade --apply` repeats preflight and coordinates publication.
  Use --json for automation; require phase complete, not just status zero.
  Keep maintenance isolated until the old or new runtime is verified.
  This command does not implement a production host adapter. Do not use
  test receipts to enable production.

## Trusted deployment adapter

Set ENGRAM_UPGRADE_HOST to an operator-controlled absolute executable,
not a path from a release manifest. Protect the driver, candidate, release,
PATH and journal from modification. Called without a shell as
`driver phase runId absolutePlanPath` (180s per step). Return one JSON object
with ok:true, id (runId), phase, planId and fields below. Do not log secrets
or emit them in receipts. Each operation must be idempotent and fenced by
runId; store the original state independently of the candidate. A timeout
must not allow an abandoned operation to complete after fence.

1. check: prove isolatedCandidate, deferredActivation and rollbackReady true;
   report actual loadedDigest and sourceDigest, not the desired values.
2. pause: snapshot enabled jobs, schedules and original source/plugin bytes;
   pause workers, capture and config/enrollment changes and drain active runs.
   Report loadedDigest. From pause through verify, every response must include
   quiescent:true, activeWorkers:0 and capturePaused:true.
3. stage: install matching candidate bytes and switch source under the
   barrier without activation. Report old loadedDigest. Engram then performs
   its own host-resolved rebind with fresh fleet checks and a private journal.
4. activate: load target under the barrier. verify: return healthy:true and
   actual loadedDigest and sourceDigest. The coordinator also reads installed
   bytes and every planned administrative artifact.
5. On failure after a confirmed pause, fence must independently re-establish
   quiescence. Engram restores only matching planned bytes, not foreign edits.
   rollback must restore old source, plugin and loaded runtime. verify again.
6. resume: restore capture and original job enablement, verify schedules and
   return restored:true. Never blindly enable previously disabled jobs.

A verified rollback returns failure, not success. Exit 8 or a surviving
active lock means reconcile manually: inspect active/run, status.json, host
receipts and journal. Do not retry blindly, delete the lock, overwrite a
divergent file or resume jobs until host state and artifact identities are
known. An ambiguous pause or resume, lost barrier, or process crash is not
an automatic rollback. Reconcile under the same run ID before releasing
the lock. Natural traffic and the next Worker run are separate live checks.

## Gateway runtime probe (read only)

From the candidate run `bun scripts/upgrade-runtime-probe.ts <expected-gateway-url> <expected-sha256:digest>`
with the intended OpenClaw profile. The adapter can import probeRuntime for
check, stage (old digest), and verify (target or rollback digest).
The operator.read RPC echoes a fresh nonce and returns the entry digest
captured at module evaluation plus service startup state. A missing method,
wrong endpoint, failed startup or unexpected digest must block progression.
The original release must already support this RPC; bootstrap older hosts
separately under supervised maintenance. Never substitute installed bytes.
This does not prove worker drain, capture pause, fleet health or rollback
readiness and is not by itself an ENGRAM_UPGRADE_HOST executable.
