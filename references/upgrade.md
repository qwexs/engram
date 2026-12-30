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
  The Linux foreground adapter below is opt-in. It cannot adopt an existing
  daemon. Do not use test receipts to enable production.

## Linux systemd (one existing service)

Do not run the foreground supervisor. Invoke the candidate CLI externally
(e.g. a separate one-shot service as the same unprivileged user), never
inside the target cgroup. The CLI must survive Gateway shutdown. systemd
owns the process throughout. The per-phase driver persists private state in
the run directory and validates the unit, plan, config and previous bytes.

**Before the first upgrade:** both immutable releases must have the
maintenance-aware RPC, the same plugin metadata and a reproducible bundle.
The Worker source must be an absolute symlink to the current release.
If the old plugin lacks the RPC, first perform a separately approved offline
bootstrap with the [rebind operator](memory-recovery-operators.md), verify
the normal RPC and restore jobs. Do not treat installed bytes as runtime
evidence. Do not use this command to bootstrap itself.

Use the same state, local loopback port and authenticated CLI profile as the
service. Set OPENCLAW_CONFIG_PATH to OPENCLAW_STATE_DIR/openclaw.json,
OPENCLAW_GATEWAY_PORT to the numeric port, ENGRAM_LIVE_LINK to the source
symlink, ENGRAM_SYSTEMD_UNIT to the full service name and ENGRAM_UPGRADE_HOST
to the candidate's absolute scripts/openclaw-upgrade-host.py. Use trusted
PATH, Python 3, Bun and noninteractive permission for only
`sudo -n systemctl stop UNIT` and `sudo -n systemctl start UNIT`.

Use a system service with a single main Gateway process, User matching the
operator, KillMode=control-group, cgroup v2, and no competing activators.
Configure its **last** EnvironmentFile as follows, substituting the absolute
state path (not an environment variable), then reload unit definitions:

```ini
[Service]
EnvironmentFile=-/absolute/state/engram-upgrades/maintenance.env
```

Only the service account may write this directory. The file is absent in
normal operation. During verification it sets OPENCLAW_SKIP_CRON=1 and a
run-bound ENGRAM_UPGRADE_MAINTENANCE to suppress observation hooks.
This does **not** disable messaging channels. Externally drain and block
all ingress, external jobs, config and enrollment changes throughout;
require full cron visibility (at most 100 jobs). Do not apply to a live
messaging profile without this barrier. The command does not queue traffic.

Run `engram upgrade --json` then, only on `ready`, run
`engram upgrade --apply --json`. Verify normal service, schedules and
loaded digest after `complete`. On interruption keep ingress closed;
inspect systemd.json, systemd-old.js, systemd-new.js, maintenance.env and
the reconciliation evidence below. Do not remove the marker to force
a normal start. A start/stop timeout is ambiguous, not permission to retry.

## Linux foreground adapter

This is an offline, code-only switch, not a zero-downtime update. Use a
dedicated, drained, loopback-only Gateway profile under a single supervisor.
Block ingress (including local writes), enrollment, manual runs, config changes,
external Workers, detached jobs and competing service managers independently
until completion. The adapter does not buffer inbound events or control other
services. Do not run it alongside systemd or on an active messaging profile.
It assumes all scheduled Workers belong to this Gateway, a fully visible cron
inventory (up to 100), and trusted operator-only files. No forced shutdown.

Both releases need the maintenance-aware RPC, a reproducible Bun bundle and
identical plugin metadata. Use immutable, separate release directories. Set
ENGRAM_LIVE_LINK to the absolute symlink through which Workers use the old
release. A direct checkout or older plugin needs a separate supervised
bootstrap. Set OPENCLAW_CONFIG_PATH to OPENCLAW_STATE_DIR/openclaw.json
and OPENCLAW_GATEWAY_PORT to the profile's numeric port. Use the same
profile, auth and trusted PATH for both processes; keep the supervisor
outside the live link. Python 3 and Bun are required.

1. Set ENGRAM_UPGRADE_HOST to the absolute candidate path of
   scripts/openclaw-upgrade-host.py. Start the persistent owner with
   `"$ENGRAM_UPGRADE_HOST" supervise --exclusive-drained-profile`. This
   starts the normal Gateway. Wait for readiness before running the CLI.
2. Run the preflight and apply commands above from that same candidate.
   The owner pins the plan, process group, config digest and cron inventory.
   It snapshots the old plugin and retains the original release directory.
   It stops the Gateway, verifies process group exit, atomically replaces
   each of the entry and source link under the barrier, and allows rebind.
3. Maintenance boot sets OPENCLAW_SKIP_CRON=1 and binds the probe to the
   run ID. The observation plugin registers neither capture nor timers.
   Resume starts a normal process and verifies service startup, digest and
   job revisions, enabled states and schedules before reporting success.
   Keep the supervisor running; terminating it stops its Gateway. On a
   retained lock inspect host.json, previous.js, gateway.log and receipts.
   Never assume restarting the owner resumes an interrupted transaction.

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
   Report loadedDigest, or stopped:true and lastLoadedDigest when offline. From pause through verify, every response must include
   quiescent:true, activeWorkers:0 and capturePaused:true.
3. stage: install matching candidate bytes and switch source under the
   barrier without activation. Report the same running or stopped proof. Engram then performs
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

## Source-only releases

For reviewed Worker/tooling changes with **byte-identical plugin bundles**,
keep the normal attestation, fleet, surface declarations, trusted dependencies
and maintenance barrier. Set equal fromPluginDigest and toPluginDigest and add
`sourceOnly` with `from` and `to` set to distinct full lowercase 40-character
Git commit IDs. Both releases must be clean Git checkout roots. Do not put
release metadata or runtime files inside them. Use the updated host adapter.
The checkout and dependency trees must remain immutable; Git status does not
attest ignored files. Host inventory and plugin runtime checks still apply.

The adapter verifies each checkout and switches only the live source link.
The fleet receipt must show verifiedWorkspaceCount equal to the fleet size
and reboundWorkspaceCount zero. Existing policy and lineage files are checked
but not rewritten. Activation and rollback verify the checkout revision, not
just the shared plugin hash. A different bundle still needs a normal rebind.
