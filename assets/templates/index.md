# Knowledge Graph Index

Created: {{DATE}}. Navigation only; not a fact store.

- Current typed KG: `v3/`, only after separately verified KG v3 rollout.
- Current projections are generated, not manually edited.
- Historical `people/`, `projects/`, `areas/`, `archives/` and v2 facts/summaries
  are immutable archives. No access-counter or summary rewrites.
- Writes/corrections use typed source-turn ingress, never daily/heartbeat replay.
- Groups/topics have no KG access. Retrieval requires explicit allowed `-c`
  flags through the workspace-aware Engram CLI.

See [README.md](README.md) for admission, ownership and retrieval boundaries.
