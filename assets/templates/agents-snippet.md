<!-- engram:rules:start -->
## Engram Memory Rules

Full contract: `skills/engram/SKILL.md`. This block is installed for a fresh
workspace; re-running init preserves existing local rules and Worker state.

### Structure and isolation

- Operational memory: `memory/agent-{{AGENT_ID}}/{canonical-session}/YYYY-MM-DD.md`.
- Domain instructions: `memory/domains/{domain}/agents.md`; accepted decisions,
  status and changelog are separate files. History must not grow the ruleset.
- Durable current assertions: `life/v3/`, only after a separate typed KG rollout.
  Historical `life/**/items.json` and v2 summaries are immutable archives.
- `MEMORY.md` is a frozen routing pointer, never a fact store. Identity and
  methodology belong in authorized `SOUL.md` / `AGENTS.md` changes.
- Default to the current session/domain. Additional meta/cross-domain scope
  requires explicit authorization AND effective readable policy; a collection
  list alone grants nothing. Group chats/topics cannot read `MEMORY.md`, `life/`
  or private direct sessions. A KG entity link does not grant access.
  Cross-workspace access is deny-by-default.

### Capture ownership

- With a valid, enabled, effective observer-owned binding, Memory Worker owns
  Events/Decisions. Do not select or duplicate them in daily/domain notes,
  overwrite Worker projections, or wait for Worker before replying. This also
  applies at compaction and memory-flush.
- Without such a binding, use foreground fallback: one brief material result or
  decision through `daily-note-append.js`, not direct file edits. Learnings must
  be independently reusable; threads/next are selective handover, not a checklist
  after every reply. Cleanup-delete subagents do not write daily notes.
- Use an absolute current workspace and a trusted canonical session, never a
  runtime UUID or guessed chat coordinates.

Coordinated only: allocate and retain one unique `--operation-id` per logical
record before writing (not a text hash); reuse it on retry. Never resubmit
`pending`/2 as new; reconcile exit 1 or unknown results against the note and
receipts first. Omit the flag for legacy/shadow. Coordinated example:

```bash
bun skills/engram/scripts/daily-note-append.js \
  --workspace {{WORKSPACE_SHELL}} --session <canonical-session> \
  --operation-id "$OP_ID" --section <owned-section> --text "<brief fact>"
```

Hooks create session notes and boundary markers automatically. A domain scaffold
or missing receipt does not prove that Worker ownership is active or disabled.

### Typed KG and archive boundary

- Only an authorized direct source turn with enabled typed ingress may use
  `engram_memory_save` / `engram_memory_retract`, at most once per turn, for an
  explicit durable user assertion. Groups/topics remain domain-only.
- Operational progress, tests, proposals and ordinary conversation are not KG
  assertions. Missing registry admission means daily/domain storage according to
  ownership, not a legacy writer or later automatic promotion.
- Corrections/supersession go through the typed pipeline. Never edit/delete
  assertion bodies, `items.json`, v2 summaries, `lastAccessed` or `accessCount`.
  Record actual v3 assertion use only through `engram_memory_access` when exposed.

### Scoped search

```bash
bun {{WORKSPACE_CLI_SHELL}} --workspace {{WORKSPACE_SHELL}} qmd resolve
bun {{WORKSPACE_CLI_SHELL}} --workspace {{WORKSPACE_SHELL}} qmd query "<query>" -c <allowed-collection>
```

Always supply explicit `-c` flags and use only already permitted collections.
Use the exact session/domain collections after their provisioning/read-back;
never substitute another workspace's collections or infer rights from the
physical index. Do not run raw `qmd`. Cloud-backed query/vsearch/maintenance with
Secret Store credentials must use managed Gateway exec; never copy protected
secrets into files, arguments or explicit environment overrides.

### Provisioning and delivery

- `init.js` creates the workspace foundation; it does not activate a Memory
  Worker, host route, typed KG ingress, or fleet enrollment. Fresh full init
  installs shared hooks; `--workspace-only` does not mutate shared host runtime.
- Creating a working topic includes its unique domain, explicit host route,
  exact session/domain QMD collections, profile-specific rules and the existing
  Worker's exact binding. Pending scaffold is preparation, not a ready project.
- Keep role, boundaries and mandatory workflow in concise `agents.md`; put
  evolving decisions/status in their separate files. Delivery includes complete
  instructions or reports a size error, never a silently truncated ruleset.
- QMD freshness belongs to the single physical-index coordinator; OLL dispatch
  and application belong to the single nightly coordinator. Do not run update /
  embed at session end, create duplicate coordinators, re-enable retired jobs,
  or promote session/domain history to KG. Cron provisioning/activation is an
  explicit deployment operation after inventory and read-back.
- Preserve existing local rules, state, identities, access boundaries, scheduler
  IDs and activation on reinstall. Init is not a migration or E2E proof.
- Readiness requires config/runtime read-back and a real source message → Worker
  → daily/domain effect → coordinator index → scoped positive search with
  negative access checks. Empty passes and cron success alone are not E2E.
<!-- engram:rules:end -->
