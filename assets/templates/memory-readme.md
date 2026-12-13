# Operational memory

## Structure

```text
memory/
  agent-{{AGENT_ID}}/{canonical-session}/YYYY-MM-DD.md
  domains/registry.json
  domains/{domain}/
    agents.md
    decisions.md
    status.md
    changelog.md
    archives/
memory-state/                  # Runtime ownership, OLL and rollout state
ops/                           # Operational reports and selective observations
```

Session paths come from trusted runtime bindings. Do not guess chat IDs or use
runtime/turn UUIDs as session names. Read only the current domain/session and
explicitly authorized collections; physical index visibility is not permission.

## Capture ownership

An enabled/effective observer-owned binding assigns Events/Decisions to Memory
Worker. Do not duplicate its notes, rewrite its domain projections or wait for
it before answering. Without a valid binding, foreground capture uses
`daily-note-append.js` with absolute `--workspace` and trusted `--session`.
Learnings and threads/next are selective foreground-owned sections.
Coordinated only: allocate and retain one unique `--operation-id` per logical
record before writing (not a text hash); reuse it on retry. Never resubmit
`pending`/2 as new; reconcile exit 1 or unknown results against the note and
receipts first. Omit the flag for legacy/shadow.

Hooks create notes and session markers automatically. Daily notes are curated
operational memory, not a promise of verbatim capture of every chat message.
Pending domains and fresh init do not imply an active Worker.

## Retrieval and maintenance

Use `bun {{WORKSPACE_CLI_SHELL}} --workspace {{WORKSPACE_SHELL}}
qmd query "<query>" -c <allowed-collection>`. Exact-session collections must exist and be readable;
never infer their names or substitute another session's aggregate collection.
Cloud-backed search with protected credentials runs via managed Gateway exec.
Do not run raw QMD update/embed or start a second coordinator.

Rotation and indexing belong to the deployment's existing maintenance owners.
Never promote stored notes/domain history to KG automatically. Current durable
assertions use typed KG v3 ingress only in an authorized direct source turn.

See workspace `AGENTS.md` and `skills/engram/SKILL.md` for the full contract.
