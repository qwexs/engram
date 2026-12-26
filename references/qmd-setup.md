# QMD SDK for Engram

From the Engram checkout, install the pinned local dependency once, then verify it:

```sh
bun scripts/install-qmd.js
bun scripts/install-qmd.js --check
```

The installer uses qmd-sdk/bun.lock, never a global CLI. It accepts no credentials
or provider options. Check mode only validates the local package and loads the
adapter. Keep the whole qmd-sdk directory. Supply cloud credentials through the
managed Gateway environment, never command arguments or .env files.

## Existing shared index

Installation does not create, migrate or activate a database. On an existing
SDK deployment use the validated named index, localIndex=false, coordinated
maintenance and the approved collection allowlist. On Linux this deployment
sets qmd.command=/usr/bin/false and commandArgs=[] to disable CLI fallback.
Do not use this profile to bootstrap an unmarked database. Read back the named
physical index and validate the marker with the workspace-aware commands:

```sh
bun bin/engram --workspace /absolute/workspace qmd resolve --json
bun bin/engram --workspace /absolute/workspace qmd doctor --strict --json
```

Use [registry provisioning](qmd-global-registry.md) for new collections. The
coordinator, provisioning and rollback must resolve the same physical key and
maintenance state root. Do not override --state-root in shared operations.
A busy lease means defer, not remove the lock. Keep readers and other writers
away during snapshot restoration. Verify routes, registry and worker bindings
after changes. Never enable a duplicate scheduler or re-embed by default.

The SDK installer does not install a standalone command for legacy CLI indexes.
