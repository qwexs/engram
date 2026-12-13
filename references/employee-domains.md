# Employee domains for dashboard chats

This mode is optional. Standard OpenClaw deployments leave the plugin's
`employee` setting and the Worker's `employeeBindings` field unset. They
require no dashboard host, socket, or Node SQLite support for these plugins.
Only the employee store needs `node:sqlite`. If it is unavailable, the
employee service cannot start.

A dedicated, non-default dashboard agent can serve several employees of one
space. Each employee has one Engram domain and one daily-note collection.
Separate dashboard sessions keep separate transcripts. Telegram bindings,
the main agent, KG ingestion and shared project workspaces are outside this
mode. Use one private local QMD index for this agent. Do not mix other
collections or other context providers into it.

## Trust boundary

The server authenticates the employee and checks the current space grant,
creator and runtime on every request. It computes an OIDC subject reference
(`oidc:` followed by a lowercase SHA-256 digest) from a stable issuer and subject.
Engram derives the domain as `employee-` plus the lowercase SHA-256 hex of the
UTF-8 JSON serialization of `[spaceId, "oidc", subjectReference]`, without spaces.
Never use a display name or a browser-supplied domain. The local operator
must provision the exact approved domains before granting access.

The Unix socket is a privileged server interface. Place it in a dedicated
Gateway-owned directory, mode 0710, group restricted to the web service.
Only the Gateway can read the private subdirectory. Its bindings.sqlite
contains immutable session key, execution ID and domain tuples only. It
does not store notes, prompts or search data. Preserve it across restarts.

- POST /v1/register accepts `{assignedDraftAgentId, request, verifiedSession}`
  for a verified empty dashboard chat. The request has spaceId, agentId,
  provider, subject and sessionKey. The verified session has ownerVerified
  true, runStarted false, key, agentId and sessionId.
- POST /v1/status accepts the same request fields plus sessionId. A trusted
  send includes `turn: {runId, text}` with the exact idempotency key and user
  input. It must match the ensuing user run. Staged input expires after three
  minutes or on completion. Missing evidence cannot read or save notes.
- Require ready, bootstrapAllowed and matching session and run identities.
  A conflict blocks the send. Registration and turn admission check the active
  employee domain independently of QMD. An unavailable index degrades recall.
  Never replay a send solely because a receipt is missing.

## Setup and verification

Use Bun and a local QMD executable on the host. In a fresh dedicated agent
workspace, run from the Engram checkout with absolute paths and the approved
domain names. The initial provisioning command refuses to overwrite a registry.

```sh
bun --no-env-file scripts/prepare-employee-workspace.ts "$WORKSPACE" "$AGENT" "$DOMAIN_A" "$DOMAIN_B"
bun --no-env-file bin/engram --workspace "$WORKSPACE" qmd resolve
bun --no-env-file bin/engram --workspace "$WORKSPACE" qmd search "example" -c "$DOMAIN_A"
```

Install the Node bundle of integrations/openclaw-context-delivery with
`openclaw/plugin-sdk/core` external. Set the agent's tools.deny to ["*"],
with no delivery routes. If global tools.alsoAllow causes OpenClaw to
reject an empty tool surface before prompt preparation, replace tools.deny
with tools.allow set to ["session_status"] on this agent only. The employee
hook restricts prompt tools to an empty list and vetoes execution in
before_tool_call, including that native status tool. Enable
`hooks.allowConversationAccess` and `hooks.allowPromptModification` for this
plugin. Older OpenClaw versions use `hooks.allowPromptInjection` for the
second grant. Use the spelling supported by the host. Conflicting grants
block startup. Under its config, set `employee` with agentId, spaceId,
directory (socket parent), clientGid, bun (absolute executable) and root
(absolute path to the matching Engram release including scripts and schemas).
Use only=true when other agents already receive context from legacy hooks.
No agent shell or custom search tool is required.

The CLI router receives `qmd search` and one exact collection from the trusted
adapter. Its employee caller policy narrows workspace permissions. Verify
every result path and reject the whole result on mismatch. The ordinary
operator CLI has no new privilege flag. The default here is local BM25
keyword retrieval. No embedding or remote reranking is enabled. QMD ranks
documents. Within its top four hits, deliver up to four whole records
from Learnings, Decisions and Events containing all query tokens, newest first. This limits unrelated
context from the same daily file. It cannot guarantee the latest fact
across dates absent from the QMD results.

A single short fact after “Remember:” or “Запомни:” in a verified user
turn goes to the standard daily writer, Learnings section, under
`memory/agent-<agentId>/<domain>/`. The source run identifies retries.
Capture runs during agent_turn_prepare and may survive a failed generation.
Prompt delivery only reads domain context and scoped retrieval results.
Without a Worker, an explicit save also tries a local QMD update.

## Automatic decisions and events

One existing Memory Worker can process ordinary completed turns from all
employees of the assigned dashboard agent. Install the matching release
including src, scripts, integrations, bin, schemas and contracts. Use the same
Bun version to build the Node bundle and to run the Worker. After the socket
service has created its bindings database, prepare the workspace once.

```sh
bun --no-env-file scripts/prepare-employee-workspace.ts --worker "$WORKSPACE" \
  "$SOCKET_DIR/private/bindings.sqlite" "$PLUGIN_DIR/index.js" "$PROVIDER_MODEL" "$APPROVER"
bun --no-env-file scripts/memory-observation-batch-worker.ts --workspace "$WORKSPACE" --summary
```

Use a Gateway model supporting medium reasoning (high for openai/gpt-6-luna).
Set ENGRAM_TZ consistently with the daily writer. The first command refuses
to overwrite a profile. Schedule the second command with the existing
workspace scheduler, with OpenClaw and QMD on PATH. It runs one pass.
A new chat joins through its existing registration. No per-chat schedule
or static list of keys is required.

After a successful prepared text turn, agent_end submits the original
question and final reply to the standard observation ledger. An explicit
save bypasses this step. The hook retries a lost acknowledgement once with
the same completion time. A Gateway restart before admission, expiration
of the three-minute handoff or two failed attempts can leave a turn out
of memory. Check the warning log. No transcript replay is performed.

The batch evaluator selects decisions and events after the normal inactivity
window (five minutes by default). A skip is valid. Evidence and receipts keep
the source session key. Only the daily file destination uses the employee
domain. The Worker retries pending QMD updates even on an idle pass. Recall
can lag behind a successful write. To pause, stop scheduling and disable
the employee projection. Keep the existing ledger and session registrations.

Test two employees with two chats each, disjoint facts, revoked access, mismatched
runtime and missing index. Check retrieval again after restart and confirm the
ordinary scoped CLI sees the same daily files. Keep any earlier standalone
store offline until the operator verifies its migration. Never enable dual writers.
