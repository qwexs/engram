# Knowledge Graph

## Current structure

`life/v3/` contains canonical typed assertions and generated current projections
only after the deployment's separate KG v3 rollout. Workspace init creates the
foundation, not registry admission, trusted actors, live ingress or synthetic
assertions. Do not create those by hand to make a fresh workspace look active.

- Write/retract only through `engram_memory_save` / `engram_memory_retract` in an
  authorized trusted direct source turn, at most one mutation per turn.
- Save explicit durable user assertions, not operational updates, proposals,
  tests, session logs or automatic daily/domain/heartbeat promotions.
- If ingress or registry admission is unavailable, use daily/domain storage
  according to workspace ownership; no legacy writer or direct-file fallback.
- Groups/topics cannot read or write this directory. Collection visibility does
  not expand session authorization.
- Current summaries are generated projections, not agent-editable notes. Actual
  v3 assertion use is recorded through `engram_memory_access` when available;
  canonical assertion bodies stay immutable.

## Historical archive

Existing `people/`, `projects/`, `areas/`, `archives/`, `items.json` and v2
`summary.md` files are immutable historical material. Do not create new v2
facts, edit counters, rebuild summaries or run old extraction/decay writers.
Typed corrections preserve history through the canonical supersession pipeline.

## Retrieval

Use `bun {{WORKSPACE_CLI_SHELL}} --workspace {{WORKSPACE_SHELL}}
qmd query "<query>" -c <allowed-collection>` only within the effective readable policy. Cloud-backed
search with a Secret Store credential uses managed Gateway exec. Never run raw
QMD maintenance; freshness belongs to the existing coordinator.

See `skills/engram/SKILL.md` and workspace `AGENTS.md` for current ownership and
access rules. `life/index.md` is a navigation aid, not a second assertion store.
