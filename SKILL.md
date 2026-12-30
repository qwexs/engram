---
name: "engram"
description: "Engram memory operations, staged upgrades (systemd or foreground), and OLL rule replies: для агента, только здесь, для группы, отменить."
---

# Engram Memory System

## Staged upgrades

For an explicit Memory Observation release request, read [upgrade.md](references/upgrade.md).
For identical plugin bytes only, see the source-only Git revision checks there; require zero rebound workspaces and full fleet verification.
Use the isolated reviewed candidate outside the target service. For a systemd
installation select ENGRAM_SYSTEMD_UNIT; never start a second supervisor.
Run `engram upgrade --json`; require `ready`, not `plan-only-no-host`.
Only on authorized apply with ingress and other writers drained, run
`engram upgrade --apply --json`. Require `complete` plus normal service,
cron and fleet read-back. A rollback is not success. On exit 8 retain the
lock and reconcile. Never silently bootstrap an old runtime without its RPC.

> Repository-owned source. Changes require an explicit maintenance request.
> [Package version](package.json) can span multiple builds. Identify the running
> build by its deployed revision (release manifest or Git SHA). Check the CLI
> flags in that same build before using them.
> Use the canonical installed scripts; do not make divergent workspace copies.
> Changelog: [CHANGELOG.md](CHANGELOG.md) · Script reference: [references/scripts.md](references/scripts.md) · Watchdog: [references/watchdog.md](references/watchdog.md)

## Worker incident triage

Separate pending work, missing evidence and retired candidates. A missing queue
row is not completion. Check both receipt aliases and the exact daily marker and
body. Never backfill approval fields, widen QMD scope, or mark an archived
candidate as applied. For explicitly approved retirement, isolate only inactive
artifacts with a reversible manifest outside active scans; keep daily notes,
receipts and source accounting intact. Monitor WD-MW-027 independently.
Recovery of a lone claimed record requires a matching Worker and plugin release;
follow [upgrade requirements](references/upgrade.md).

## Quick Start

```bash
# Initialize complete memory system
bun skills/engram/scripts/init.js --agent-id main --qmd-variant auto

# With a disabled heartbeat canary (recommended first step)
bun skills/engram/scripts/init.js --agent-id main --qmd-variant auto --with-cron

# Enable the cron only after watchdog/canary verification
bun skills/engram/scripts/init.js --agent-id main --qmd-variant auto --with-cron --enable-cron

# Provision an additional workspace without shared hooks/config/restart/cron
bun skills/engram/scripts/init.js --workspace /path/to/workspace --agent-id work --workspace-only

# Force merge into existing workspace
bun skills/engram/scripts/init.js --force

# Read-only workspace audit (no fixes)
bun skills/engram/scripts/watchdog.js --workspace /path/to/workspace --json
```

Fresh full init installs the complete 11-hook managed set, restarts the gateway, and
requires the OLL rule-context and rollback hooks to be eligible/loadable in the
runtime read-back. `--workspace-only` intentionally skips every shared runtime
mutation. Cron provisioning is disabled by default and requires explicit
`--enable-cron` after preflight. Fresh workspaces now start with `nightly.enabled=true`,
`adaptation.mode=active`, and a matching fresh-init rollout projection. The
single fleet registry and scheduler remain deployment-owned; init does not
create a competing scheduler.

QMD coordinator bootstrap is explicit: `init.js --qmd-manifest /private/migration.json`
uses the canonical deterministic `script -> managed Gateway exec` installer,
creates a fresh job disabled, and records its read-back declaration. No model,
command-runner fallback, secret copying, backfill or auto-activation. Additional
workspaces enroll in the existing coordinator; `--workspace-only` forbids shared
scheduler provisioning. [Setup](references/setup.md) · [Scheduler contract](references/qmd-global-maintenance.md).
Watchdog can audit a shared declaration with `--qmd-scheduler <path>` and reports
Workshop containment errors without trying to repair host-owned jobs.

## Engram QMD CLI

CLI запускается на Bun прямо из TypeScript-исходников и использует тот же QMD core, что и будущие внутренние интеграции. Runtime dependencies и build step не нужны.

```bash
bun bin/engram --help
bun bin/engram --workspace /path/to/workspace qmd resolve
bun bin/engram --workspace /path/to/workspace qmd doctor --strict
bun bin/engram --workspace /path/to/workspace \
  qmd search "query" -c workspace-memory
```

When QMD uses a cloud provider whose credential is kept in the OpenClaw
protected secret store, run `query`, `vsearch`, and cloud-backed maintenance
through OpenClaw managed Gateway exec. Native shell/terminal execution does not
receive protected secret injection by design. Do not copy the credential into
`.env`, command arguments, or an explicit command environment. Plain BM25
`search` and credential-free diagnostics may run locally.

Правила первой версии:

- `resolve`, `capabilities`, `status` и `doctor` ничего не изменяют;
- `search`, `query` и `vsearch` требуют хотя бы одну явную `-c` и проверяют коллекции против workspace allowlist;
- `--json` пишет в stdout ровно один envelope; verbose details появляются только с `--verbose`;
- CLI не публикует generic passthrough, `update` или `embed`;
- operator CLI не считается OS security boundary и не принимает пользовательский `--scope`;
- agent-facing режим не включён до появления trusted caller context.

Внутренний maintenance coordinator доступен как core API и через закрытый
operator entrypoint `scripts/qmd-maintenance-coordinator.ts`: он хранит
dirty generations вне индексируемого workspace, сериализует один physical
index lease и запускает index-wide `update` перед scoped incremental `embed`.
Обычный цикл никогда не использует `-f`. Hooks, cron и production topology
переключаются отдельным rollout после canary. Workspace heartbeat в
`coordinated` mode не обслуживает QMD и делегирует единому scheduler; см.
[`references/qmd-global-maintenance.md`](references/qmd-global-maintenance.md).

Если workspace охватывает `$OPENCLAW_STATE_DIR/engram/qmd-maintenance`
(по умолчанию `~/.openclaw/engram/qmd-maintenance`), приостанови подключение новых источников.
Проверь физический индекс, все workspace реестра и существующую очередь. Для переноса
используй [план и откат](references/qmd-global-maintenance.md#optional-external-maintenance-root)
через `scripts/qmd-maintenance-root.ts` с явным внешним каталогом, например
`--state-root /var/lib/engram/qmd-state`. Применяй только по согласованию при остановленных
писателях и свободном lease. Не меняй OpenClaw, не добавляй второй cron и не переноси
очередь вручную. Сверь поколения, квитанции, поиск по обеим модальностям и отчёт штатного задания.

Безопасная установка launcher:

```bash
bun scripts/install-cli.js --dry-run
bun scripts/install-cli.js
engram --version
```

По умолчанию installer использует `$BUN_INSTALL/bin` или `~/.bun/bin`. Он идемпотентен и удаляет только launcher с точным managed body, созданным из этого checkout.

Полный контракт: [references/qmd-cli.md](references/qmd-cli.md). Rollout и rollback: [references/qmd-cli-rollout.md](references/qmd-cli-rollout.md).

## Architecture Overview

Batch Memory Worker model changes use the canonical
[`memory-observation-model.ts`](scripts/memory-observation-model.ts) operator:
explicit thinking, immutable job-level execution profiles, one-command
qualification/plan/apply/read-back, and per-revision lifecycle. A profile default
does not rewrite source projection/plugin/QMD or migrate old jobs. See
[`references/memory-execution-profiles.md`](references/memory-execution-profiles.md).

```
workspace/
├── MEMORY.md                     # Frozen routing pointer, never a fact store
├── AGENTS.md                     # Local instructions + managed memory rules
├── life/
│   ├── v3/                       # Typed KG after separate authorized rollout
│   └── people/, projects/, …      # Immutable historical v2 archive
├── memory/
│   ├── agent-{id}/{session}/YYYY-MM-DD.md
│   ├── domains/registry.json
│   └── domains/{slug}/
│       ├── agents.md             # Concise role/workflow/boundaries
│       ├── decisions.md          # Accepted decisions, ownership-aware
│       ├── status.md             # Current projection, ownership-aware
│       ├── changelog.md          # History, not a mandatory instruction source
│       └── archives/
├── memory-state/                 # Runtime ownership, OLL and rollout state
├── ops/                          # Operational reports and selective observations
└── engram.json                   # Workspace identity, models and QMD policy
```

Storage has separate owners: operational daily/domain notes and typed KG assertions.
QMD indexes permitted projections; it does not authorize promotion between stores.
Fresh init provisions the foundation, not Worker/KG activation or fleet enrollment.
See [the fresh-install structure contract](references/setup.md#fresh-install-and-new-project-structure).

For full architecture: [references/architecture.md](references/architecture.md)

## Memory Rules

### Session Isolation

Keep transcripts and Worker receipts scoped to the exact session. Sessions explicitly bound to the same domain share its daily notes and one QMD collection.

| Session Type | Memory Scope | KG Access | Daily Notes |
|---|---|---|---|
| Enrolled Telegram peer on main | Exact peer domain and approved collections | No owner grant | Separate daily notes and receipts |
| Authorized direct chat | Own KG + explicitly readable collections | Typed ingress only | Ownership-aware |
| [Project sessions (manual or routed)](references/domain-sessions.md) | One shared domain collection | ❌ | Shared domain daily notes, exact session receipts |
| Group (topic) | Domain context only | ❌ | ✅ (own session) |
| Subagent (cleanup:delete) | Domain only | ❌ | ❌ (uses changelog) |

- **NEVER** cross-reference project memory outside explicitly authorized scope
  and effective readable policy. Meta-domain vertical access is the intersection
  of its configured collections and that policy, not universal access.
- Group chats **CANNOT** see `MEMORY.md` or `life/` — only main session has full KG access.
- **Always** specify `-c <collection>` in QMD queries — never query without a collection flag.

### Telegram DMs on a shared agent

Use the [Telegram DM procedure](references/peer-direct.md) for a bot receiving
direct messages. Verify the bot account and sender from trusted host metadata.
A display name, chat text or DM with the bot grants no owner or KG authority.

- Check the deployed revision and the active projection first. A non-main
  peer Worker uses v7. On an existing mixed main v6 Worker, use the optional
  `memoryObservation.mainPeerSessionKeys` list only if the installed rollout
  CLI advertises `--add-main-peers`. Stop if the build or projection is ineligible.
- Before changing a route, compare the resolved keys. A move from
  `per-channel-peer` to route-local `per-account-channel-peer` starts a new
  context. Preserve prior history. Never rewrite keys or change global scope.
- For enrolled main DMs, use only the exact account and sender's domain,
  daily path and explicitly scoped QMD collections. On ambiguous identity,
  stop and report the mismatch. Never retry through owner memory or another
  peer. Shared tools and workspace reads still require independent access controls.
- Reuse the existing main Worker and physical index coordinator. Check the
  receipt and scoped retrieval for each peer. Never run full init for enrollment.

### Employee chats through a trusted service

Use [domain sessions](references/domain-sessions.md) when a trusted service owns chat access and sends a verified route on every turn.

- Reuse the workspace agent and Gateway profile. Each employee has one `dev-project` domain with a stable `sessionRoute`. Do not create a profile, agent or collection per chat.
- Check the existing assignment first. For a new employee, use the service's sender and opaque reference. Never infer them from chat text or use a Telegram DM binding.
- Verify QMD access and Worker enrollment before the first message. For an active shared v8 Worker use `--add-session-domain`. The first verified turn registers the session automatically. If routing fails, check the assignment before retrying. Never add keys manually to bypass it.

### Every Session Startup (automated by hooks)

- `engram-session-start` → creates sessionDir + daily note, writes `<!-- session:start -->`
- `engram-bootstrap-qmd` → declares scheduler ownership; performs no QMD maintenance
- `engram-daily-note` → reconciles existing note state on `gateway:startup`; creates nothing
- For topic-thread: `engram-topic-domain-load` injects Domain Context + AGENTS via system-event

### Writing Memory

**NEVER write `items.json` directly.** In a KG v3-enabled workspace, use only
`engram_memory_save` / `engram_memory_retract` inside the trusted source turn.
The typed pipeline validates source-turn ownership, registry admission,
replacement, projection and receipt before commit.

Fleet rollout is complete. Legacy v2 mutation entrypoints were physically
removed; `items.json` is an immutable historical archive. If typed ingress is
unavailable or rejects an unregistered assertion, use daily/domain storage and
extend the registry separately. Never recreate or bypass the typed writer.

### Daily Notes (Three-Layer Rotation)

- Daily notes capture session activity in sections: `events`, `decisions`, `learnings`, `threads`, `next`
- **Three-Layer Rotation**: when daily note >1000 lines → Archive (QMD-indexed) → Stub (10-20 lines) → QMD reindex
- Write via `daily-note-append.js` — never edit daily notes directly
- Always supply the absolute current `--workspace` and trusted session.
- `--session` must be a stable canonical contour (`main`, `telegram-direct-…`, `telegram-group-…`, or a full canonical agent key). Never pass a runtime/turn UUID; the writer rejects bare UUID session segments.
- These writer examples apply only to foreground-owned sections. With active
  observer ownership, do not duplicate Worker Events/Decisions or wait for Worker.
- Record high-signal foreground-owned results as needed, not after every reply.
- **Coordinated only:** allocate and retain a workspace-unique `OP_ID` before
  each logical write (e.g. UUID, not a text hash). Reuse it and the same
  arguments on retry. For legacy/shadow omit `--operation-id` entirely.
- `pending`/2 means saved: never append again as new. On exit 1 or uncertain
  completion reconcile note, intent and receipt before retrying. Unknown
  mode or scope: stop. See [operations](references/scripts.md#coordinated-foreground-handoff).

```bash
bun skills/engram/scripts/daily-note-append.js \
  --workspace /absolute/workspace --session main --operation-id "$OP_ID" --section events --text "Fixed 44 semantic duplicates in KG"
```

For an explicitly high-signal event (a decision, material fix, or delivered
artifact), optionally add a concise retrieval card alongside the canonical
daily-note entry:

```bash
bun skills/engram/scripts/daily-note-append.js \
  --workspace /absolute/workspace --session main --operation-id "$OP_ID" --section events --text "Fixed stale heartbeat lock" \
  --retrieval-id heartbeat-lock-repair \
  --retrieval-title "Heartbeat lock repair"
```

The card is an opt-in QMD retrieval aid, not a second source of truth: it
links to the daily note and is indexed by the same memory collection. Do not
generate cards automatically, backfill ordinary notes, or add a cron for them.

### Knowledge Graph

- Current durable assertions live in `life/v3/` after a separate typed rollout.
  Read the generated current projection within the authorized direct scope.
- Canonical assertions, historical v2 `items.json` and v2 summaries are immutable;
  never hand-create entities/facts or edit counters/summaries to bypass admission.
- Corrections and supersession use `engram_memory_save` / `engram_memory_retract`.
  Unregistered intent stays in daily/domain storage according to ownership.
- Topic/project sessions remain domain-only. Automatic heartbeat/session/domain
  promotion to `life/` is retired and cannot be restored with configuration.
- Historical schema reference (not a current write recipe):
  [references/fact-schema.md](references/fact-schema.md).

### Memory Decay

| Tier | Recency | In summary? |
|------|---------|-------------|
| Hot | ≤7 days | ✅ Prominent |
| Warm | 8-30 days | ✅ Lower priority |
| Cold | 30+ days | ❌ (searchable via QMD) |

Full decay rules: [references/decay-rules.md](references/decay-rules.md)

KG v3 records actual use through `engram_memory_access` once per source turn,
with exact assertion UUIDs that materially influenced the answer. The tool
writes append-only events; the daily coordinator applies them idempotently to a
separate access-state overlay and rebuilds `life/v3/current-summary.md`.
Canonical assertion bodies and the historical v2 archive remain immutable.

### QMD Search

QMD = hybrid search engine (BM25 + embeddings + rerank). Two providers: local (Vulkan), jina (cloud).

**Query triggers:**

🔴 **Always search QMD when:**
- User asks "what do you know about…" / "найди…" / "remember when…"
- User references a person/project/entity by name
- User asks to recall, find, or check memory

🟡 **Consider searching QMD when:**
- User mentions a topic that might have related facts
- You need context for a decision
- Current conversation might benefit from historical context

**Commands:**
```bash
bun /absolute/workspace/skills/engram/bin/engram --workspace /absolute/workspace qmd search "query" -c <allowed-collection>
bun /absolute/workspace/skills/engram/bin/engram --workspace /absolute/workspace qmd query "query" -c <allowed-collection>
bun /absolute/workspace/skills/engram/bin/engram --workspace /absolute/workspace qmd query "query" -c <coll1> -c <coll2>
```

Do not run raw QMD or bypass the configured adapter/index. Cloud-backed calls
with protected credentials use managed Gateway exec as described above.

Use full query with explicit authorized collections. Semantic search covers the entire requested scope.

For QMD installation: [references/qmd-setup.md](references/qmd-setup.md)

## Real-Time Extraction

> **KG v3 cutover note:** when the runtime exposes `engram_memory_save` and
> the workspace has an enabled `memory-state/kg-v3/live-ingress.json`, that
> typed tool is the sole inline KG writer. Use it at most once for an explicit
> durable user assertion. Do not run `memory-signal.js` or mechanical extraction
> for the same KG intent. The legacy writer is physically absent and must not be
> recreated. Operational/progress/test/status
> material still goes to daily/domain stores. If the tool is absent or rejects
> an unregistered entity/predicate, route the intent to daily/domain memory.

Automatic session/daily/domain/OLL → KG promotion is retired. High-signal
facts enter canonical memory only through the typed tool inside the source turn.

```
Message → explicit durable intent?
  ├── YES + registered typed assertion → engram_memory_save/retract → KG v3
  ├── YES but unregistered → daily/domain store; extend registry separately
  └── operational/progress/test/status/casual → daily/domain store or skip
```

### Signal Detection (diagnostic only)

```bash
bun skills/engram/scripts/memory-signal.js --text "Я предпочитаю TypeScript"
# → { "signal": "high", "categories": ["preference"], "confidence": 0.88 }
```

Supports **Russian and English**. Six categories: `correction`, `preference`,
`decision`, `identity`, `instruction`, `milestone`. This classifier does not
authorize or perform a KG write.

### Contradiction Detection

```bash
# Intra-entity (fast, no QMD)
bun skills/engram/scripts/memory-contradict.js --fact "Uses Node.js" --entity "people/alice"

# Cross-entity (via QMD BM25)
bun skills/engram/scripts/memory-contradict.js --fact "Uses Node.js" --entity "people/alice" \
  --cross-entity --collections "life,openclaw-memory-agent-main-main"
```

### Rules for Inline Extraction

- Only an authorized primary/meta session receives the typed KG capability.
- One source turn may perform at most one typed KG mutation.
- Missing entity/predicate admission is not a reason to use a legacy writer.
- Mechanical extraction only advances watermarks and reports suppressed counts.
- Duplicate/replacement behavior belongs to the v3 writer and operation journal.

## Workspace resolution for Memory Observation

Use the target OpenClaw instance's workspace resolver. For plugin rebind,
prefer `--from-openclaw` on both plan and apply. Never infer paths from cwd.
Review [v1/v2 rollback and maintenance requirements](references/memory-recovery-operators.md#workspace-paths-and-downgrade-safety)
before switching a shared checkout.

## Session Recording

Memory Observation skips the entire inbound message when its first non-whitespace character is `/`, including command arguments and leading absolute paths. Mentioning `/new` inside a sentence is ordinary input. Do not backfill commands as Events or Decisions. Session reset and handover hooks still run independently.

Workspace AGENTS.md owns operational capture policy. For an active observer-owned binding, Memory Worker saves Events/Decisions: do not duplicate those sections, wait for the worker, or read this skill merely to finish a reply. This also applies to compaction and memory-flush. Learnings and handover remain selective foreground operations. For sessions without an active observer binding, use the foreground recording rules below with an explicit absolute workspace and trusted canonical session key.

The following two-level recording fallback applies only to foreground-owned sections:

```
Level 1: Agent inline (primary)     — best quality, during session
         ↓ forgot?
Level 2: Compaction memoryFlush     — safety net before context compression
```

Use the foreground command and retry rules above (also at compaction).
Never replay a pending write as a fresh operation.

### When to record

- **Topic completed** — a task/discussion block finishes (every 5-10 messages)
- **Decision made** — any explicit decision → `--section decisions`
- **Topic shift** — conversation moves to a new subject
- **Significant result** — something was built, fixed, or discovered

### Rules

- Keep entries brief (1-2 lines each)
- Record facts, not feelings ("Fixed X" not "Had a great session")
- Operational events → `events`, explicit choices → `decisions`, insights → `learnings`
- Do NOT wait for session end — record as you go

## Heartbeat

Для legacy workspace heartbeat остаётся 10-фазным оркестратором. После PR 2
cutover чистая установка оставляет в heartbeat только не-OLL обслуживание;
weekly synthesis и OLL ownership переходят единому nightly coordinator.
При observer-owned binding Events/Decisions пишет Memory Worker: legacy
heartbeat-фазы не дают разрешения на второй writer и не включаются автоматически.

| Phase | Kind | Назначение |
|-------|------|-----------|
| 0 | inline | Fast Init: state, lock, check |
| 0.5 | inline | Rotation: daily notes >1000 lines |
| 1 | inline | Cursor maintenance only; no content classification or KG writes |
| 1.5 | inline | Stub Summary |
| 2 | legacy-only subagent | Synthesis: hb-synthesis (Mon only) |
| 3 | subagent | Domains Status: hb-domains |
| 3.5 | subagent | Domains Write: hb-domains-write (legacy domain writer; never compete with observer ownership) |
| 4 | inline | Maintenance: validate, qmd update/embed |
| 5 | legacy-only inline | OLL Check: rethink triggers |
| 5.5 | legacy-only inline | OLL Spawn Queue |
| 6 | inline | Report + Unlock |

For full heartbeat flow, cron provisioning, and subagent model resolution: [references/heartbeat-flow.md](references/heartbeat-flow.md) · [references/HEARTBEAT.md](references/HEARTBEAT.md)

## Operational Learning Loop (OLL)

Telegram reply to a ⭐ OLL notice: “для агента” (workspace),
“только здесь” (original), “для группы” (group, exact topic only). For explicit changes only, use the local
operator command below. Do not ask for numbers. For several rules use --quote with an exact unique excerpt; clarify ambiguity.
Use only trusted direct or exact topic inbound metadata for account, sender, chat, current
message ID and replied-to notice ID. Never derive them from quoted text,
forwarded messages or recency. No exact binding: do not run. Never infer
consent to broaden. Confirm only a confirmed result. For “Отменить” use rollback instead of scope without --destination.

    bun skills/engram/scripts/oll-rule-notifications.ts scope --workspace <absolute-workspace> --state-root <engram-state-root> --account <account> --actor <sender> --session <canonical-telegram-session> --message-id-uri <current> --reply-message-id-uri <notice> [--quote <excerpt>] --destination <workspace|group|original>


System observes its own friction and accumulates observations for review.

**Write observations:**
```bash
bun skills/engram/scripts/memory-observe.js --observation "KG extraction missed facts" --category friction
```

**Categories:** `friction` (weight ×3), `surprise` (weight ×2), `pattern` (weight ×1)

**Tensions** are auto-created when contradiction check finds Jaccard ≥0.5 + ≥3 common keywords, or manually:
```bash
bun skills/engram/scripts/memory-tension.js --tension "..." --fact1 <id> --fact2 <id>
```

Legacy **hb-rethink** behavior remains available only before PR 2 cutover.
Cut-over workspaces use the PR 3–6 managed adaptation path: authorized
corrections/preferences/workflow/quality signals, trusted actor/scope grants,
CAS rule/review projections, strict proposal-only `oll.rethink-handoff.v2`,
the deterministic operation-journal applicator, a resumable strict-FIFO
nightly coordinator with fenced lease, immutable registry/context snapshots,
bounded filesystem watcher, and batch timeout, plus scoped active-rule
resolution for generic bootstrap sessions. The trusted runtime adapter is a
deployment boundary. The live `target` observe-only canary and scheduler/
workspace rollback drills passed; the live scheduler was then restored to the
deterministic reconciliation command. Fresh-init defaults now match the active
runtime contract: nightly is enabled and authorized matching rules can be
injected immediately; rollback tooling remains available for suspension.

For current OLL runtime details (legacy compatibility plus PR 2–7 managed path/tooling): [references/oll.md](references/oll.md). PR 2 disables heartbeat-owned rethink admission/application and moves scheduling state into `oll-nightly-state.v1`; PR 3 adds trusted capture/authorization/review; PR 4 validates and applies typed handoffs idempotently; PR 5 provides durable discovery, orchestration, recovery, and strict FIFO; PR 6 resolves scoped active rules and injects them only at matching bootstrap when adaptation is explicitly active; PR 7 provides guarded rollout/rollback tooling plus synthetic and live evidence. Fresh init now selects active mode by default: [references/oll-nightly-adaptation.md](references/oll-nightly-adaptation.md).

Memory-derived rethink evidence is a separate, default-disabled compiler and
rollout surface. Phase 5 plan/apply/read-back/rollback tooling and the synthetic
per-phase rollback barrier are implemented, but no real workspace canary is
implied by that status. Use [references/oll-memory-candidates.md](references/oll-memory-candidates.md)
for its positive source registry, scope ceiling, handoff v3, report-only audit,
and canary gates. Never reinterpret memory candidates as authorized adaptation
signals or enable materialization merely because the base OLL starts active.

## Subagent Memory

Pattern for subagents with `cleanup: "delete"` and long-term memory via domains.

### Domain Types

| Type | Binding | Use case |
|------|---------|----------|
| `dev-project` | `kgEntity` for KG projects, `sessionKeys` or `sessionRoute` for session domains | Project work or shared notes across assigned chats |
| `cron-task` | — | Periodic tasks, subagent on schedule |
| `topic-thread` | `topic: {chatId, topicId}` | Telegram topic as memory contour |
| `peer-direct` | `peer.chatId` and `peer.accountId` (defaults to `default`) | [Telegram DMs in a shared workspace](references/peer-direct.md) |
| `group-direct` | `group: {chatId}` | Telegram group without topics |
| `meta-domain` | `topic` / `peer` / `group` | Vertical QMD access across lower-level workspaces. Uses `qmdCollections` array. Auto-propagates new domain collections. |

### Key Rules

1. Run at most one writing subagent per domain at a time. This does not limit the number of chats bound to that domain.
2. `decisions.md` — read-only for subagents; changes via PROPOSAL in changelog
3. Subagent does NOT write to daily notes or `life/`
4. QMD: only permitted domain/exact-session collections through the workspace-aware CLI
5. **Always use a spawn template** — don't write prompts manually

### Domain Structure

```
memory/domains/{domain}/
├── agents.md       # Concise mandatory role/workflow/boundaries
├── decisions.md    # Rules (read-only for subagent)
├── workflow.md     # HOW the domain works (optional)
├── status.md       # Current state (written by subagent)
├── changelog.md    # Append-only log
└── archives/       # Changelog rotation
```

For full subagent memory, spawn workflow, templates: [references/subagent-memory.md](references/subagent-memory.md) · [references/topic-thread.md](references/topic-thread.md) · [references/meta-domain.md](references/meta-domain.md)

## OpenClaw Hooks

Engram ships 11 hooks that automate session tasks. **Agents do NOT need to repeat these manually.**

| Hook | Event | What it does |
|------|-------|--------------|
| `engram-daily-note` | `gateway:startup` | Reconciles state for today's existing notes; creates nothing |
| `engram-session-start` | `agent:bootstrap` | Lazily creates this session's note + session start marker |
| `engram-session-end` | `command:new/reset` | Session end marker |
| `engram-session-memory` | `command:new/reset` | Archive session transcript |
| `engram-bootstrap-qmd` | `agent:bootstrap` | Declares scheduler ownership; performs no QMD maintenance |
| `engram-message-log` | `message:received` | Log messages (opt-in) |
| `engram-topic-domain-load` | `agent:bootstrap` | Inject topic domain context |
| `engram-peer-domain-load` | `agent:bootstrap` | Inject bound DM/group domain context |
| `engram-rule-context-load` | `agent:bootstrap` | Inject matching active OLL rules when rollout mode is active |
| `engram-rule-rollback` | `message:received` | Suspend selected optimistic OLL rules from an exact numbered reply |
| `engram-kg-context-load` | `agent:bootstrap` | Inject only the guarded KG v3 current projection during an authorized canary |

For hook installation, race-condition guard, side-effect-delivered pattern: [references/hooks.md](references/hooks.md)

## Scripts

~55 scripts in `skills/engram/scripts/`. Run via `bun skills/engram/scripts/<name>.js [args]`.

**Most-used by agent:**
- `engram_memory_save` / `engram_memory_retract` — canonical KG v3 write tools
- `daily-note-append.js` — record session activity
- `memory-signal.js` — classify text signal (high/low/none)
- `memory-observe.js` — capture OLL observation
- `memory-contradict.js` — contradiction detection

**Infrastructure (run by hooks/cron, not agent):**
- `heartbeat-runner.js` — heartbeat entrypoint
- `init.js`, `install-hooks.js`, `install-deterministic-heartbeat-cron.js`, `install-qmd.js` — clean-install setup
- `install-cron.js` — pre-cutover compatibility only
- `add-domain.js`, `add-session.js` — provisioning
- `validate.js` — read-only historical/archive validation after fleet cutover
- `kg-v3-zero-legacy-watchdog.ts` — static watchdog for removed v2 mutation paths

Full script reference: [references/scripts.md](references/scripts.md)
