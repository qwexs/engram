# Telegram personal chats in a shared workspace

Use `peer-direct` when several teammates use one OpenClaw agent and share its
workspace and library, but each Telegram DM needs its own domain instructions
and daily notes. One batch Memory Worker serves the workspace. This is
operational separation, not a read-access boundary between teammates in the
same workspace: the QMD allowlist is workspace-wide. In each chat search its
explicit collection first. Use separate workspaces when peer-level access
control is required.

Before activating peers, check that dirty marks can be written outside the workspace.
If the workspace covers the default queue, follow the
[offline QMD maintenance move](qmd-global-maintenance.md#optional-external-maintenance-root)
first. The move does not activate routes, relocate sessions or change the peer policy.

## Choose the Worker

| Current host | Enrollment path |
|---|---|
| Dedicated non-main Telegram agent | Use the v7 cohort procedure below with `--peer-session-keys`. |
| Existing mixed main v6, owner family with topics or exact owner with direct groups | Use only the optional main procedure shipped with builds supporting `--add-main-peers`. Keep the existing Worker. |
| Owner-only main v2/v3, a transition or execution profile, or a quality sidecar | Stop. The additive main procedure does not support this state. Do not create an unrelated group to qualify. |
| Trusted service routes employee chats | Follow [domain sessions](domain-sessions.md) for v8. |

Run these read-only checks from the **installed** Engram directory. Keep
status output private because the projection can include real identifiers.

```bash
bun scripts/memory-observation-rollout.ts --help
bun scripts/memory-observation-rollout.ts status --workspace "$WORKSPACE"
```

Check the active schema, owner and group bindings, loaded plugin digest and
scheduler before making changes. If the flag or matching procedure is absent,
stop. A package version alone cannot establish support.

## Prepare a peer

1. Confirm the authorized Telegram user ID and the bot account ID from trusted
   host routing/session metadata. Add exactly one explicit OpenClaw route for
   that account and peer. Keep the existing owner, group, and other DM routes.
   Set DM scope on this route, not in global session defaults. The placeholders
   below stand for values from the target host:

   ```json
   {
     "type": "route",
     "agentId": "<team-agent>",
     "match": {
       "channel": "telegram",
       "accountId": "<bot-account>",
       "peer": { "kind": "direct", "id": "<telegram-user-id>" }
     },
     "session": { "dmScope": "per-account-channel-peer" }
   }
   ```

   Read back the live route. The runtime key must be
   `agent:<team-agent>:telegram:<bot-account>:direct:<telegram-user-id>`.
   Confirm this key on a real inbound turn when available. Do not rewrite
   stored session keys or move old conversations into the new partition.
2. Verify the unique active domain assignment before provisioning.

   The current `add-domain.js --peer` writes only `peer.chatId` and rejects a
   second entry for the same ID. Missing `peer.accountId` means `default`.
   For a named bot, require an approved registry assignment with the matching
   `peer.accountId` before enrollment. If provisioning cannot express that
   assignment, stop. Never substitute the default account.

   For a new, unassigned peer on the default account only, run the following.

   ```bash
   bun "$ENGRAM_DIR/scripts/add-domain.js" --workspace "$TEAM_WORKSPACE" \
     --domain "$DOMAIN" --type peer-direct --peer "$TELEGRAM_USER_ID"
   ```

   Set up the domain's `agents.md` and domain files under
   `memory/domains/<domain>/`. Name the exact DM collection in its search
   instructions, keep common documents shared, and do not manually duplicate
   Events/Decisions after the Worker owns capture. Verify
   `openclaw hooks info engram-peer-domain-load --json` and the installed
   bootstrap hook's domain selection. Domain creation alone does not activate
   the Worker.
3. Create the canonical daily-note directory
   `memory/agent-<team-agent>/telegram-<bot-account>-direct-<telegram-user-id>/`
   in the workspace. Register exactly one QMD collection for this directory in
   the existing named index, with mask `*.md`. Add it to the workspace's owned
   and readable policy and keep the domain-document collection separate.
   Verify the name, root, mask and ownership in both the registry and actual
   index. Give the rollout an immutable, regular-file snapshot of the
   applicable QMD registry **inside the target workspace**, not a symlink.
   Do not grant the owner workspace read access just to make preflight pass.

## Activate the first cohort

This section and the cohort expansion below apply only to non-main v7.

On a host update, first deploy matching Engram source, plugin and hooks without
changing existing Worker authority. For an eligible plugin-only upgrade, use
the [release rebind procedure](memory-recovery-operators.md); a workspace with
no active projection must be activated separately.

Use a single OpenClaw command job for the peer workspace, initially disabled.
Its argv is `bun <canonical-engram>/scripts/memory-observation-batch-worker.ts
--workspace <absolute-peer-workspace>`. Set its cwd to the peer workspace,
disable delivery, choose free cron minutes against the live inventory, and
record its actual scheduler ID. Do not create a job for each person or modify
the existing owner job.

From the canonical Engram installation, run the preflight with the complete
comma-separated list of exact peer keys. Use the approved model, real job ID,
and an operator-approved timestamp:

```bash
rollout="$ENGRAM_DIR/scripts/memory-observation-rollout.ts"
peer_args=(
  --workspace "$TEAM_WORKSPACE" --peer-session-keys "$PEER_KEYS"
  --qmd-manifest "$QMD_SNAPSHOT" --scheduler-id "$JOB_ID"
  --inference-model "$APPROVED_MODEL" --max-inference-calls 1
  --approved-by "$OPERATOR_SOURCE" --approved-at "$APPROVED_AT"
)
bun "$rollout" plan-batch-canary "${peer_args[@]}"
```

Check every binding, QMD root and the active model boundary. When ready, apply
the same plan inputs using the canonical activation command:

```bash
bun "$rollout" enable-batch-canary "${peer_args[@]}" \
  --ack-loaded-plugin-readback --ack-canary --ack-foreground-offload \
  --ack-decision-sidecars --ack-batch-cron --ack-immediate-evaluator-off \
  --ack-kill-switch
bun "$rollout" status --workspace "$TEAM_WORKSPACE"
```

Enable the staged job only after read-back confirms the v7 projection is active,
all exact keys are present, and the observer owns Events/Decisions. Keep
original owners and unrelated schedulers unchanged.

## Add a user to an already active cohort

Prepare the new route, domain and collection as above. Plan using **all**
currently authorized peers plus the new peer, a new pinned registry snapshot,
and the **existing** team scheduler ID. The peer list replaces the whole
projection's authority set; it is not an additive flag. The current CLI rejects
a different binding set on an active projection. A successful plan alone does
not authorize replacement.

Before replacement, arrange an operator-approved quiet window. Drain and
verify the existing source, evaluator and daily-note/QMD work under the old
projection; preserve the projection, rollout lineage and scheduler preimages.
Changing the activation boundary can strand or supersede old pending work.
Pause only the team job and verify no invocation is in flight. Use
`bun "$rollout" disable --workspace "$TEAM_WORKSPACE" --approved-by "$OPERATOR_SOURCE" --ack-rollback`
before applying the reviewed full cohort. If the drain or a lineage check
fails, stop and resolve it using [supported recovery operators](memory-recovery-operators.md);
do not edit the live projection, history or queue by hand. Recheck all old
peers as well as the new one before resuming the same job. If the rollout
cannot be completed, restore the verified preimages through the deployment's
rollback procedure before resuming. No second Worker is needed.

## Accept the change

For the optional main mode, the workspace list affects DM hook selection
before Worker activation. Stage it during the same approved quiet window as
the routes and projection. Check both bootstrap and message resolution for
each exact key. Confirm the returned session segment matches the daily root.
A missing key or conflicting identity must never select another peer or the
owner. If the hook works but no receipt appears, check the loaded plugin,
projection, capture boundary and queue before touching the index. If the
receipt exists, check the QMD handoff, coordinator generation and exact
collection. Check vector freshness separately from lexical search.


- Confirm the deployed hook selects the correct domain for each exact key and
  does not inject a peer domain for an unknown peer. Check each QMD collection
  with an explicit `-c`. Do not claim neighbor collections are technically
  blocked within the shared workspace.
- Check one terminal scheduler run. An idle run only proves the scheduler
  starts. For each newly enrolled peer, follow a real inbound message with
  an eligible Event or Decision through the exact Worker scope, unique daily
  write and receipt, then index handoff, generation and scoped retrieval.
  Do not send as the user or create fake evidence.
- Verify the existing QMD coordinator separately. If it is disabled,
  acknowledge that fresh search is not verified; collection registration or
  an empty search does not prove indexing. Follow the
  [QMD maintenance contract](qmd-global-maintenance.md) rather than creating
  a coordinator for this workspace.

## Optional exact DMs on an existing main v6 Worker

This mode is off by default. It requires an active mixed main batch projection
with either the owner family and exact topics or the exact owner and direct
groups. It does not convert an owner-only v2/v3 deployment or allow main in
the standalone v7 rollout. Complete any model transition first. A quality
sidecar blocks this addition.

Before staging changes, drain pending work, pause the affected schedule and
preserve verified preimages of the plugin, projection, registry snapshots,
routes, workspace configuration and scheduler. Deploy and verify the matching
plugin through the usual approved release and digest readback procedure. Keep
the existing Worker, epoch, inference policy, scheduler and QMD coordinator.

Prepare each peer as above with `agentId` set to `main`. Each route must be an
unconditional exact account + direct peer match with route-local
`session.dmScope` set to `per-account-channel-peer`. A host using
`per-channel-peer` produces `agent:main:telegram:direct:41`. Adding the account
changes the session key and starts a separate conversation context. Leave
the old history in place. Do not change global defaults or alias old keys.

Merge the following example into the main workspace's `engram.json` only
after verifying both identities and the resolved keys on the host.

```json
{
  "memoryObservation": {
    "mainPeerSessionKeys": [
      "agent:main:telegram:default:direct:41",
      "agent:main:telegram:default:direct:42"
    ]
  }
}
```

Provide distinct active `peer-direct` registry entries. Pin a new in-workspace
QMD snapshot preserving the existing assignments. Each peer needs main-owned
daily notes (`memory/agent-main/telegram-<account>-direct-<id>`, `*.md`) and
domain documents (`memory/domains/<slug>`, `**/*.md`). Keep those collections
readable only by main in the manifest. The agent still shares a readable set,
filesystem and any permitted session tools across peers. This feature grants
no new host permissions and provides no peer-level access control.

Use the same approval instant for the plan and activation. Inspect the plan
and confirm the exact digest before running the second command.

```bash
rollout=scripts/memory-observation-rollout.ts
args=(--workspace "$MAIN_WORKSPACE" --add-main-peers --approved-by "$OPERATOR_SOURCE"
      --approved-at "$APPROVED_AT" --qmd-manifest "$NEW_SNAPSHOT")
bun "$rollout" plan-batch-canary "${args[@]}"
bun "$rollout" enable-batch-canary "${args[@]}" --plan-digest "$REVIEWED_DIGEST" \
  --ack-loaded-plugin-readback --ack-canary --ack-foreground-offload \
  --ack-decision-sidecars --ack-batch-cron --ack-immediate-evaluator-off --ack-kill-switch
bun "$rollout" status --workspace "$MAIN_WORKSPACE"
```

The list alone does not activate capture. Once enrolled, exact peer scopes
take precedence. Unknown, wrong-account and accountless Telegram direct keys
cannot fall through to owner-family capture, including an owner's old DM.
Owner main and existing group bindings remain in place. Verify route readback
and the checks above before resuming normal use. Do not infer vector freshness
from a keyword hit.

Enrollment pins the whole set. Removing the option or changing the set under
a live projection invalidates it. To roll back, drain and pause the same job,
run `bun "$rollout" disable --workspace "$MAIN_WORKSPACE" --approved-by "$OPERATOR_SOURCE" --ack-rollback`
and restore the verified preimages together through the deployment rollback
procedure. Check the original projection and routes before resuming the same
schedule. Retain all notes, receipts, histories and index data.
