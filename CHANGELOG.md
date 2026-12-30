# Changelog

## Unreleased

- Worker: recover lone daily claims under the correct lease and scope, retain QMD
  retry dates, and park missing family collections for one pass without hiding debt.
  Reduce route probes, repeated queue scans and retired heartbeat checks. Verify
  daily effects before skipping work; monitor fleet report freshness.

- Support an existing Linux systemd service for staged Memory Observation
  upgrades. The driver uses per-run state, not a second resident supervisor.
  Requires an external invocation, a prepared unit and maintenance-aware RPC.

- Add `engram upgrade` for staged Memory Observation preflight and host-adapter-backed apply, verification and guarded rollback. See [requirements](references/upgrade.md).

- **Memory Observation:** combined code-only releases now validate the
  declared changes independent of order. Workspace resolution changes
  require fresh OpenClaw inventory. The exclusive purge pair is unchanged.

- **Memory Observation:** resolve configured workspaces through the host.
  Rebind adds `--from-openclaw` and uses v2 plans for host inventory or
  inactive exceptions. Legacy inactive plans require review before resume;
  ordinary explicit v1 plans remain supported. See the [operator guide](references/memory-recovery-operators.md#workspace-paths-and-downgrade-safety).

- **fix(memory): support explicitly inactive workspaces in code-only rebind.**
  Opt in with an exact inactive workspace list while preserving complete fleet
  equality and checking actual configuration again at apply. Only absence of
  the observation state directory qualifies; existing or disabled Workers,
  symlinks, new state and changed workspace assignments fail closed. No plugin runtime,
  memory authority or default deployment behavior changes.

- **fix(openclaw)** — Support both the current and legacy prompt permission
  names in the context delivery rollout. The dashboard integration was
  removed from the standard plugins. Deployments using it should keep their
  existing plugin and Worker versions together until their dashboard client
  and configuration no longer depend on that integration.

- **fix(oll): bound new daily source enrollment without replaying old instructions.**
  Allow an optional narrowing-only `daily[].forwardOnlySince` boundary for
  decisions, learnings and retrieval cards, including Worker receipt-backed
  records. Preserve existing source windows and reject pre-enrollment
  occurrences during independent report validation. Keep scope, receipt and
  lifecycle gates unchanged; do not activate any source automatically.

- **fix(setup): give fresh installations and new chat domains current memory structure/rules.**
  Replace stale manual-capture, raw-QMD and v2 extraction/counter recipes in
  fresh workspace templates with ownership-aware capture, typed KG boundaries,
  scoped CLI retrieval and explicit provisioning/read-back gates. Complete DM/
  group domain scaffolding and bound meta-domain permissions, update chat
  sidecars/output, and reject oversized rendered instructions before scaffold
  writes. Test both init modes, every chat binding, both delivery paths and
  reinstall preservation; do not migrate existing deployments or activate jobs.

- **fix(context): preserve complete domain instructions inside a bounded capsule.**
  Share one read-only builder between the context-delivery adapter and legacy
  topic/peer loaders. Reserve the full ruleset before optional whole decisions
  and status records, skip oversized optional records without blocking later
  ones, and stop injecting raw changelog tails. Count final UTF-8 framing and
  markers; report `DOMAIN_INSTRUCTIONS_TOO_LARGE` instead of silently delivering
  a partial ruleset. Keep scope/snapshot guards and deployment ownership intact.

- **fix(memory): recover bounded coverage failures under their exact execution profile.**
  Extend the existing explicit terminal-retry operator to rejected source
  coverage outputs and immutable profile-backed jobs. Pin registry identity,
  require executable revision/scope, retain all strict source/evidence/effect
  checks and archive the original failure; never switch defaults or accept
  missing coverage. Existing non-profile recovery journals remain compatible.

- **fix(domains): honor an explicit absolute workspace in add-domain.**
  Do not silently provision the caller's CWD when the operator supplied
  `--workspace`; reject relative targets before writes. CWD-only invocations
  remain supported for compatibility.

- **fix(domains): complete additive topic authority for model-only profiles.**
  Preserve immutable revisions, pending jobs, historical model lineage and
  selected model/thinking while publishing new exact-scope defaults. Validate
  sealed authority history across subsequent model switches and code releases.
  Use existing Worker/domain leases and a resumable CAS publication journal;
  grant OLL policy admission only for existing positive sources before defaults.
  Explicit operator provenance is required; corrupt or unrelated authority
  changes still fail before provisioning. No plugin/host code or new scheduler.

- **fix(domains): reject unbridged scope changes for model-only execution profiles.**
  Topic setup now fails before host/QMD/projection mutations when a new exact
  scope would invalidate the pinned execution-profile registry. The current
  model-only profile contract has no additive-authority bridge; do not remove
  profiles, rewrite old revisions or report scaffolds as working memory.

- **fix(memory): recognize receipt-backed daily effects during administrative model drain.**
  A retained observation need not retain its expired operational queue. The
  transition-retirement preflight verifies both immutable receipt aliases,
  exact observation provenance, canonical note read-back and applicable index
  handoff/generation before accepting that historical daily stage as drained.
  Current queues, corrupt proof and missing domain effects still block. This
  read-only repair does not replay sources, broaden policy readability, close
  source debt, reconstruct queues or change the runtime plugin bundle. The
  watchdog reports this verified historical effect separately from a missing
  publication join.

- **fix(domains): generate ownership-aware topic instructions and publish backfills locally.**
  Use explicit workspace-aware Engram commands and the registered exact
  `domain-*` / `topic-memory-*` collections. Preserve observer-owned capture,
  foreground fallback, bootstrap delivery and topic isolation without legacy
  heartbeat or direct KG instructions. Add-domain and backfill render the same
  shell-quoted absolute workspace and domain description. Backfill stages next
  to its destination, outside Markdown masks, so separate `/tmp` mounts cannot
  break atomic rename; existing manual overrides remain protected by default.

- **fix(memory/oll): preserve large Worker prompts and report partial nightly failure.**
  Transfer oversized tool-free model.run requests through stdin and the
  installed public Gateway SDK instead of exceeding Linux's per-argument
  bound. Preserve exact input, model/thinking, authorization and no-fallback
  read-back; do not patch the host or stage raw prompt files. Nightly CLI
  success now requires a completed batch with no failed workspace, retaining
  the full failure report and nonzero scheduler exit for partial results.

- **fix(memory): bind the exact host-admitted current source without replaying history.**
  Use the protected `before_prompt_build.currentUserMessageId` with exact
  source/content/session/binding checks. Missing identity fails closed; the
  production hook no longer scans an ever-growing transcript before attachment.
  Preserve competing and steered sources, original deadlines and normal native
  completion paths. Add a narrow journaled code-release bridge for immutable
  execution profiles, without changing models, policies or authority. Explicit
  operator recovery can admit still-open sources only from pinned native
  source/run/terminal pairs, under a capture/Worker barrier and run/candidate
  locks. Real SDK visible positions remain distinct from raw transcript sequence;
  historical gaps and unconfirmed completions are not silently closed.

- **feat(memory): separate model execution profiles from Worker authority.**
  Add explicit thinking, immutable authority/contract/execution references per
  job, source reservations across revisions and stable model-independent effect
  identity. The canonical model operator qualifies both evaluator contracts,
  plans/applies a CAS default switch with independent OLL admission before
  publication, verifies read-back and supports per-revision drain/retirement.
  Preserve old model/request artifacts, source budgets and pre-profile receipts;
  pin provider boundaries for both new and legacy calls. No plugin rebuild,
  host patch, source migration, QMD rollout or second scheduler is required.

- **fix(memory): verify historical completion accounting without rewriting sources.**
  Add an explicit finite plan/apply operator and immutable warning-bound
  certificates. Health distinguishes fully verified effects from existing
  recovery cessation; active work, reactivation, changed sources and corrupt
  metadata remain fail-closed. Verify original static QMD handoff contracts and
  receipt-specific archived consumer policy without widening live authority or
  fabricating index evidence. Regression coverage preserves original warnings,
  rejects unsupported grouped outcomes and retains sealed effects after normal
  envelope expiry. No model replay, memory rewrite or host change is introduced.

- **fix(oll): record pre-spawn dispatch rejection without fabricated identities.**
  The nightly runtime CLI accepts absent dispatch/model references only for an
  explicit `accepted=false` acknowledgement. Accepted dispatches still require
  both references, and malformed boolean values fail closed. Regression tests
  exercise the real CLI against the file dispatch transport.

- **fix(memory): reconcile late host steering before run attachment.** When
  ordinary-shaped sources compete, await a bounded exact-session host transcript
  read before selection. Validate source, actor, transport, reply, content and
  current binding; CAS-enrich only live unbound checkpoints without changing
  their expiry or weakening ordinary write/retarget guards. Incomplete reads,
  resets, timeouts and service stop retain candidates rather than publishing a
  false ambiguity gap. Hook-level regression reproduces late metadata after the
  initial write and survives adapter restart. No host code or terminal debt is
  rewritten, and synthetic coverage does not claim a natural-source live E2E.

- **fix(memory): keep host-attested steering out of standalone run selection.**
  Persist the protected `steerTargetRunId` separately from `runId`, retain it
  across restart and replay, reject malformed/retargeted identities, and exclude
  steering from later ordinary-run candidates. Steering remains unverified until
  supported completion evidence exists; no fake skip, restoration or relaxed
  source-policy admission is introduced. Native prompt run annotations can be
  written later than the hook and are not assumed available at initial admission.
- **fix(memory): distinguish completion evidence in historical debt alerts.**
  Classify exact open identities into confirmed completed sources, failed runs,
  completion-unverified gaps, identity-unverified sources and unknown metadata.
  Count coverage is validated; legacy snapshots are explicitly unclassified.
  Reporting never changes source-debt, closure or cessation policy.

- **fix(memory): read canonical completion metadata during recovery expiry.**
  Validate prefixed unresolved receipts and checksummed feed state, and preserve
  nested pending source/candidate obligations. Regression uses the real feed
  producer; completion-only filename rules do not broaden other metadata stores.

- **fix(memory): terminate expired recovery in the existing Worker.** Explicit
  workspace opt-in reuses the evidence TTL and debt lease, bounds each batch to
  20 content-free policy-stop receipts, preserves manual history and reopens new
  errors/reactivation. Active work and unverified persisted effects are protected;
  unresolved expiry never becomes a semantic skip or recovered fact. Health and
  fleet reporting distinguish accounted omissions from verified restoration.
- **fix(memory): expose safe hook identity diagnostics.** Known missing transport,
  owner/source metadata and session conflicts retain distinct bounded diagnostics;
  unknown exceptions and arbitrary error text remain private. Runtime activation
  still requires the standard plugin digest rebind and read-back.

- **fix(memory): retain alert cooldown across idle and alternating fleet passes.**
  Independent per-workspace/signature delivery receipts migrate from v1 without
  forgetting confirmed sends. Workspace counters now separate error-free
  execution, actual work and explicit empty passes from historical memory debt.
  Completeness reminders no longer flap with current execution; unavailable
  initial snapshots alert without claiming recovery. Real CLI regression uses
  isolated state, synthetic delivery receipts and no host/model calls.

- **fix(memory): distinguish current execution from historical source debt.**
  Fleet notifications identify each workspace and its current execution stage
  with bounded, content-free diagnostic codes. Historical completeness remains
  separate from current run success; raw source and provider diagnostics are
  never relayed, and presentation changes do not reopen closed incidents.

- **fix(memory): prevent deferred context from starving fresh sources.**
  Scheduled selection falls back to an independent fresh-only batch when retained
  context consumes the evidence budget or ends a temporal segment before fresh
  sources fit. Immutable waiting sources, unfinished-job reservations, backoff,
  evidence TTL and inference budgets remain unchanged.

- **fix(qmd): bound coordinator embedding batches and flush reports.**
  The shared coordinator uses QMD's documented document-batch limit, defaulting
  to one document with an explicit bounded override. Index scope, model, rate
  limits and incremental maintenance remain unchanged. Large structured reports
  flush before exit while partial processing and errors retain failure status.

- **fix(oll): verify and provision exact Worker receipt authority.** Explicit
  bridge planning admits pinned batch v1/contextual v2 producers and verified
  current or historical evaluation policies under exact source scopes. Apply
  updates only the registry with configuration, projection and quality/model
  lineage CAS and read-back. Content-free watchdog checks expose missing or
  drifting authority; materializing nightly runs fail visibly instead of
  reporting an invalid bridge as an empty successful batch. Shadow diagnostics,
  canonical-source validation and rule-activation authorization stay separate.

- **feat(memory): account for explicit historical recovery write-offs.** An
  operator-reviewed exact inactive source set may receive an immutable cessation
  receipt without changing raw failures, queues or semantic closure. Worker and
  fleet snapshots distinguish written-off from restored sources; reactivation,
  additional failures or invalid metadata reopen debt or fail closed. Host
  admission and evidence-purge accounting remain unchanged.

- **fix(memory): finish authenticated historical admission recovery.** Terminal
  retry recognizes a verified native-history admission without rewriting its
  original terminal-gap checkpoint or treating its exact provenance receipts as
  downstream effects. Explicit invalid-admission review requires completion-stage
  source/run/session identity and the unchanged native provenance validators;
  defaults, evidence TTL, evaluator output validation and scope authority stay strict.
  Same-job contextual recovery publishes only a rebuilt proven terminal while
  retaining the old exhaustion marker. Finite recovery can explicitly process
  independent fresh evidence during backoff with every pending job's sources
  reserved; default scheduled behavior and retry/inference budgets are unchanged.
  An explicit native-restoration debt link authenticates the old/new envelope
  lineage without rewriting failures or declaring recovery itself successful.

- **feat(memory): retain source debt and prove applicable effects before closure.**
  Node-safe metadata capture guards lifecycle and standalone evidence deletion;
  a separate Bun verifier checks source/job/result, explicit disposition,
  canonical daily/domain effects and exact QMD index proof. Immutable compact
  certificates survive ordinary retention; ambiguous or grouped-no-assertion
  outcomes stay open. Legacy origins append proof without rewriting old records.

- **fix(memory): harden explicit recovery and release handoffs.** Terminal retry
  pins exact current source/binding/policy and rechecks TTL under its lease.
  Quote-producer migration journals block ordinary claim across partial handoff.
  Historical orphan quarantine keeps unresolved debt and archived effects,
  validates owner/canonical paths, rechecks drift and resumes its exact receipt.
  Code-only plugin rebind uses a complete approved fleet and durable per-artifact
  journal; the named CLI builds canonical bytes independently of caller cwd.

- **fix(memory): expose blocked scopes and separate fleet completeness.** Worker
  and fleet reports no longer treat lineage or incomplete/invalid migration
  barriers as healthy idle/zero-exit success. Blocked scopes use no inference
  budget; healthy scopes continue. Explicit completeness owners retain private
  incident history and verified closure independently of process success.
  Opt-in compact reports retain statuses/counts rather than truncated JSON.
  Idle passes can reconcile source proof after the shared QMD coordinator finishes.

- **fix(memory): preserve durable waits and additive topic lineage.** Runtime
  cache TTL/restart cannot expire a still-valid admission checkpoint. Exact
  additive project-topic extensions require the original target snapshot and
  preserve previous model/quality lineage, epochs and existing authority.
  Bounded episode context can cross a completed batch boundary without requeue;
  missing native transport provenance remains unavailable, never guessed.

- **fix(memory): retire drained model transitions before projection changes.**
  Non-main topic setup and canonical projection rollout archive the exact
  completed transition and a retirement receipt before publishing new bytes.
  Worker/domain leases, projection and inventory read-back, verified batch
  accounting and completed domain effects prevent dropping pending lineage.
  Outstanding work fails preflight; unknown or stale markers are never bypassed.
  Existing topic authority and model lineage rules stay unchanged. Batch reports
  now include sanitized per-scope transition blocker codes. Regressions cover
  real topic/CLI rollout, pending work, corrupt completion accounting, domain
  effects, restart after retirement and idempotence; no model/schedule changes.

- **fix(memory): keep isolated domain effects independent of aggregate access.**
  The domain consumer requires its exact owned/readable collection, but marks
  historical cross-domain aggregates only when current workspace policy allows
  them. Main v6 no longer fails on a registered but excluded `domains` collection.
  Production-resolver tests cover isolated main apply, dirty-only recovery,
  authorized project aggregate maintenance, and denied exact-domain access.

- **fix(qmd): resume exact existing collection registration.** The canonical
  provisioning helper checks physical registration metadata after authorization;
  an identical name/root/mask is a no-op, while root or mask drift fails closed.
  This allows activation of an already scaffolded topic without removing its
  existing collection. Both async and sync paths have regression coverage.

- **feat(memory): additive main topic domains.** Projection v6 retains the
  owner-only main family and gives validated exact topics precedence. The
  canonical topic provisioner adds domain/exact QMD collections without a new
  scheduler or a family replacement; it preserves model lineage and epochs,
  refuses pending family transfers, and excludes historical self receipts from
  domain effects. Registry/route drift remains fail-closed. Main-topic isolation,
  provisioner idempotence and transition mutation tests cover the new path.

- **fix(memory): fence completion work across service stop/restart.**
  Abort-aware feed reads drain without waiting for an unresponsive host SDK;
  late results cannot admit, expire, mutate cursors, or rearm stopped timers.
  Starts are single-flight, stop clears feed/retry caches, and empty feeds are
  evicted without deleting durable state. Retry logs include an opaque feed ID,
  operation stage and sanitized error code/fingerprint, with 15s–5m backoff.
  Matched admission debt remains durable. This fixes a reproduced lifecycle
  regression; it does not establish the cause of the observed Gateway OOM.

- **fix(memory): capture delayed native Codex finals through the visible-transcript SDK.**
  Completion feeds now match an exact source/run/session and paired host mirror
  provenance, retain source anchors across pages/restarts, rescan old cursors,
  and scan before final-wait expiration. Native results use a typed admission
  path instead of fabricated message-tool receipts. Lifecycle reconciliation
  checks durable completion obligations independently of service caches and
  retains corrupt/unavailable waits without publishing a false evidence gap.
  Explicit gap recovery can opt into a marked head/tail projection for long
  sources while pinning their full identity; default bounds remain unchanged.
  Regression tests cover native finals, deadline/unavailable reads, real plugin
  restoration callbacks, identity conflicts and bounded recovery.

- **fix(kg): inject the current projection into canonical Telegram direct sessions.**
  The bootstrap hook now normalizes colon-form OpenClaw runtime keys and maps
  an actor-matched direct contour through the canonical runtime-grant registry
  to the existing authority grant. Authority and runtime-grant entries are
  normalized too, so both `main` and exact colon-form personal grants remain
  compatible without relying on optional bootstrap metadata. Ambiguous,
  explicitly untrusted, actor-mismatched, group, and topic sessions remain
  fail-closed. Watchdog now reports an installed KG hook that lacks this
  direct-session contract.

- **feat(domains): make topic-domain creation complete Memory Worker and QMD setup.**
  In an already enrolled forum workspace, `add-domain.js --type topic-thread`
  now adds the explicit OpenClaw topic route through Gateway config CAS,
  registers the domain and exact-session QMD collections, extends the existing
  projection by one binding, republishes its pinned QMD snapshot, and verifies
  the complete read-back. Repeating the same command resumes partial setup.
  Fleet manifests, cron jobs and Worker runtime remain unchanged. Stale hook
  documentation no longer claims silent topic auto-binding.

- **fix(memory): restore the proven single-envelope contextual contract.**
  Contextual producer policy v15 uses the byte-identical frozen v13 prompt and canonical JSON
  envelope after v14 JSONL repeatedly returned incomplete source coverage.
  Historical v14 jobs retain their JSONL parser and policy identity; v15 keeps
  the strict canonical validator and one-inference-call budget without fallback.

- **fix(memory): reduce routine capture noise and account recovered completion
  deadlines.** Contextual prompt v13 now skips one-off mechanical requests and
  results unless they establish reusable state, and coalesces one bounded
  request with its reported completion into one compact assertion. Worker
  health retains every historical `final_wait_deadline` receipt but no longer
  reports active completion debt after the same exact source has passed
  admission, terminal semantic evaluation, and canonical daily-note apply.

- **fix(qmd/bootstrap/watchdog): preserve the managed-exec scheduler contract.**
  The QMD installer now emits an exec-only script (one tool call, synchronous,
  600/650/660 second nested budgets), propagates nonzero/incomplete execution,
  defaults fresh jobs to disabled, preserves ID/activation on update, and writes
  a declaration only after read-back. Init can explicitly provision it from an
  existing deployment manifest; workspace-only cannot. Watchdog detects live
  payload/schedule drift, unverified inventory, stale/failed reports and provenance,
  plus host-owned Workshop containment errors without modifying host code/models.
  Clean-install and operations documentation now distinguish scaffold, activation
  gates, successful scheduling and actual embedding/provenance evidence.

- **feat(memory): add source-specific QMD index and recall provenance.**
  A successful canonical apply now publishes an immutable, content-free index
  handoff after the exact dirty generation. The global maintenance coordinator
  reconciles those handoffs only after update and embed have completed the
  generation and an exact SQLite read-back matches collection root, entry
  anchor, and canonical digest; it then emits `qmd.index-generation.v1` and a
  `canonical_indexed` trace. Handoff publication rereads both the immutable
  apply receipt and the durable maintenance reason/generation; a same-root
  physical-index or collection-name rotation can be proven only by a unique
  same-root document read-back plus the exact vector row under the current
  registry allowlist, not by comparing unrelated generation counters. Apply
  receipts and handoffs remain retained while a newer dependent provenance
  artifact is inside its audit window. Coordinator provenance failures return
  a failing process status. New retrieval and utilization schemas
  reserve the content-free joins needed downstream, but deliberately ship no
  emitter: the installed OpenClaw hook surface exposes neither an authoritative
  QMD ranked-result artifact nor the final selected memory references. Those
  content-free shapes have no registered producer, authority rule, consumer
  admission, or writer until reviewed host adapters supply those durable
  predecessors.

- **fix(memory): resolve family QMD handoff by exact runtime session.**
  A v3 family canary must now pin its workspace registry slice and resolve each
  concrete runtime session to exactly one owned/readable `*.md` collection.
  The effective consumer policy records the canonical root, collection,
  registry digest and physical index key; resolution runs before canonical
  mutation and is rechecked at apply time. Missing, ambiguous, broad-mask,
  symlinked or drifted mappings remain recoverable as `qmd_pending` without a
  primary/name-prefix fallback. Dirty publication verifies `expectedIndexKey`
  before mutating coordinator state. The immutable apply receipt preserves the
  concrete binding used for the canonical write; a retry may adopt a newer
  registry/index revision only when both bindings prove the same exact
  canonical session root, and Recall Authority verifies that proof. Receipt
  lookup treats the operation record as canonical and repairs a missing entry
  alias after a crash between the two immutable publications.

- **fix(memory): make checkpointed runtime admission crash-accountable.**
  The runtime adapter now persists a monotonic checkpoint before publishing
  process-local correlation, resumes the trusted hook chain across adapter
  restart, and emits one immutable content-free gap receipt when a checkpointed
  candidate cannot reach ledger admission. Completed spool evidence is
  sanitized before publication and stripped after terminal disposition;
  content-free terminal state shares the 180-day replay-protection window, and
  the first immutable receipt repairs an interrupted checkpoint update. A
  per-candidate cross-process lock and full envelope+queue+trace probe prevent
  a post-admission crash from producing a second gap, partial ledger admission
  remains repairable, reordered hooks reuse the original completion timestamp,
  legacy v1 spools are sanitized and upgraded before replay, and
  transient projection failures retain work for retry. Corrupt records no
  longer block valid recovery. The guarantee deliberately
  begins at the first accepted `message_received` checkpoint—host failures
  before hook invocation remain a bounded transcript-SDK research item.

- **fix(memory): recognize live batch dispositions in shadow campaign baselines.**
  Campaign snapshots preserve `write`, `skip`, and bounded `defer` semantics
  from current batch terminal reason codes, keep technical failures distinct,
  and require an exact validated batch observation for every historical write.

- **fix(memory): make completed-spool and family-batch recovery crash-complete.**
  Completed runtime turns are durably spooled before ledger admission and
  reconciled on plugin startup; replay after either side of the admission
  boundary remains idempotent and rejects identity drift. Exact-scope workers
  no longer block on another family session's pending batch, and consumer work
  made permanently ineligible by a replacement policy receives a terminal
  disposition instead of remaining queued forever. The batch scheduler now
  discovers those nonterminal consumer records across replaced exact-scope
  boundaries so the terminal reconciler is always reachable.

- **fix(memory): bound semantic-defer replay and restore queue liveness.** A
  deferred batch gets one retry-neutral reconsideration window; replay of the
  unchanged immutable result then records terminal per-source traces instead
  of leaving the same bundle at the head of the evaluator queue forever.
  Pending jobs also honor the durable `nextAttemptAt` retry boundary before
  replaying provider or validator failures.

- **fix(memory): bind batch replay identity to evaluator releases.** Batch
  policy digests now include the prompt contract and installed plugin
  bytes, preventing a new evaluator from colliding with an immutable terminal
  created for an older deferred bundle. A managed scheduler installer also
  propagates nested `exec` status and nonzero exit codes instead of recording
  failed workers as successful cron runs.

- **fix(memory): require actor-aligned source citations in batch output.** A
  write assertion must now cite an exact current `source-turn` whose user or
  assistant segment matches `actorRef`; bounded reply context may support
  interpretation but cannot independently authorize a durable assertion.

- **fix(memory): close the consolidated batch contract gaps.** Batch apply and
  replay now reauthorize current producer and trace policy, validate the full
  canonical observation shape, pin exact plugin bytes, reread live consumer
  policy, run independent retention purge, and resume terminal recovery across
  crashes and stale locks.

- **feat(memory): make Recall Authority batch-aware.** Multiple assertions may
  share one source trace while retaining distinct observation, receipt, and
  canonical-entry identities; the compiler verifies full batch provenance.

- **feat(memory): bridge receipt-backed observer Decisions into OLL.** Only
  allowlisted batch Decisions with exact scope, evaluator policy, canonical
  receipt, destination read-back, and live rollout state are eligible.

- **feat(memory): preserve exact model routing, QMD handoff, and typed recall
  evaluation in the consolidated runtime.** The observer requests its sealed
  provider/model through a one-model plugin allowlist, daily-note applies can
  durably retry an exact QMD dirty handoff, and recall evaluation remains
  read-only, scope-bound, and reproducible.

- **feat(memory): expand the bounded batch canary to the main-agent family.**
  Projection v3 admits `agent:main:*` while retaining exact source-session
  provenance, owner checks, one model call per scheduled run, and one
  canonical daily-note apply per wake. Scope-aware claiming prevents one
  session applicator from consuming another session's queue.

- **fix(memory): stop bootstrap noise from inactive sessions and stale writer
  guidance.** Gateway startup now reconciles only daily notes that already
  exist; the active session bootstrap remains the sole lazy creator. KG v3
  bootstrap replaces the prompt copy of frozen `MEMORY.md` without mutating
  the file, canonical templates no longer advertise removed writer paths, and
  the zero-legacy watchdog covers those instructions.

- **refactor(kg): retire automatic legacy producer branches.** Mechanical
  session/daily extraction is permanently cursor-only without reading message
  bodies, domain and legacy OLL
  promotions are terminally suppressed, and the old configuration switch can
  no longer restore those writer calls. A static audit freezes this boundary.

- **fix(kg): make live plugin digest verification path-stable.** The status and
  rollout CLI now builds from the canonical repository working directory, so
  identical source bytes produce the same digest regardless of caller cwd.

- **feat(kg): add guarded OpenClaw live-turn ingress for KG v3.** A thin
  plugin binds typed save/retract calls to server-stamped inbound run,
  message, sender, and session metadata; each source turn has one
  expiring mutation authority. Per-workspace release/plugin projections keep
  installation dormant until explicit activation, with plan, byte read-back,
  readiness, status, and non-destructive rollback tooling.

- **feat(kg): contain legacy automatic KG ingress fleet-wide.** Session/daily
  extraction, domain promotions and legacy OLL promotions are suppressed while
  terminally consuming their checkpoints. Explicit v2 writes remain gated
  until typed v3 rollout reaches each workspace.

- **feat(cron): add deterministic maintenance primitives.** Global QMD
  maintenance can now be provisioned as an OpenClaw command job rather than
  an agent turn. `heartbeat-dispatch-check.js` provides a read-only trigger
  contract so a future split heartbeat scheduler invokes a model only when
  queued subagent work exists.

- **feat(cron): add opt-in no-model heartbeat installer.** A constrained
  OpenClaw script payload now executes the fixed runner/claim/spawn sequence;
  it supports disabled-canary rollout and leaves the legacy agent-turn
  installer untouched until an operator switches it deliberately.

- **fix(decay): replace stale empty projections with an explicit summary stub.**
  When all active facts become Cold or are filtered from the summary, the
  rebuild now replaces the prior Hot/Warm content instead of skipping the
  entity and leaving stale memory visible. Active facts remain in `items.json`
  and QMD.

- **fix(qmd): resolve dirty marks through canonical KG ownership.** KG writers,
  repairs and access flushes now use `qmd.workspaceKgCollection` after a
  shared-index cutover instead of retaining the legacy generic `life` name.
- **fix(cron): distinguish disabled heartbeat jobs from missing jobs.** The
  validation guard now uses `openclaw cron list --all` and reports an
  intentionally disabled job as a warning during a maintenance freeze.
- **feat(qmd): add explicit initial-backfill batches.** The coordinator accepts
  a registry-validated collection subset; `--initial-backfill` is rejected
  without that explicit scope and marks only the selected vectors dirty.

- **refactor(qmd): route bootstrap and watchdog diagnostics through the typed
  core.** Added narrow probe and collection-list operations plus a policy-bound
  synchronous diagnostic runner for existing synchronous callers. Initial setup
  now registers collections without running index maintenance; installer,
  bootstrap, and watchdog no longer create raw QMD subprocesses.
- **fix(qmd): make shared-index migration enter coordinated mode.** The
  migration proposal now switches workspace heartbeats to delegation after the
  raw-call cutover; the global coordinator remains disabled pending the
  separate embedding approval.

## 3.6.1 — 2026-08-07

- **refactor(qmd): centralize runtime maintenance ownership.** Bootstrap and
  session-end hooks no longer execute QMD. Workspace heartbeat uses the typed
  policy adapter in legacy/shadow mode and delegates without spawning QMD in
  coordinated mode. Added a manifest-validated global coordinator entrypoint
  for the single physical-index scheduler; routine maintenance still never
  uses `-f`.

## 2026-07-25

- feat(heartbeat): weekly rethink cadence (7-day gate + weekly-synthesis proximity check)
- feat(memory): BOILERPLATE_DENYLIST in memory-write.js — skip extraction artifacts before KG write
- feat(heartbeat): --apply-low-risk-proposals flag for rethink proposal audit trail
- refactor(heartbeat): replace isWeeklySynthesisRecent() with direct synthesis-tick check
- feat(rethink): proposals summary sent to main session via sessions_send (business language)
- feat(cron): add sessions_send to HEARTBEAT_TOOLS_ALLOW for rethink subagent

## 3.6.0 — 2026-08-07

- **feat(qmd): add privacy-safe global-index migration and provisioning.**
  Deployment topology stays in ignored local manifests. The migration planner
  is dry-run-first with hash-guarded config backup/rollback; named-index
  provisioning is idempotent, argv-safe, rejects collection drift, and never
  invokes `qmd update` or `qmd embed` automatically.

- **feat(qmd): add the disabled-by-default global maintenance coordinator
  core.** Trusted coordinator calls use explicit collection scope, while
  `update` remains index-wide. Atomic dirty generations, cross-process leases,
  stale recovery and failure-safe `update` → incremental `embed` coalesce
  writes without routine `-f`. Production call sites, scheduler and index
  topology are intentionally unchanged.

- **feat(cli): add the Bun-based Engram QMD CLI.** Added canonical workspace /
  physical-index resolution, argv-safe QMD execution, typed operation policy,
  read-only diagnostics, and controlled `search` / `query` / `vsearch` with
  mandatory collection scopes. JSON output uses stable result/error envelopes
  and exit-code semantics. Generic passthrough and public `update` / `embed`
  commands are intentionally absent.
- **feat(cli): add a safe launcher installer and architecture gate.**
  `scripts/install-cli.js` supports dry-run, idempotent install, version
  post-check, and ownership-safe uninstall in the Bun bin directory. The raw
  QMD audit freezes 27 reviewed legacy call sites until later migration PRs.
- **docs(cli): document install, protocol, rollout, and rollback.** Added the
  operator contract, trust boundary, canary procedure, four-heartbeat
  observation gate, and state-free rollback runbook.

- **fix(qmd): remove duplicate heartbeat maintenance.** The bootstrap QMD hook
  now skips cron, heartbeat, subagent, and ephemeral sessions, leaving Phase 4
  as the single `qmd update` owner for cron-driven Engram heartbeat. Interactive
  bootstrap freshness is unchanged. Heartbeat reports also avoid rewriting an
  unchanged daily note, preventing service-only index churn.
- **fix(cron): drain spawn queue before runner + use tools.exec.** Heartbeat
  cron payload now runs `spawn-claim` as Step 0 (stale queue) before
  `heartbeat-runner`, and again after the runner for this tick. Fail-fast on a
  long/backgrounded runner no longer leaves `hb-domains-write` queued forever.
  Payload calls `tools.exec` (allow-list), not `tools.shell_command`. Re-run
  `install-cron.js install` on each workspace to re-sync cron messages.
- **feat(extract): Domain-first KG policy.** By default, heartbeat extract
  writes to `life/` only for `main` and `meta-domain` sessions (e.g. General).
  Topic-thread / project / unbound chat sessions skip KG; durable memory is
  domain `decisions` / `status` / `changelog` via `hb-domains-write`. Watermark
  still advances so extract does not thrash. Override:
  `engram.json` → `extraction.kgPolicy` = `domain-first` | `all` | `main-only`.
- **fix(extract): rescans high-signal daily sections above EOF watermark.**
  `collectDailyCandidates` no longer starts at the physical line of
  `<!-- extracted:L… -->`. Agents write Events/Decisions/Learnings via
  `daily-note-append.js` above Heartbeat Report + watermark at EOF; the old
  cursor permanently produced `0 facts` while content existed (managers
  an unrelated synthetic project). Watermark remains a completion marker; idempotency is via
  `memory-write.js` dedup. Heartbeat Report / `## Next` stay non-candidates.
- **fix(domains): inline-noop peeks Decisions and Learnings, not only Events.**
  Decision-only topic days (empty Events) spawn `hb-domains-write`. Keyword
  gate against domain `decisions.md` applies only to Events-only notes so new
  topics are not suppressed by stale keywords.
- Fixed a heartbeat regression that merged `qmd.verticalAccess.collections`
  into every `qmd embed` invocation. `qmd.collections` is again the sole
  maintenance allowlist, so upper-level workspaces do not repeatedly embed
  child workspaces. Vertical vector auditing is now explicitly opt-in via
  `verticalAccess.checkEmbeddings: true`.
- Added opt-in `qmd.verticalAccess` checks to the built-in workspace watchdog.
  Hierarchical deployments can declare the complete expected external
  collection set and detect missing registrations, path drift, missing
  meta-domain references, and active documents without vectors
  (`WD-QMD-015`…`WD-QMD-020`). Flat deployments remain unchanged when the
  section is absent or disabled.

- Follow-up hardening for schema repair: `memory-write.js` now rejects invalid
  abstraction levels at the write boundary; `memory-repair.js` refreshes the
  derived facts projection and entity summary after repairs; validation skips
  `workflow.md` for all chat-bound domain types; CLI docs now list the optional
  validation and QMD update flags accurately.
- `memory-repair.js` can now repair invalid `abstractionLevel` values as well
  as confidence, and its optional validation uses the workspace's configured
  agent instead of forcing `main`.
- `validate.js` no longer requests `workflow.md` for `meta-domain` conversation
  contours, matching the existing topic-thread and domains-runner contracts.
- Documented the QMD runtime boundary: indexes are SQLite files, CLI embeds
  are short-lived processes, and the embed lock is scoped to one physical
  index. Separate workspace indexes may embed concurrently, so host-level
  RAM/VRAM limits belong in scheduler orchestration rather than data layout.
- Added capability-aware watchdog warning `WD-QMD-014` for heartbeat
  configurations that pass multiple `-c` collections to a QMD version without
  multi-collection embed support. Heartbeat now requests the structured
  `qmd.embed.v1` result and records lock-held/no-work/embedded outcomes.
- Decoupled the heartbeat cron orchestrator model from subagent defaults. Configure it with `models.heartbeat.orchestrator` (or `ENGRAM_HEARTBEAT_ORCHESTRATOR_MODEL`); when unset, existing cron models are preserved and new jobs use the OpenClaw agent default.
- Added watchdog CLI coverage for explicit multi-workspace selection via repeated `--workspace`, including duplicate-path deduplication and exclusion of unselected workspaces.
- **test(hooks): align domain-load coverage with v4** — replaced the v3 daily-note / system-event / spawn-mock assertions in `tests/engram-topic-domain-load.test.ts` and `hooks/engram-topic-domain-load/tests/handler.test.ts` with a single consolidated v4 test file (26 tests) that verifies the actual contract: payload is delivered via `event.messages` (no daily-note file write, no `openclaw` spawn, no system event). Coverage now exercises bound/unbound topic resolution, chatId sign symmetry, OC66 event-shape fallbacks, event-surface gating, failure modes, unarchive-on-message, and a documented pin of v4's no-idempotency design. The old `tests/engram-topic-domain-load.test.ts` was deleted as a duplicate. The new file no longer mutates `process.env` at module load, which also resolves the `scripts/hooks-state.test.ts` "session-start registers active session" TZ pollution (Cluster 3 of the 2026-07-17 test audit).

All notable changes to Engram are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this
project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
- **qmd:** KG write, access tracking, schema repair, and cross-entity
  contradiction paths no longer launch raw QMD subprocesses. Successful writes
  only mark an owned collection dirty for the coordinator. The former
  cross-collection semantic/contradiction checks report an explicit deferred
  status until they can run through a controlled read path with trusted caller
  context; `--qmd-update` on `memory-repair.js` is retained as a deprecated
  compatibility flag and does not run maintenance.
- **qmd:** session/domain registration and pending-domain promotion now use the
  typed, argv-safe QMD collection provisioning core. They register explicit
  collection scope only and never launch `update` or `embed`.

### Added
- `engram.json` template now seeds `qmd.collections` as a heartbeat
  maintenance allowlist (`primary`, `life`, `openclaw-root`). Workspaces can
  still register vertical child collections for read access, but heartbeat
  `qmd embed` should only maintain self-owned collections. `watchdog` now warns
  when meta-domain vertical access has no maintenance allowlist (`WD-QMD-008`)
  or when the allowlist includes child access collections (`WD-QMD-009`).
- **Read-only workspace auditor**: `scripts/watchdog.js` and
  `scripts/_lib/workspace-watchdog.js` report Engram workspace drift without
  applying fixes. Checks cover `validate.js`, QMD collection references,
  registry ↔ domain folders, heartbeat-state ↔ session dirs, KG v2 schema /
  likely test pollution, and missing `cron.expectedJobName`. Includes JSON
  report schema `engram.watchdog.v1`, `--output`, `--all --workspaces-dir`,
  `--no-core`, `--no-qmd`, `--exit-zero-on-warn`, docs in
  `references/watchdog.md`, and synthetic tests in `scripts/watchdog.test.js`.
  Follow-up tuning: `qmd-config` is no longer treated as test pollution by name
  alone, missing session state for dormant topic-bound domains is reported as
  informational, and meta-domain coverage now checks that child topic domains
  are included directly or via an aggregate `*-domains` / `domains` collection.
- **Meta-domain type**: new domain type `meta-domain` with `qmdCollections` field
  for vertical QMD access across lower-level workspaces. Supported in
  `add-domain.js` (`--type meta-domain`, `--qmd-collections`, `--peer`,
  `--topic` bindings) and `domains-runner.js` (expected files, heartbeat
  Phase 3/3.5). Auto-propagation: when a new domain is created, its QMD
  collection names are automatically added to all meta-domains in the same
  registry. Templates: `templates/domain/meta-domain/`. Reference:
  [references/meta-domain.md](references/meta-domain.md).

### Fixed
- `watchdog` now passes `engram.json`'s `qmd.index` to `qmd collection list`,
  so named-index workspaces are audited against their own collections instead
  of the default QMD index.
- `watchdog` no longer reports workspace-owned, custom-named QMD collections as
  vertical child overreach (`WD-QMD-009`). Ownership is resolved from the
  workspace-local `.qmd/index.yml`; external child collections remain flagged.
- `domains-runner.js` `parseHandoffField` / `parseJsonStrict`: accept LLM-style
  fenced ` ```json ` blocks for `Base-Hashes` and `Changelog-Entries`. The old
  single-line regex used `\s*` after the colon, which swallowed the newline and
  captured only the opening fence (` ```json `), then failed with
  `Unrecognized token '\`'` — leaving `hb-domains-write` handoffs stuck in
  `workspace/ops/heartbeat-spawns/handoff/` since 2026-07-09.
- `install-cron.js`: detect model / agent-id / workspace / recover-flag drift on
  existing jobs and re-sync `message` + `tools` + `model`. Previously an
  `isOnNewFormat` early-return left HB cron sticky on an outdated model after
  config change.

### Added
- `scripts/init.js` single-command fresh-install bootstrap with `--with-cron`,
  `--auto-detect-sessions`, `--with-sample-domain`, `--dry-run`, and
  `--skip-gateway-restart` flags. One invocation now creates the full
  memory structure (directories, templates, registry defaults, QMD
  collections, hooks, gateway restart, cron, validation) — see
  [SKILL.md §Quick Start](SKILL.md#quick-start).
- Auto-detection of Telegram group, forum (parent + per-topic), and
  direct-chat sessions from `openclaw.json` → `bindings[]`, filtered by
  the current `agentId`. Canonical sessionKeys:
  `telegram-group-{chatId}`, `telegram-group-{chatId}-topic-{topicId}`,
  `telegram-{accountId}-direct-{userId}`.
- Sample `getting-started` domain scaffolding via `--with-sample-domain`
  for onboarding new workspaces.
- `--dry-run` mode prints the full plan without executing.
- Structured summary at end of init: `Created N / Skipped M / Warnings W / Errors E`.
- `assets/templates/domain/registry.json` with cadenceDays defaults
  (`dev-project=7`, `cron-task=3`, `topic-thread=2`).
- `assets/templates/heartbeat-state.json` with `activeSessions: []` scaffold.
- `tests/init-fresh-install.test.js` with 14 integration cases covering
  dry-run, registry defaults, dir structure, template files, structured
  summary, sample domain, validate.js postcondition, force/conflict
  paths, ops/{observations,tensions}, and regression tests for
  sessionKey/heartbeat-state/gateway-restart bugs.

### Changed
- `scripts/init.js` now reads cron schedule from `engram.json` →
  `cron.schedule`, `cron.expectedSchedule.expr`, or `cron.staggerMinutes`
  (in priority order) when `--cron-schedule` is not provided.
- `scripts/init.js` always restarts the gateway after hooks/cron install
  (idempotent; respects `--skip-gateway-restart`, `--dry-run`, and
  no-openclaw-on-PATH). Previously gated on `--with-cron || --with-sample-domain`,
  which left hooks-only runs un-picked-up until a manual restart.
- `scripts/init.js` runs `validate.js --quality` at the end and fails loud
  on errors (instead of silently printing "✅ Memory system initialized").
- `scripts/init.js` creates `life/areas/` which `validate.js` expects but
  was previously skipped.

### Fixed
- **Silent bug (AC1)**: `copyTemplate()` referenced
  `assets/templates/domain/registry.json` but the template physically
  lived at `templates/domain/registry.json`. `init` continued silently
  and printed "Memory system initialized" even though the cadenceDays
  defaults were never copied. Template now lives at the path
  `init.js` looks up.
- Auto-detected sessions were never added to
  `heartbeat-state.json:activeSessions` (defined `populateActiveSessions`
  wrapper was never called). Now batched in
  `updateHeartbeatStateForSessions()` — one read, one write — and called
  for every detected session.
- Help text for `--cron-schedule` previously claimed derivation from
  `models.subagents_default` (a model id, not a schedule); corrected to
  reflect the actual `cron.schedule` / `cron.expectedSchedule.expr` /
  `cron.staggerMinutes` lookup chain.

## Previous releases

See git history for releases before this changelog was introduced.
