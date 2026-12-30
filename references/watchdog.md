# Engram Watchdog

Engram Watchdog is a **read-only workspace auditor**. It checks drift around an
Engram workspace and reports what needs human attention. It does not fix,
migrate, delete, archive, create QMD collections, or edit cron jobs.

Use it when `validate.js` is clean but the workspace still looks suspicious:
QMD collections missing, registry and domain folders disagree, topic sessions are
not tracked, KG seed files use old fields, or cron drift checks are disabled.

## CLI

```bash
# Audit one workspace
bun skills/engram/scripts/watchdog.js --workspace /path/to/workspace

# Machine-readable report
bun skills/engram/scripts/watchdog.js --workspace /path/to/workspace --json

# Write report to a file
bun skills/engram/scripts/watchdog.js \
  --workspace /path/to/workspace \
  --json \
  --output /path/to/workspace/ops/watchdog/latest.json

# Audit several explicit workspaces
bun skills/engram/scripts/watchdog.js \
  --workspace /path/to/workspace-a \
  --workspace /path/to/workspace-b \
  --json

# Discover workspaces under an explicit directory
bun skills/engram/scripts/watchdog.js \
  --all \
  --workspaces-dir /path/to/workspaces \
  --json
```

`--all` is intentionally explicit: public installs should not assume a global
`/opt/openclaw/workspaces` path. You can also set `ENGRAM_WORKSPACES_DIR` and
then pass `--all`.

## Options

| Option | Purpose |
|---|---|
| `--workspace <path>` | Workspace to audit. Can be repeated. |
| `--all` | Audit every workspace discovered under `--workspaces-dir`. |
| `--workspaces-dir <path>` | Root directory for `--all`. |
| `--json` | Print a machine-readable report. |
| `--output <path>` | Write the same report to a file. |
| `--no-core` | Skip the `validate.js` wrapper check. Useful for focused tests. |
| `--no-qmd` | Skip QMD collection checks. Useful when QMD is unavailable. |
| `--no-routing` | Skip Telegram topic route checks. |
| `--no-hooks` | Skip runtime hook drift checks. Useful in isolated CI fixtures without OpenClaw. |
| `--exit-zero-on-warn` | Return exit code `0` for warnings-only reports. Useful for cron/reporting jobs. |

## Exit codes

| Code | Meaning |
|---:|---|
| `0` | Clean, or warnings-only with `--exit-zero-on-warn`. |
| `1` | Errors found. |
| `2` | Warnings only. |
| `3` | Invalid args / no workspace. |

## Report format

```json
{
  "schema": "engram.watchdog.v1",
  "generatedAt": "2026-07-15T00:00:00.000Z",
  "workspace": "/path/to/workspace",
  "status": "warn",
  "summary": {
    "errors": 0,
    "warnings": 2,
    "info": 0,
    "findings": 2,
    "fixed": 0,
    "readOnly": true
  },
  "findings": [
    {
      "code": "WD-QMD-004",
      "level": "error",
      "message": "QMD collection reference is missing but canonical domain-prefixed candidate exists: project-general",
      "path": "engram.json",
      "fixable": false,
      "details": {
        "source": "engram",
        "domain": "project-general",
        "collection": "project-general",
        "candidate": "domain-project-general"
      }
    }
  ]
}
```

`fixed` is always `0` in the auditor. `fixable` is currently informational and
remains `false` until a separate explicit repair tool exists.

## Checks

### Core validation

`WD-CORE-001` runs existing `validate.js` as an additive check. Watchdog does not
parse human output for repairs; it treats non-zero exit as a core error.

### Runtime hook drift

- `WD-HOOK-000` — hook drift check skipped because source/runtime hooks directory could not be found.
- `WD-HOOK-001` — Engram source hook exists but runtime hook is missing or not built; run `install-hooks.js --force` and restart OpenClaw.
- `WD-HOOK-002` — runtime `handler.js` differs from a local rebuild with the current Bun version. Verify the source revision and build toolchain before reinstalling. The check builds in memory from the canonical skill root and never executes the hook.
- `WD-HOOK-003` — runtime hook is missing `HOOK.md`.
- `WD-HOOK-005` — canonical hook bytes could not be rebuilt or read for verification.
- `WD-HOOK-006` — runtime `HOOK.md` differs from source or could not be read.

`WD-CRON-006` is informational when a valid, effective batch observer owns
selected partitions and the legacy heartbeat has no declared identity. Memory
Worker scheduling is audited separately. An incomplete heartbeat pin retains a
warning. `WD-MW-PAYLOAD-UNVERIFIED` remains informational for legacy script
payloads whose workspace argument cannot be verified without interpreting code;
wrong entrypoints, disabled jobs and observed execution failures remain visible.

### Observed Telegram topic routing

When the platform-default workspace is selected, the CLI compares effective
Telegram group configuration with one read-only OpenClaw session inventory.
Only session keys are used; transcripts are not read.

- `WD-ROUTE-001` — an observed topic has no explicit route in a group whose
  enabled sibling routes agree on one non-main agent. Reports the observed
  and inferred expected agents. Inactive/pending topics without sessions,
  intentionally disabled topics and groups with split ownership do not
  produce this error.
- `WD-ROUTE-002` — a stored session disagrees with an explicit route. This is a
  warning: inventory may still contain sessions from before a route repair.
- `WD-ROUTE-003` / `004` — observed group has no explicit group config, or a
  configured topic has no stored sessions, respectively.
- `WD-ROUTE-000` — route evidence is unavailable or partial; absence of a session
  cannot establish that a topic is unused.

### QMD registry consistency

- `WD-QMD-000` — QMD command unavailable or `qmd collection list` failed.
- `WD-QMD-001` — referenced QMD collection is missing.
- `WD-QMD-004` — unprefixed collection is missing, but `domain-{slug}` exists.
- `WD-QMD-005` — domain folder exists, but `domain-{slug}` collection is missing.
- `WD-QMD-007` — referenced QMD collection exists but indexes zero files.
- `WD-QMD-010` — a local `domain-*` collection points somewhere other than its canonical domain folder; external paths explicitly declared by a meta-domain are allowed.
- `WD-QMD-011` — a collection recursively indexes the entire workspace.
- `WD-QMD-012` — an unreferenced domain collection indexes zero files.
- `WD-QMD-013` — a collection path is outside the workspace without an explicit meta-domain declaration.
- `WD-QMD-014` — `qmd.collections` contains multiple maintenance collections,
  but `qmd capabilities --format json` does not report multi-collection embed
  support. Newer QMD versions that advertise the capability pass this check.
- `WD-QMD-015` — optional `qmd.verticalAccess` contract is invalid.
- `WD-QMD-016` — an expected vertical collection is missing from the physical
  QMD SQLite index.
- `WD-QMD-017` — an expected vertical collection is registered with a path
  different from its declared canonical path.
- `WD-QMD-018` — an expected vertical collection is absent from every
  meta-domain search contour.
- `WD-QMD-019` — an expected vertical collection has active documents without
  stored vectors.
- `WD-QMD-020` — the configured SQLite index could not be inspected read-only.

Sources checked:

- `memory/domains/registry.json -> domains.*.qmdCollections`
- `engram.json -> qmd.collection`
- `engram.json -> domains.*.qmdCollections`

### Optional vertical workspace access

Flat and single-workspace Engram installations need no extra configuration.
The vertical audit runs only when `engram.json.qmd.verticalAccess.enabled` is
`true`; when the section is absent or explicitly disabled, watchdog behavior is
unchanged.

```json
{
  "qmd": {
    "verticalAccess": {
      "enabled": true,
      "indexPath": "/srv/openclaw/workspaces/upper/.qmd/index.sqlite",
      "collections": {
        "project-memory": {
          "path": "/srv/openclaw/workspaces/project/memory/agent-project"
        },
        "project-domains": {
          "path": "/srv/openclaw/workspaces/project/memory/domains"
        }
      },
      "requireMetaDomainReference": true,
      "checkEmbeddings": false
    }
  }
}
```

`collections` is the complete expected external collection set for that
physical index. Do not add child collection names to `qmd.collections`; that
field remains the heartbeat maintenance allowlist for collections owned by the
current workspace.

`checkEmbeddings` defaults to `false`. Enable it only when the upper workspace
deliberately owns vector maintenance for those external collections. In the
normal isolated-index hierarchy, child workspaces maintain their own vectors
and upper workspaces keep vertical registrations for read/query access without
re-embedding them on every heartbeat.

The vertical check opens only the explicit `indexPath` with SQLite read-only.
It does not run `qmd update`, start `qmd embed`, or acquire QMD locks.

### Domain registry ↔ filesystem

- `WD-DOMAIN-000` — registry missing/invalid or `registry.domains` has wrong shape.
- `WD-DOMAIN-001` — registry domain has no folder.
- `WD-DOMAIN-002` — folder has no registry entry.
- `WD-DOMAIN-003` — meta-domain has no `qmdCollections`.
- `WD-DOMAIN-004` — chat-bound domain is missing its binding; meta-domains may use `topic`, `peer`, or `group`.
- `WD-DOMAIN-005` — expected domain file is missing.
- `WD-DOMAIN-006` — meta-domain search contour does not include a child domain collection directly or via an aggregate `*-domains` / `domains` collection.

Expected files follow current domain templates:

- all domains: `README.md`, `decisions.md`, `status.md`, `changelog.md`
- `dev-project` / `cron-task`: plus `workflow.md`
- chat/meta domains: plus `agents.md`

### Heartbeat state ↔ session dirs

- `WD-SESSION-000` — `heartbeat-state.json` missing or invalid.
- `WD-SESSION-001` — session directory exists but state has no entry.
- `WD-SESSION-002` — state references a missing session directory.
- `WD-SESSION-003` — stale `openai-*` session dir outside active state.
- `WD-SESSION-004` — topic-bound domain has no matching session dir/state yet (informational for dormant topics).
- `WD-SESSION-005` — session state is older than 30 days.

### OLL cutover and state separation

- `WD-OLL-010` — legacy heartbeat OLL admission is still enabled.
- `WD-OLL-011` — deprecated heartbeat OLL keys or legacy subagent run records
  were reintroduced after cutover.
- `WD-OLL-012` — `oll-nightly-state.v1` is missing/invalid or its activation
  state disagrees with `engram.json`.
- `WD-OLL-013` — an active legacy rethink/rethink2/autoresearch queue or
  handoff record remains after cutover.
- `WD-OLL-014` — a managed adaptation directory is missing, contains a
  non-JSON/QMD-visible file, or holds a foreign-workspace projection.
- `WD-OLL-015` — nightly or active adaptation is enabled without a matching
  `oll.workspace-rollout-state.v1` projection and exact target mode/status.

These checks are read-only. Repair is performed only by the explicit
`oll-legacy-cutover.ts` and `oll-rollout.ts` workflows, which produce backup,
quarantine, release, and rollback evidence. Watchdog never performs rollout.

### Daily-note QMD binding failures

`WD-MW-027` reports pending `qmd_binding_unavailable` observations immediately,
grouped by the exact source session. A missing or invalid source is counted
separately as unverified. For each verified session the auditor rechecks the
current exact-session binding using a queued source date and reports a
controlled diagnostic (for example, `missing exact-session collection`).
This is a current preflight, not a reconstruction of the original failure.
The auditor does not modify the queue, replay observations, read another
workspace's notes or invoke QMD search, update or embed for this check.

### Worker → OLL receipt admission

`WD-OLL-024` is a blocking runtime configuration error: actorRegistry or
companyRuleStore escapes the managed state root, the actor registry is
unavailable/invalid, or its runtime identity/mode cannot be resolved. It uses
the same read-only preflight as OLL rollout and nightly discovery, including
when heartbeat state is absent. Pass `--state-root <exact-nightly-root>` for a
nondefault deployment; otherwise watchdog uses `ENGRAM_STATE_ROOT` or the
existing runtime default. It does not create registries or change grants.

The main audit always checks the authority bridge independently of heartbeat
state, cron success and candidate thresholds. Only positive-allowlisted daily
Decisions/Learnings are considered. Canonical entries may be read to distinguish
integrity debt from authority drift; no chat or note text appears in the report.

- `WD-OLL-016` — active observer-owned daily sources lack the OLL receipt registry,
  including before the first receipt is produced.
- `WD-OLL-017` — registry schema, digest or workspace identity is invalid.
- `WD-OLL-018` — current applicator, exact source scope/class, evaluator policy or
  compiler execution mode is not admitted.
- `WD-OLL-019` — persisted allowlisted applied decisions/learnings fail the
  bridge gates (producer epoch, policy, scope, class, applicator or rollout).
- `WD-OLL-020` — bridge configuration, projection or receipt metadata cannot be
  fully inspected. Failure stays visible without printing raw JSON/content.
- `WD-OLL-021` — informational: nightly/compiler is disabled; no automatic enable.
- `WD-OLL-022` — content-free counts. Passing admission is not evidence of full
  canonical-source validation, candidate selection, evaluation or rule injection.
- `WD-OLL-023` — historical receipts fail canonical-source verification and are
  excluded without widening trust; investigate Worker integrity debt separately.

The auditor never grants trust, edits registries, reruns OLL or activates rules.

### KG schema and likely pollution

- `WD-KG-001` — invalid `items.json` or missing required v2 fields.
- `WD-KG-002` — legacy/old seed fields (`title`/`content` without `fact`).
- `WD-KG-003` — non-canonical category.
- `WD-KG-004` — likely test pollution by path, tags, or text.

This is deliberately conservative: likely pollution is a warning, not a delete
instruction. Engram's no-deletion rule still applies.

### Cron and QMD scheduler drift (current runtime checks)

The CLI reads one caller-scoped `openclaw cron list --all --json` snapshot plus
minimal effective config/plugin observations. Library callers opt in with
`cronPayload=true`; tests can supply observations. `--no-runtime` explicitly
marks runtime health unverified. Partial/inaccessible inventory is not absence.

- `WD-CRON-006` — no expected heartbeat identity.
- `WD-CRON-*` — pinned heartbeat payload/schedule drift, duplicate/disabled jobs,
  or unverified visibility. Reviewed payload hash is not interchangeable with
  a generic substring match.
- `WD-QMD-SCHEDULER-DECLARATION` — coordinated mode lacks a readable declaration.
- `WD-QMD-SCHEDULER-MODE` — workspace is not coordinated despite a shared declaration.
- `WD-QMD-SCHEDULER-CONTRACT` — not the canonical fail-closed `script` wrapper,
  one synchronous managed exec, budget 1, nested timeout, exec-only tools.
- `WD-QMD-SCHEDULER-DRIFT` / `DUPLICATE` — live job differs from declaration or
  another enabled coordinator shares its identity.
- `WD-QMD-SCHEDULER-UNVERIFIED` / `DISABLED` / `NEVER-RUN` / `STALE` — visibility,
  activation and schedule-freshness states, distinct from execution failure.
- `WD-QMD-SCHEDULER-EXECUTION` — latest cron execution failed.
- `WD-QMD-SCHEDULER-REPORT*` / `PROVENANCE` / `DEFERRED` — missing/stale/failed or
  partial coordinator result, failed workspace reconciliation, or deferred lease.
  A `clean` pass is valid but not evidence of newly built vectors.
- `WD-WORKSHOP-RUNTIME` — observed host review containment refusal; host-owned,
  no automatic Engram repair or model/guard changes.
- `WD-WORKSHOP-UNVERIFIED` / `EXECUTION` — never-run or other failed review,
  restricted to the workspace's agent identity.

Declaration resolution: explicit `--qmd-scheduler <absolute-path>` (shared across
selected workspaces), then `qmd.maintenance.schedulerDeclaration`, then the local
`ops/qmd-global-migration/maintenance-scheduler.json` convention. For a fresh
installation the manifest can live anywhere; bootstrap records the pointer.

The auditor never evaluates cron scripts, reads credential values, repairs jobs,
or runs update/embed. Cron status/report checks are not full physical-index or
source-message E2E proof. Memory Worker plugin/route/scheduler checks remain
independent; v2 archive findings remain separate from active health.

## Read-only guarantee

The auditor only reads files, opens an explicitly configured QMD SQLite index
read-only, and invokes read-only commands (`validate.js` and
`qmd collection list`, OpenClaw cron/config/plugin inspection). It does not:

- edit workspace files;
- edit KG facts;
- create/remove QMD collections;
- archive session directories;
- install/update cron jobs;
- restart OpenClaw.

## Scheduling recommendation

If scheduled, run as a reporting job, not inside the heartbeat critical path.
Use `--exit-zero-on-warn` when the scheduler should treat warnings as a
successful audit run and rely on the JSON report / notification layer for human
attention.

```bash
bun skills/engram/scripts/watchdog.js \
  --workspace /path/to/workspace \
  --json \
  --output /path/to/workspace/ops/watchdog/latest.json \
  --exit-zero-on-warn
```

### Retired heartbeat probes (fleet maintenance)

For each explicitly retired workspace, pass `--retired-heartbeat` to
`validate.js --json` and feed the result to `auditRetiredHeartbeatProbe`
from `scripts/_lib/heartbeat-probe-watchdog.js` **before** filtering legacy
cron findings. Route returned findings by level. `WD-CRON-RETIRED-PROBE`
is an error even for failed CLI attempts; `WD-CRON-PROBE-UNVERIFIED` warns
about missing/invalid telemetry. This check consumes the existing report;
it does not run cron, infer retirement, or replace live scheduler audits.
Standalone watchdog runs without this fleet input do not make this check.

### Worker scheduling and independent fleet monitoring
For a family group without an exact collection, the Worker checks the resolver
once per due scope per wake. A missing destination retains queued evidence,
flags degraded health and does not authorize another workspace. Recheck on
the next wake. WD-MW-027 reports QMD failures, operation receipt count and
oldest age when available. A receipt alone is not proof of index completion.

Call fleetFreshness(manifest, pass) from an independent maintenance job on the
existing fleet latest.json. Require a matching scheduler, one result per
configured workspace, fresh timestamp (30 minutes by default) and successful
inner results. A missing pass is an error. Monitor maintenance delivery
independently; a successful cron exit is not proof of fleet completeness.
