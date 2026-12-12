# Personal notes for web dashboard sessions

Enable this opt-in mode of Engram Context Delivery for a dedicated **non-default**
dashboard agent with its own empty workspace. The agent has no channel bindings,
external delivery, shared memory files, or other
context providers. Its only allowed tool is `tools.allow: ["engram_personal_search"]`.
The tool uses the host invocation, never an employee ID passed by the model. Audit the effective tool policy and automatic workspace hooks
before granting access. Never reuse a Telegram or project agent.

The web service authenticates an OIDC user, checks space membership, creates an
empty dashboard session with no run started, and verifies its current key,
runtime and owner. It must recheck access on every send. One employee has one
domain per space. Chats retain their own transcript. An explicit user message
starting with “Remember:” or “Запомни:” saves the remaining text (up to 2048
UTF-16 units) when the model prompt is built, even if generation later fails.
Do not put secrets in notes. Plain chat, tool output and model answers are never
selected for storage. Notes persist until operator removal. Recent notes and
lexical hits from that employee are included in subsequent prompts, newest
first by commit order. Search returns up to four matching notes in the same
order. With OpenClaw structured Tool Search, discovery is available during
a verified turn. Description and dispatch are restricted to the personal
search tool. The target still requires its own verified invocation. This path
uses SQLite FTS5 with a mandatory session-to-domain join, independent of the
workspace QMD and Telegram Worker. Trusted host administrators can read the DB.

## Host configuration

Build the existing integration with Bun using the Node target, ESM format and
external `openclaw/plugin-sdk/core`. Install the resulting index.js with the
package and manifest from integrations/openclaw-context-delivery. Use a host
supporting node:sqlite, FTS5 and the native run identifier in before_prompt_build.
Enable the entry and set its hooks.allowConversationAccess and
hooks.allowPromptInjection to true. Example entry config:

```json
{
  "webPersonal": {
    "agentId": "drafts",
    "spaceId": "example",
    "directory": "/var/lib/example-personal",
    "clientGid": 1234,
    "only": true
  }
}
```

Set `only` on new web-only installations where other agents already receive
context from legacy hooks. Omit it to preserve the existing delivery owner on
other agents. The directory must be owned by the Gateway user and the dedicated
client group, mode 0710. Only the trusted web service may join that group. The
Gateway creates private/personal.sqlite and memory.sock (0660). Never expose
this socket over TCP or mount it into an agent sandbox. Membership grants
authority to attest an owner and stage user input. Do not copy untrusted browser
objects into the protocol. Back up the private directory with the host stopped.

## Local HTTP contract

POST application/json over the socket. Identity fields are spaceId, agentId,
provider (`oidc`), subject (`oidc:` + lowercase SHA256 of JSON.stringify([issuer,
subject]) after OIDC validation), and sessionKey (`agent:<agentId>:dashboard:<uuid-v4>`).
The runtime sessionId is a UUID v4.

1. POST /v1/register with `{assignedDraftAgentId, request: identity,
   verifiedSession: {ownerVerified:true, runStarted:false, agentId, key, sessionId}}`.
   Repeat the same proof after lost responses. Changing owner, key/runtime
   pairing or assignment is a conflict. A replaced runtime needs a fresh chat.
2. POST /v1/status with `{...identity, sessionId}` before permitting input. No
   implicit registration. Both operations return `{sessionKey, sessionId, state,
   bootstrapAllowed}`. Require exact matches, ready and true. Fail closed on
   conflicts, errors and timeouts. Never cache readiness.
3. At final send preflight add `turn: {runId, text}` to status. The server
   generates the UUID used as chat.send idempotencyKey and supplies the first
   65536 UTF-16 units of the original text. Require the same runId in the proof.
   Only then dispatch chat.send with deliver=false. Do not replay an unknown
   send. The transient handoff expires at agent_end or after three minutes.
   It never saves a note without a matching Gateway run, key, runtime and agent.
   A restart between handoff and prompt assembly loses that in-flight input.
   The hook never guesses from rendered prompts or history. Reset within the
   same binding retains employee notes. Rotation never inherits a binding.

Run `bun test src/web-personal src/context-delivery`. Before enabling employees,
verify the deployed Gateway exposes the run ID, the service sees the socket,
and two test employees each recall their own distinct note in a second chat.
Check cross-user denial, ordinary input, stale IDs, restart and denial of other tools.
A ready response alone does not establish host compatibility. To disable, remove
the web assignment and socket setting before disabling the Gateway integration.
