# Memory recovery and release operators

[Check or coordinate a staged Memory Observation release: `engram upgrade`](upgrade.md).

These are explicit administrative operations over trusted local state. They do
not infer operator authority from message text, relax citations, install host
patches, create schedulers, or declare memory restored merely because a handoff
finished. Plans/journals can contain exact identities and paths: keep them private
and outside indexed/public source trees. Test with synthetic fixtures first.

## Terminal batch retry

Large tool-free Worker prompts use the installed public OpenClaw Gateway SDK
over a private subprocess stdin once their UTF-8 size approaches Linux's
per-argument limit. Small requests retain the existing CLI. This changes only
transport: the exact prompt, model/thinking, system-agent selection, `modelRun`,
`promptMode=none`, administrator scope and strict no-fallback read-back remain
unchanged. The helper does not patch/copy host code or stage raw prompts in
files. OpenClaw's `infer model run --file` accepts images, not prompt text.

Nightly CLI completion is successful only when the batch is `completed` **and**
its `failed` workspace list is empty. Partial or cancelled runs preserve their
report and return nonzero through the existing deployment wrapper; diagnostic-
only shadow compilation remains diagnostic. A prior failed batch is history,
not something to rewrite after fixing its cause.

`recoverTerminalBatch` in `batch-terminal-recovery.ts` handles the admitted
failure classes `batch_provider_failure`, `batch_invalid_json`,
`batch_invalid_assertion` and `batch_source_coverage`. Coverage retry is another
bounded attempt, never permission to accept incomplete output. Profile-backed
jobs must retain their exact executable revision; changed registries, revoked
execution and missing profiles fail closed. Recovery pins the registry digest
alongside source/job/projection proofs and never adopts the new default.
Use the existing
`scripts/memory-observation-recover-terminal.ts` entrypoint with `--workspace`,
`--store-root`, `--job-id`, `--authorized-by`, `--authorized-at` and `--reason`.
Planning is the default; `--apply` publishes the approved retry. Its separate
reviewed-skip, reconciled and legacy-defer modes are not interchangeable with
this terminal retry contract.

Eligibility requires the canonical workspace-owned store, explicit non-future
approval, current observer ownership, exact binding fingerprint, compatible
source/evaluation policies and an admitted source checkpoint. The strict
compiler rebuilds the entire sealed bundle from retained envelopes/evidence.
Evidence must still be valid now, not only at the old approval time. Existing
results, observations or downstream effects require effect reconciliation
instead of blind replay. A locked second preflight detects source/queue/policy
changes. Immutable authorization pins envelope, job and projection digests.

A historical source whose original checkpoint remains `terminal_gap` can be
retried only when `isAdmissionGapRecovered` verifies its exact completed native
history admission and current envelope. The original checkpoint stays immutable.
Only that authenticated candidate's admission-recovery directory and original
gap receipt are provenance rather than downstream effects. Missing/corrupt
admission proof, unrelated receipts and real evaluation effects still block.

An already completed requeue receipt is history, not a new admission: idempotent
replay does not reset progressed queues or require expired raw evidence again.
An incomplete operation resumes its original authorization; it cannot silently
adopt unrelated live bytes. Failed eligibility preserves the original failure.

## Reviewed invalid admission evidence

`scripts/memory-observation-recover-gap.ts --review-invalid-evidence` is an
explicit opt-in for one original `evidence_invalid` admission gap. Default
eligibility is unchanged. The original failure must be at `completion_observed`
with known source-turn, run and session identities; pinned native-history import,
exact binding/actor/transport, same-run terminal completion, source bounds,
current source policy and fresh evidence remain mandatory. The immutable
authorization records `completion_evidence_invalid_native_history.v1` and pins
the original gap/checkpoint plus imported record. It never admits textless
sources, revokes scope checks, repairs model output or claims semantic closure.

Pinned imports may explicitly identify the supported visible-transcript SDK as
their source, without claiming a separate `sessions_history` read. Native SDK
sequence references must be labelled as such. All same-run terminal, actor,
transport, identity, bounds and exact-binding validators remain identical.

### Reviewed native model-turn continuation

`--review-run-continuation` is a separate opt-in for an original
`evidence_missing` gap at `run_attached`. The retained checkpoint must already
pin the exact source, runtime run and transcript session. Protected native
source and successful terminal records must share that run and an ordered
transcript branch; another candidate cannot own the run. Only the model-turn
mirror prefix may differ. The authorization pins the complete import and
records `exact_bound_run_native_continuation.v1`; the original gap remains
immutable. Unbound gaps, steering, wrong actors/sessions/runs, ambiguous finals,
expired evidence and revoked scope still fail closed. This mode is incompatible
with `--open-checkpoint` and never evaluates or declares the source restored.

For new live completions, a successful `agent_end` may omit the original user
row after compaction or native model continuation. The adapter accepts its
outcome only with the existing exact durable `run_attached` source, matching
session/run/source text and exactly one host-owned OpenAI native terminal
(`codex-app-server`, `runTerminal=true`, `stopReason=stop`, final/unphased).
Conflicting same-run channel sources, ordinary adjacent replies and missing
terminal provenance cannot use this path. Transport delivery is not inferred.

## Completion after an identical-job contextual retry

A reconciled contextual retry can produce the same job ID as its original
exhaustion. `reconciled-completion.ts` accepts this only with the exact completed
recovery authorization, original reconciliation/queue proofs, rebuilt persisted
contextual result, terminal and observations, and completed current source claims.
The old exhaustion `done` marker is first retained in that recovery journal as
`superseded-done.json`; only then is the proven terminal published atomically.
An unrelated conflicting done marker still fails closed. Crash resume does not
call the model again or overwrite old failure history. This is a publication
repair, not a new successful outcome, skip, scheduler or producer policy.

Finite recovery adapters can explicitly opt into
`BatchLiveWorker.allowIndependentFreshDuringBackoff`. Default scheduled behavior
is unchanged. The adapter can process due jobs or new unreserved sources while
another exact-scope job waits for its real retry time. Every source in every
unfinished scoped job stays reserved, including a mixed job's already-due rows;
sealed jobs, attempt counters, backoff times, policies, TTL and inference budget
are unchanged. Separately, ordinary scheduled selection now falls back to a
fresh-only frame when reconsidered deferred context would select no fresh input
(byte/turn bounds or a distant historical time segment). The old context stays
waiting and every normal fresh-only bound still applies. This narrow selection
fallback does not enable independent execution past an unfinished retry job;
that remains the explicit finite-recovery option above. No source is silently
requeued or declared skipped/closed by either scheduling path.

## Exact quote-producer migration

`migrateQuoteFailureToContextual` in `quote-producer-migration.ts` is a library
operator for an exact exhausted v1 `batch_source_quote_mismatch`. It requires
the reviewed source set, failure ID, explicit approval and a current authorized
contextual target policy. The complete original bundle must fit the current
target policy’s turn and evidence limits. It is not a generic fallback or retry
mechanism.

The envelope, raw evidence, source digests, TTL, partition and complete bundle
remain unchanged. The old failure/done/result identity is archived; only a new
producer-bound job identity and an explicitly reset handoff queue are created.
No model inference or canonical memory write occurs in the migration itself.
Source debt remains open until ordinary processing proves its effects.

The migration journal is a crash barrier, not another scheduler. Missing or
invalid authorization/completion leaves ordinary discovery and inference
blocked. Worker status is `blocked`, with the exact sanitized
`PRODUCER_MIGRATION_INCOMPLETE` or `PRODUCER_MIGRATION_INVALID` scope reason.
The CLI passes it through execution and fleet reporting; it is never healthy
`idle`. A blocked topic consumes no model-call budget and cannot starve healthy
topics. Resume the same approved journal, not a newly guessed source set.

## Historical orphan quarantine

`reconcileExpiredOrphan` in `expired-orphan-accounting.ts` separates an expired
historical job from active scheduling **without closing its source debt**.
Its options require an absolute workspace, exact job ID/digest, approval actor
and non-future approval time. Default `apply` is false; planning is read-only.

Eligibility checks canonical store paths and workspace owner, authenticates
the old bundle at a historical valid instant, and verifies that original
envelope/evidence/evaluator queue records are absent and every sealed input is
expired. Active downstream consumer work or resumable intermediate results
prevent quarantine. Archived results/applied effects are kept untouched and
digest-referenced, not mistaken for a new successful evaluation.

Apply first retains authenticated open TRACE debt, rechecks state, and seals an
`engram.memory-expired-orphan-accounting.v1` receipt with
`outcome: historical_orphan_quarantined`, `closedSources: 0` and
`canonicalWrites: 0`. Both the private `orphan-accounting` journal and scheduling
`done` marker refer to that same receipt. Health validates the protected debt
origin; a filename in `done` alone is not proof. Crashes after debt, journal or
done publication resume the exact operation without deleting debt or
recomputing an unrelated plan. New source/effect bytes cause refusal, not an
implicit extension of approval. The old policy is not added to readability.

## Native evidence restoration and immutable source debt

Refreshing missing evidence from exact authorized native history legitimately
changes the evidence/envelope hash, not source identity. Ordinary debt capture
continues to reject arbitrary proof drift with `DEBT_SOURCE_CONFLICT`.
`linkSourceDebtRestoration` is an explicit operator-only accounting step for an
already completed `engram.exact-native-restoration.v1` journal. It requires the
caller's exact authorization actor/time, canonical owner-only archive files,
unchanged source identity/scope/authority/policy, original envelope/queue hashes,
the current evidence recovery metadata and the completed restoration digest.

The immutable metadata link contains only identities/digests. Original failure
records remain byte-identical; further unreviewed evidence changes still fail
closed. The link is neither replay permission nor debt closure. Only the normal
exact source-effect verifier can close the debt against the restored envelope;
the resulting compact certificate retains the linked lineage after raw proof
retention. Unsupported multi-step restoration or existing conflicting links
require separate review rather than automatic overwrite.

## Code-only plugin release rebind

When the canonical source checkout is shared with live Workers, enumerate and pause all
enabled Worker jobs for this deployment and verify no active Worker before editing plugin-bundled
modules. Workers build the canonical bundle for their digest preflight, so an
unpublished source edit can otherwise cause a fail-closed mismatch before the
installed runtime changes. Keep the same job IDs, payloads and schedules; restore
their original enablement after installed/source/projection/runtime read-back.
This maintenance barrier is not a new scheduler. If code was already edited,
record any preflight failures honestly rather than treating them as lost facts
or clearing their run history.

`scripts/memory-observation-code-only-plugin-rebind.ts` has `plan` and `apply`
commands. It builds the canonical source bundle relative to the repository
root regardless of caller cwd. It does not install or restart the plugin.

The reviewed `engram.code-only-plugin-release-attestation.v1` input includes:

- exact from/to plugin digests and complete configured workspace IDs;
- explicit approval actor/time/reason;
- `allowedChangedSurfaces`: declare the reviewed changes once each, in any
  order. Unknown or repeated names fail closed. Keep the same list order once
  signed or hashed. The legacy runtime-adapter + ledger-purge-guard pair
  remains exclusive. Otherwise include execution-profile-code-compatibility
  and at least one of runtime-adapter or opt-in-telegram-peer-bindings;
  the latter requires no active v7 projection. For workspace-resolution
  also include runtime-adapter and use --from-openclaw on both steps.
  Example: `["runtime-adapter","workspace-resolution","opt-in-telegram-peer-bindings","execution-profile-code-compatibility"]`.
  Checks accumulate at planning, publication and resume. This is an operator
  declaration, not automatic diff analysis or permission to migrate policy.
- `unchanged: { evaluator: true, model: true, sourcePolicy: true,
  authority: true, consumerSemantics: true }`.

This is a deliberately narrow release contract, not permission to reuse the
attestation for arbitrary source, evaluator, or authority changes. Planning
checks configured fleet equality, canonical workspace paths, current projection,
quality and transition state. It is read-only except for the new plan output.
An explicit exception may preserve one named already-invalid transition only
if its exact original file digest and failure code match; it remains blocked,
not repaired or re-authorized.

#### Workspace paths and downgrade safety

Prefer the host inventory for inherited paths, profiles and custom state roots.
Run in the target instance's managed environment, with its trusted OpenClaw
executable on PATH and absolute OPENCLAW_STATE_DIR. Use `--from-openclaw`
**instead of** `--config <file>` on plan and repeat `--from-openclaw` on
apply and every resume. Each invocation runs `openclaw agents list --json`
locally, retaining only id and workspace. No CLI fallback to a guessed home
or the caller's working directory. Check that CLI and Gateway use the same
profile/config; freeze configuration and enrollment throughout maintenance.
The inventory must exactly match the independent manifest, including inactive
agents. A missing agent, moved path, different host-mode state root, failed
lookup or symlinked workspace blocks publication. Do not copy plans between
instances. The manifest always uses absolute normalized real paths.

For explicit config mode below, supply a resolved JSON object with
`agents.entries.<id>.workspace` absolute for every agent. Do not pass raw
JSON5, tilde paths, relative paths or unexpanded defaults. A plain explicit
plan stays v1. Host inventory or any inactive exception requires plan v2,
which older operators reject. The release attestation remains v1.
Discard **unapplied** v1 inactive plans and re-plan under v2. For partially
published v1 inactive plans, keep the barrier, preserve the journal and
reconcile under the originating release after independently verifying paths
and continued absence of inactive state. Never downgrade to a pre-exemption
operator to resume them. Do not rewrite schema tags, digests or journals.
Before rollback finish or reconcile publication under the matching operator.

Explicit mode, with deployment-owned files and managed state environment:

```bash
bun scripts/memory-observation-code-only-plugin-rebind.ts plan \
  --attestation /absolute/private/release-attestation.json \
  --workspace-manifest /absolute/private/workspaces.json \
  --config /absolute/private/active-config.json \
  --plan-out /absolute/private/rebind-plan.json

bun scripts/memory-observation-code-only-plugin-rebind.ts apply \
  --plan /absolute/private/rebind-plan.json \
  --journal-root /absolute/private/rebind-journal \
  --maintenance-barrier-id approved-existing-workers-barrier \
  --ack-workers-paused
```

The manifest supplies `workspaces: [{id, path}]` (or the supported registry
wrapper). The optional `inactiveWorkspaceIds` attestation field explicitly
lists configured workspaces that the operator has verified were never admitted to Memory Observation.
Include them in the manifest and active config, separately from
`exactWorkspaceIds`. Only absence of the entire
`memory-state/memory-observation` directory qualifies; an empty, disabled,
previously provisioned or symlinked state does not. No file is written in an
inactive workspace. Apply must read the actual active config again with
`--config /absolute/private/active-config.json` when using explicit mode with exclusions.
The full fleet and paths must still match, and any newly appearing observation
state stops publication or crash resume. Without the option, every configured
workspace must still have an active projection, as before. `OPENCLAW_STATE_DIR` comes from the deployment's managed environment;
no secret is copied to arguments or explicit environment values. Apply requires
installed target bytes, the matching source digest and an actual parent-owned
maintenance barrier. The acknowledgement flag does not pause workers itself.

Only projection plugin identity, matching quality identity and valid transition
target/checksum change. If an execution-profile registry exists, the reviewed
profile-aware variant also seals its original immutable snapshot and a narrow
plugin-only compatibility chain. Revisions, references, defaults and lifecycle
remain unchanged; later profile switches continue to reconstruct from that
origin. Any non-plugin projection change fails closed. Models, evaluation/source policies, all epochs,
bindings, old model lineage, queues and effects remain exact. The durable
per-artifact journal resumes partial publication by the same plan/barrier and
rejects external drift. Completion certifies file read-back, not loaded runtime
or natural-source E2E. The parent verifies installation/restart as required,
loaded generation and restored existing scheduler IDs through normal admin
controls. Do not patch installed host/runtime files as a substitute.

## Verification and recovery boundaries

The administrative model-transition drain preflight accepts an observation
whose operational daily queue has expired only when `persistedDailyEffectProof`
verifies its original receipt aliases, source/observation join, exact canonical
note entry and applicable QMD handoff/generation. Applicable domain receipts
and dirty proofs still have to drain separately. This reconstructs proof of an
already-applied effect, not a queue or current evaluator permission; it neither
replays the source nor closes source debt. Live queues and any missing or
changed proof remain blocking. The Worker/plugin identity is unchanged.

Tests: `batch-terminal-recovery.test.ts`, `quote-producer-migration.test.ts`,
`expired-orphan-accounting.test.ts` and `code-only-plugin-rebind.test.ts` under
`src/memory-observation/`. They exercise denial, crash/resume, exact source
identity, unchanged artifacts, canonical paths, current TTL and drift.
All approval labels and identities in public tests are synthetic.

See [source debt](memory-source-debt.md),
[runtime/lineage](memory-runtime-lineage.md) and
[fleet reporting](memory-fleet-isolation.md). Do not delete operational debt or
invent a semantic skip to make an audit green.


## Exact current-source binding

The production `before_prompt_build` hook uses the host's protected top-level
`currentUserMessageId`, not a value extracted from the prompt or transcript.
The ID must name one captured `channel-user:v1` source in the same runtime
session. The adapter verifies source/content, current binding, channel/owner,
source TTL, session/run identity and absence of steering. Competing checkpoints
are neither selected by recency nor modified. Missing identity fails closed;
`agent_turn_prepare` without it defers to `before_prompt_build`.

This replaces the production late-steering scan: a long exact-session transcript
could hit its bounded read budget before reaching the current source. Raising
that budget is not the fix. Legacy reconciliation helpers remain available for
explicit compatibility/testing, not on the production selection path. Native
`agent_end`, supported final-source message completion and durable completion
feed handling remain the completion contracts; a sent Telegram message alone
is not a source-completion proof.

## Still-open admission recovery

`scripts/memory-observation-recover-gap.ts --open-checkpoint` plans by default;
`--apply` admits an exact still-live `persisted` checkpoint with no run/session
binding. Supply absolute workspace, pinned inventory path/digest, exact message
ID, dated operator authorization and reason. It is incompatible with bounded
source or invalid-evidence review modes. Pause capture and existing Workers for
all affected scopes before apply: recovery run locks do not fence foreground
attachment. Never manufacture historical hook calls.

Imports require protected native user/run/mirror metadata, the same exact
actor/transport/reply/source text, one ordered same-run successful terminal,
current observer binding/source policy and fresh evidence. SDK-only inventories
carry `engram.native-visible-history-pair.v1` with exact agent/session/opaque
cursor and genuine source/terminal entry IDs plus visible sequence. They never
invent `transcriptPosition.rawSeq`; raw-history imports keep their original
provenance checks. Unrelated run owners, duplicate claims, steering, unsupported
or missing completions and terminal gaps are rejected.

Under run then candidate locks, a second preflight pins immutable authorization,
advances the original checkpoint through canonical stages and invokes only
`MemoryObservationLedger.admit`. Creation/expiry and actual completion time are
preserved. Crash resume is journaled and idempotent after raw source clearing.
The operator neither evaluates the source nor writes canonical notes, proves
semantic closure, resets deadlines or writes off historical debt. Normal Worker
receipts and read-back remain a separate proof after schedules resume.

Refreshing native evidence does not extend the live compiler's original
source-age bound. Sources outside that bound stay queued with their debt and
retry counters unchanged; when no eligible fresh work remains, the Worker
reports `blocked: source_age_exceeded`, never a semantic skip or healthy idle.
They cannot starve in-bound fresh sources. Recovering beyond the current bound
requires a separately reviewed policy/operator path, not another evidence refresh.

The scheduled CLI keeps this specific exclusion in `historicalBlockers` and
`execution.warnings`, separate from active `qualityBlockers`. It degrades memory
health, but alone returns exit 0: unchanged historical debt must not accumulate
cron execution failures and disable capture of new sources. Current evaluator,
writer, QMD delivery and unknown/authorization/migration blockers still return
nonzero. Queues, debt, source timestamps and retention remain unchanged; this
classification is neither write-off nor proof of restoration.

### Optional signed text in a Telegram topic

Telegram-only installations need no author file. Existing topic bindings, Telegram sender attribution and delivery policy stay in effect. Updating a pinned observer binary still requires the normal code-only digest rebind for unchanged deployments.

To trust an additional ingress, set Gateway environment variable `ENGRAM_TOPIC_AUTHORS_FILE` to an operator-controlled JSON file outside writable agent workspaces. Index it by exact canonical topic session key, for example:

```json
{
  "agent:project:telegram:group:-100123:topic:42": {
    "profileId": "gateway-profile-id",
    "publicKey": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----",
    "actors": { "abcdefghijklmnop": "123456789" }
  }
}
```

Only map verified, bot-specific author references to Telegram user IDs. The trusted ingress enforces membership and signs UTF-8 JSON `["atlas:topic-input:v1",ref,nonce,sessionKey,sessionId,text]` with Ed25519. The run ID is `t1.ref.nonce.signature` with unpadded base64url fields (12, 12 and 64 bytes). Only direct, non-delivering webchat text from that Gateway profile qualifies. The plugins independently check persisted input before delivery and after successful completion. The evidence channel remains openclaw. Remove an entry to revoke it. This opt-in does not add a transport to generic recovery tools. Do not enable it during a code-only rebind.

### Existing non-forum group on main

The same optional author file accepts an exact group key such as `agent:main:telegram:group:-100123`. It grants no access to topics, other groups or unverified web messages. Preserve the existing `group-direct` domain and session. Configure context delivery separately for that key. Telegram-only hosts need no changes.

To extend a batch Worker that already owns exactly `agent:main:main`, use `plan-batch-canary` with `--workspace`, `--add-group-domain <existing-slug>`, `--qmd-manifest`, `--approved-by` and `--approved-at`. The group must be explicitly enabled without topics and have one unambiguous Telegram group route to main. Provide the exact daily note collections and an owned, readable collection for the existing domain directory. The plan retains the owner binding, evaluation policy, scheduler and capture boundary. Review the plan before passing the same arguments and `--plan-digest` to `enable-batch-canary`. Keep this addition separate from an observer digest rebind or model transition.

Verify author attribution, Worker receipts, QMD search and domain delivery independently. A session diary can contain a fact before it reaches the domain.
