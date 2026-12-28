#!/usr/bin/env bun
import { withDailyNoteLock } from "../src/daily-note-lock.ts";
import { assertMainPeers, configuredMainPeers, isMainPeer, assertPeerDomains, assertPeerHostRoutes, configuredPeerBinding, PEER_PROJECTION_SCHEMA } from "../src/memory-observation/peer-bindings.ts";
import {
  configuredGroupDirectBindings, configuredMainGroupBinding, assertGroupDomainRegistry, isGroupProjectionSchema, assertGroupHostRoutes,
} from "../src/memory-observation/group-bindings.ts";
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  cpSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  MEMORY_OBSERVATION_PROJECTION_SCHEMA,
  MEMORY_OBSERVATION_PROJECTION_SCHEMA_V2,
  MEMORY_OBSERVATION_PROJECTION_SCHEMA_V3,
  MEMORY_OBSERVATION_PROJECTION_SCHEMA_V4,
  MEMORY_OBSERVATION_PROJECTION_SCHEMA_V5,
  MEMORY_OBSERVATION_PROJECTION_SCHEMA_V6, validExactMainBinding, MAX_WORKER_BINDINGS,
  assertProjectWorkspace, supportsExactBindingSet, projectSessionIndex, profileBindingCounts, PROJECT_SESSIONS_SCHEMA,
  resolveMemoryObservationProjection, memoryObservationProjectionPath, storedProjection,
  type MemoryObservationProjectionV1,
} from "../src/memory-observation/projection.ts";
import { hasExactInferenceModelAuthorization } from "../src/memory-observation/inference-boundary.ts";
import { deriveBatchEvaluationPolicyDigest } from "../src/memory-observation/batch-evaluation-policy.ts";
import {
  defineCanaryQmdRuntimeResolver, domainQmdCollections,
  preflightMainPeers, preflightCanaryQmdBinding, preflightProfileCollection, preflightDomainAddition,
  resolveCanaryQmdRuntimeBinding,
} from "../src/memory-observation/qmd-binding-preflight.ts";
import { resolveQmdContext } from "../src/qmd/context.ts";
import { personalBatchBinding, runtimeSourcePolicyDigest } from "./_lib/memory-observation-rollout-policy.ts";
import { qualityTransitionInventory, rebindQualityRollout } from "../src/memory-observation/quality-rollout.ts";
import { assertModelTransitionRetirable, publishAfterModelTransitionDrain } from "../src/memory-observation/model-transition-retirement.ts";

import { configuredTopicBindings } from "../src/memory-observation/topic-bindings.ts";

const PLUGIN_ID = "engram-memory-observation";
const DEFAULT_INFERENCE_MODEL = "openai/gpt-5.6-sol";

function args(argv: string[]): Record<string, string | boolean> {
  const output: Record<string, string | boolean> = {};
  for (let index = 3; index < argv.length; index++) {
    const value = argv[index]!;
    if (!value.startsWith("--")) throw new Error(`unknown positional argument: ${value}`);
    if (["--add-session-domain", "--add-group-domain", "--add-main-peers"].includes(value)
      && ("add-session-domain" in output || "add-group-domain" in output || "add-main-peers" in output))
      throw new Error("add exactly one domain");
    const next = argv[index + 1];
    if (next && !next.startsWith("--")) { output[value.slice(2)] = next; index++; }
    else output[value.slice(2)] = true;
  }
  return output;
}

function required(options: Record<string, string | boolean>, name: string): string {
  const value = options[name];
  if (typeof value !== "string" || !value.trim()) throw new Error(`--${name} is required`);
  return value.trim();
}

function acknowledged(options: Record<string, string | boolean>, name: string): void {
  if (options[name] !== true) throw new Error(`--${name} acknowledgement is required`);
}

function integer(options: Record<string, string | boolean>, name: string, fallback: number, min: number, max: number): number {
  const raw = options[name];
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`--${name} must be an integer from ${min} to ${max}`);
  return value;
}

function inferenceModelOption(options: Record<string, string | boolean>): string {
  const model = typeof options["inference-model"] === "string"
    ? String(options["inference-model"]).trim()
    : DEFAULT_INFERENCE_MODEL;
  if (!/^[a-z0-9._-]+\/[A-Za-z0-9._:-]+$/.test(model)) throw new Error("--inference-model must be provider/model");
  return model;
}

function json(path: string): any { return JSON.parse(readFileSync(path, "utf8")); }

function atomicWrite(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.tmp-${process.pid}-${randomUUID()}`;
  const descriptor = openSync(temp, "wx", 0o600);
  try { writeFileSync(descriptor, `${JSON.stringify(value, null, 2)}\n`, "utf8"); fsyncSync(descriptor); }
  finally { closeSync(descriptor); }
  renameSync(temp, path);
  if (process.platform !== "win32") {
    const directory = openSync(dirname(path), "r");
    try { fsyncSync(directory); } finally { closeSync(directory); }
  }
}

function runOpenClaw(arguments_: string[]): string {
  const result = spawnSync("openclaw", arguments_, { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`openclaw ${arguments_.join(" ")} failed: ${(result.stderr || result.stdout).trim()}`);
  return result.stdout.trim();
}

function normalizedModel(value: any): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value?.primary === "string" && value.primary.trim()) return value.primary.trim();
  return null;
}

function parsedConfigValue(output: string): any {
  const trimmed = output.trim();
  try { return JSON.parse(trimmed); }
  catch { return trimmed; }
}

function configuredAgentModel(agentId: string): string | null {
  try { return normalizedModel(parsedConfigValue(runOpenClaw(["config", "get", `agents.entries.${agentId}.model`]))); }
  catch {
    try { return normalizedModel(parsedConfigValue(runOpenClaw(["config", "get", "agents.defaults.model"]))); }
    catch { return null; }
  }
}

function configuredPluginLlmPolicy(): { allowModelOverride: boolean; allowedModels: unknown[] } {
  try {
    const value = parsedConfigValue(runOpenClaw(["config", "get", `plugins.entries.${PLUGIN_ID}.llm`]));
    return {
      allowModelOverride: value?.allowModelOverride === true,
      allowedModels: Array.isArray(value?.allowedModels) ? value.allowedModels : [],
    };
  } catch {
    return { allowModelOverride: false, allowedModels: [] };
  }
}

function hostInferenceBoundary(marker: MemoryObservationProjectionV1 | null): {
  active: boolean;
  agentId: string | null;
  foregroundModel: string | null;
  expectedModel: string | null;
  pluginLlmPolicy: { allowModelOverride: boolean; allowedModels: unknown[] };
} {
  const sessionKey = marker?.bindings?.[0]?.runtimeSessionKey;
  const agentId = marker?.schema === PROJECT_SESSIONS_SCHEMA ? marker.workspaceId
    : typeof sessionKey === "string" ? sessionKey.match(/^agent:([^:]+):/)?.[1] ?? null : null;
  const foregroundModel = agentId ? configuredAgentModel(agentId) : null;
  const expectedModel = marker?.inference?.model ?? null;
  const pluginLlmPolicy = configuredPluginLlmPolicy();
  let topicAuthorized = false;
  if (marker && isGroupProjectionSchema(marker.schema)) {
    try {
      const host = configuredTopicRoutes();
      assertGroupHostRoutes(host, workspace, workspaceId, marker.bindings.filter(b => b.topicDomain || b.groupDomain));
      const peers = marker.bindings.filter(isMainPeer);
      if (peers.length) {
        assertMainPeers(workspace, peers);
        assertPeerHostRoutes(host, workspace, workspaceId, peers);
      }
      topicAuthorized = true;
    } catch { /* Changed host routes revoke group activation. */ }
  }
  if (marker?.schema === PEER_PROJECTION_SCHEMA) {
    try {
      assertPeerDomains(workspace, workspaceId, marker.bindings);
      assertPeerHostRoutes(configuredPersonalRoutes(), workspace, workspaceId, marker.bindings);
      topicAuthorized = true;
    } catch { /* Missing or changed peer routes revoke activation. */ }
  }
  if (marker?.schema === PROJECT_SESSIONS_SCHEMA) {
    const entries = parsedConfigValue(runOpenClaw(["config", "get", "agents.entries"]));
    assertProjectWorkspace(entries, workspace, workspaceId);
    topicAuthorized = agentId === workspaceId;
  }
  let personalAuthorized = false;
  if (marker && marker.schema !== PROJECT_SESSIONS_SCHEMA && agentId !== "main" && marker.evaluation?.mode === "batch-cron") {
    try {
      const binding = personalBatchBinding(configuredPersonalRoutes(), workspace, workspaceId, sessionKey!);
      personalAuthorized = JSON.stringify(marker.bindings) === JSON.stringify([binding]);
    } catch { /* Missing or changed route is not activation authority. */ }
  }
  const mainAuthorized = agentId === "main"
    && !(marker?.schema === MEMORY_OBSERVATION_PROJECTION_SCHEMA_V6 && marker.bindings.some(b => b.groupDomain || isMainPeer(b)));
  return {
    active: Boolean((mainAuthorized || personalAuthorized || topicAuthorized) && expectedModel
      && hasExactInferenceModelAuthorization(pluginLlmPolicy, expectedModel)),
    agentId,
    foregroundModel,
    expectedModel,
    pluginLlmPolicy,
  };
}

function configuredPersonalRoutes(): any {
  return {
    agents: { entries: parsedConfigValue(runOpenClaw(["config", "get", "agents.entries"])) },
    bindings: parsedConfigValue(runOpenClaw(["config", "get", "bindings"])),
  };
}

function configuredTopicRoutes(): any {
  return { agents: { entries: parsedConfigValue(runOpenClaw(["config", "get", "agents.entries"])) },
    bindings: parsedConfigValue(runOpenClaw(["config", "get", "bindings"])),
    channels: { telegram: { groups: parsedConfigValue(runOpenClaw(["config", "get", "channels.telegram.groups"])) } } };
}

async function buildPlugin(repository: string) {
  const previous = process.cwd();
  const result = await (async () => {
    try {
      process.chdir(repository);
      return await Bun.build({
        entrypoints: ["./integrations/openclaw-memory-observation/index.ts"],
        target: "node",
        format: "esm",
        external: ["openclaw/plugin-sdk/core", "openclaw/plugin-sdk/session-transcript-runtime"],
        minify: false,
        sourcemap: "none",
      });
    } finally { process.chdir(previous); }
  })();
  if (!result.success || result.outputs.length !== 1) throw new Error(`plugin build failed: ${result.logs.map(String).join("; ")}`);
  const bytes = Buffer.from(await result.outputs[0]!.arrayBuffer());
  return { bytes, digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}` as `sha256:${string}` };
}

function inspectPlugin() {
  const result = spawnSync("openclaw", ["plugins", "inspect", PLUGIN_ID, "--json", "--runtime"], { encoding: "utf8" });
  if (result.status !== 0 || !result.stdout.trim()) {
    return { installed: false, status: "absent", enabled: false, source: null, rootDir: null, digest: null, diagnostics: [], error: (result.stderr || result.stdout).trim() };
  }
  const value = JSON.parse(result.stdout);
  const plugin = value?.plugin || value;
  const source = typeof plugin?.source === "string" ? plugin.source : null;
  return {
    installed: true,
    status: plugin?.status || "unknown",
    enabled: plugin?.enabled === true,
    source,
    rootDir: typeof plugin?.rootDir === "string" ? plugin.rootDir : null,
    digest: source && existsSync(source) ? `sha256:${createHash("sha256").update(readFileSync(source)).digest("hex")}` : null,
    hookNames: plugin?.hookNames || [],
    diagnostics: value?.diagnostics || plugin?.diagnostics || [],
  };
}

function stateCounts(workspace: string): Record<string, number> {
  const root = join(workspace, "memory-state", "memory-observation", "v1");
  const count = (directory: string): number => existsSync(directory)
    ? readdirSync(directory, { withFileTypes: true }).reduce((total, entry) => total + (entry.isDirectory() ? count(join(directory, entry.name)) : 1), 0)
    : 0;
  return {
    envelopes: count(join(root, "envelopes")),
    evidence: count(join(root, "evidence")),
    transportLinks: count(join(root, "transport-links")),
    queueRecords: count(join(root, "queues", "evaluator")),
    typedObservations: count(join(root, "observations", "typed")),
    traceEvents: count(join(root, "traces")),
    dailyNoteQueueRecords: count(join(root, "consumers", "daily-note", "queue")),
    applyReceipts: count(join(root, "receipts", "by-operation")),
  };
}

function dailyNoteReadBack(marker: any): boolean {
  const classes = marker?.consumers?.dailyNote?.allowedObservationClasses;
  return Boolean(marker?.consumers?.dailyNote?.mode === "canary"
    && Array.isArray(classes)
    && (classes.length === 1
      ? classes[0] === "episodic.event"
      : classes.length === 2 && classes[0] === "episodic.event" && classes[1] === "episodic.decision")
    && marker?.consumers?.dailyNote?.maxAppliesPerWake === 1);
}

function ownershipReadBack(marker: any): boolean {
  return Boolean(marker?.captureOwnership?.owner === "observer"
    && marker?.captureOwnership?.foregroundDailyNoteCapture === "disabled"
    && marker?.captureOwnership?.effectiveAfter === marker?.consumers?.dailyNote?.applyAfter
    && marker?.consumers?.dailyNote?.allowedObservationClasses?.length === 2);
}

function latestSourcePolicyDigest(workspace: string, keys: string[]): `sha256:${string}` {
  const directory = join(workspace, "memory-state", "memory-observation", "v1", "envelopes");
  const sourceDigest = runtimeSourcePolicyDigest(json(join(repository, "contracts", "memory-observation", "v1", "authority-policy.json")));
  if (!existsSync(directory)) return sourceDigest;
  // Read each envelope once, even when a domain contains many sessions.
  const family = keys.length === 1 && keys[0]!.endsWith(":*") ? keys[0]!.slice(0, -1) : null;
  const selected = new Set(keys);
  const latest = new Map<string, { sourceCompletedAt: string; policyDigest: string }>();
  for (const name of readdirSync(directory)) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const value = json(join(directory, name));
    const key = value?.scope?.runtimeSessionKey;
    if (typeof key !== "string" || !(family ? key.startsWith(family) : selected.has(key))
      || typeof value.sourceCompletedAt !== "string" || !/^sha256:[a-f0-9]{64}$/.test(value.policyDigest)) continue;
    const selector = family ?? key;
    const previous = latest.get(selector);
    if (!previous || value.sourceCompletedAt.localeCompare(previous.sourceCompletedAt) > 0) latest.set(selector, value);
  }
  for (const entry of latest.values()) {
    if (entry.policyDigest !== sourceDigest) throw new Error("admitted source policy differs from the installed runtime contract");
  }
  return sourceDigest;
}

function help(): void {
  console.log(`memory-observation-rollout <plan|plan-canary|plan-ownership|plan-batch-canary|install|enable-shadow|enable-canary|enable-ownership|enable-batch-canary|status|disable> [options]

plan          Read-only exact-session shadow plan
install       Install and enable the plugin dormant (--ack-plugin-install)
enable-shadow Write one exact local projection after loaded-byte read-back
              (--ack-loaded-plugin-readback --ack-shadow)
plan-canary   Read-only exact-session, event-only daily-note canary plan
enable-canary Enable only the event daily-note sink after loaded-byte read-back
              (--ack-loaded-plugin-readback --ack-canary --ack-event-only --ack-kill-switch)
plan-ownership Read-only exact-session observer ownership plan
enable-ownership Transfer exact-session event and decision capture to the observer
                 (--ack-loaded-plugin-readback --ack-canary --ack-foreground-offload
                  --ack-decision-sidecars --ack-kill-switch)
plan-batch-canary Read-only exact-session durable micro-batch canary plan
enable-batch-canary Replace immediate evaluator with a separately scheduled batch worker
                    (--ack-loaded-plugin-readback --ack-canary --ack-foreground-offload
                     --ack-decision-sidecars --ack-batch-cron --ack-immediate-evaluator-off
                     --ack-kill-switch)
status        Read plugin, projection, and ledger state
disable       Immediate local projection kill switch (--ack-rollback)

Common:
  --workspace <absolute path>
  --session-key <full agent session key or agent:<id>:* for a v3 family canary>
  --add-main-peers               enroll configured exact Telegram DMs in a mixed main v6 Worker
  --add-group-domain <slug>      extend exact main Worker by one group-direct (batch only; requires --qmd-manifest)
  --add-session-domain <slug>    extend active v8 by one shared-profile domain (batch only; requires --qmd-manifest)
  --plan-digest <digest>         confirm the reviewed addition on enable-batch-canary
  --session-domains <slug,...>   exact dev-project sessions from registry (batch only; requires --qmd-manifest)
  --group-domains <slug,...>     v5 exact groups without topics (same fleet worker)
  --peer-session-keys <key,...>  exact account-scoped Telegram DMs (batch only; requires --qmd-manifest)
  --topic-domains <slug,...>     v4 exact group topics (instead of session-key/scope-id)
  --qmd-collection <collection>   Optional exact canary QMD binding collection
  --qmd-manifest <path>           Registry/manifest file; alone enables the family exact-session resolver
  --scope-id <canonical exact scope>
  --approved-by <authority>
  --approved-at <ISO instant>
  --effective-after <ISO instant> (canary boundary; defaults to approved-at)
  --inference-model <provider/model> (default ${DEFAULT_INFERENCE_MODEL})
  --max-inference-calls <0|1> (default 0 for shadow; canary requires 1)
  --daily-note-timezone <IANA timezone> (canary only; default Europe/Moscow)`);
}

const command = process.argv[2];
if (!command || command === "help" || command === "--help") { help(); process.exit(command ? 0 : 1); }
const batchCommandRequested = command === "plan-batch-canary" || command === "enable-batch-canary";
const options = args(process.argv);
const addingGroup = options["add-group-domain"] !== undefined;
const addingPeers = options["add-main-peers"] !== undefined;
if (addingPeers && options["add-main-peers"] !== true) throw new Error("--add-main-peers takes no value");
const adding = addingPeers || addingGroup || options["add-session-domain"] !== undefined;
if ((adding && !batchCommandRequested) || (!adding && options["plan-digest"] !== undefined))
  throw new Error("domain addition requires a batch plan or activation");
const repository = resolve(import.meta.dir, "..");
const workspaceArgument = required(options, "workspace");
if (!isAbsolute(workspaceArgument)) throw new Error("--workspace must be absolute");
const workspace = resolve(workspaceArgument);
const workspaceId = json(join(workspace, "engram.json"))?.workspace?.id;
if (typeof workspaceId !== "string" || !workspaceId.trim()) throw new Error("workspace.id is unavailable");
const projectionPath = memoryObservationProjectionPath(workspace);
const bundle = await buildPlugin(repository);

if (command === "install") {
  acknowledged(options, "ack-plugin-install");
  const inferenceModel = inferenceModelOption(options);
  const before = inspectPlugin();
  let backupPath: string | null = null;
  if (before.installed && before.rootDir && existsSync(before.rootDir)) {
    backupPath = join(workspace, "memory-state", "memory-observation", "rollout-backups", `${new Date().toISOString().replace(/[:.]/g, "-")}-${before.digest?.slice(-12) || "unknown"}`);
    mkdirSync(dirname(backupPath), { recursive: true, mode: 0o700 });
    cpSync(before.rootDir, backupPath, { recursive: true, errorOnExist: true });
  }
  const packageDirectory = mkdtempSync(join(tmpdir(), "engram-memory-observation-plugin-"));
  try {
    writeFileSync(join(packageDirectory, "index.js"), bundle.bytes, { mode: 0o600 });
    writeFileSync(join(packageDirectory, "package.json"), readFileSync(join(repository, "integrations", "openclaw-memory-observation", "package.json")));
    writeFileSync(join(packageDirectory, "openclaw.plugin.json"), readFileSync(join(repository, "integrations", "openclaw-memory-observation", "openclaw.plugin.json")));
    runOpenClaw(["plugins", "install", "--force", "--accept-capabilities", packageDirectory]);
    runOpenClaw(["plugins", "enable", PLUGIN_ID, "--accept-capabilities"]);
    runOpenClaw(["config", "set", `plugins.entries.${PLUGIN_ID}.hooks.allowConversationAccess`, "true", "--strict-json"]);
    runOpenClaw(["config", "set", `plugins.entries.${PLUGIN_ID}.llm.allowModelOverride`, "true", "--strict-json"]);
    runOpenClaw(["config", "set", `plugins.entries.${PLUGIN_ID}.llm.allowedModels`, JSON.stringify([inferenceModel]), "--strict-json"]);
  } finally { rmSync(packageDirectory, { recursive: true, force: true }); }
  const plugin = inspectPlugin();
  if (!plugin.installed || plugin.digest !== bundle.digest || plugin.diagnostics.length > 0) {
    throw new Error("installed plugin byte read-back failed");
  }
  const pluginLlmPolicy = configuredPluginLlmPolicy();
  if (!hasExactInferenceModelAuthorization(pluginLlmPolicy, inferenceModel)) {
    throw new Error("installed plugin inference-model authorization read-back failed");
  }
  console.log(JSON.stringify({
    schema: "engram.memory-observation-install.v1",
    status: "installed-dormant",
    pluginDigest: bundle.digest,
    backupPath,
    plugin,
    inferenceModel,
    pluginLlmPolicy,
    projection: existsSync(projectionPath) ? json(projectionPath) : null,
    gatewayRestartRequired: plugin.status !== "loaded",
  }, null, 2));
  process.exit(0);
}

if (command === "status") {
  const marker = existsSync(projectionPath) ? json(projectionPath) : null;
  const plugin = inspectPlugin();
  const hostBoundary = hostInferenceBoundary(marker);
  let exactBindingCount = Array.isArray(marker?.bindings) ? marker.bindings.length : 0;
  let activeProfiles = 0;
  if (marker?.schema === PROJECT_SESSIONS_SCHEMA) {
    try {
      const current = resolveMemoryObservationProjection({ workspace, workspaceId });
      const counts = profileBindingCounts(current);
      activeProfiles = counts.domains;
      exactBindingCount = current.bindings.length + counts.sessions;
    }
    catch { exactBindingCount = 0; }
  }
  console.log(JSON.stringify({
    schema: "engram.memory-observation-status.v1",
    workspaceId,
    sourcePluginDigest: bundle.digest,
    plugin,
    marker,
    hostBoundary,
    consumerReadBack: marker?.mode === "canary" ? {
      dailyNote: dailyNoteReadBack(marker),
      captureOwnership: ownershipReadBack(marker),
      exactBindingCount,
    } : null,
    activeReadBack: Boolean(plugin.installed && plugin.enabled && plugin.status === "loaded"
      && plugin.digest === bundle.digest && marker?.enabled === true && marker?.pluginDigest === bundle.digest
      && (marker?.schema !== PROJECT_SESSIONS_SCHEMA || exactBindingCount > 0 || activeProfiles > 0)
      && (marker?.limits?.maxInferenceCalls !== 1
        || hostBoundary.active)
      && (marker?.mode !== "canary" || ((marker?.bindings?.length === 1 || supportsExactBindingSet(marker?.schema))
        && dailyNoteReadBack(marker)
        && (marker?.captureOwnership === undefined || ownershipReadBack(marker))))),
    state: stateCounts(workspace),
  }, null, 2));
  process.exit(0);
}

if (command === "disable") {
  acknowledged(options, "ack-rollback");
  const approvedBy = required(options, "approved-by");
  if (!existsSync(projectionPath)) {
    console.log(JSON.stringify({ status: "already-disabled", workspaceId }));
    process.exit(0);
  }
  withDailyNoteLock(projectionPath, () => {
    const current = json(projectionPath);
    atomicWrite(projectionPath, { ...current, enabled: false, disabledBy: approvedBy, disabledAt: new Date().toISOString() });
  });
  const readBack = json(projectionPath);
  if (readBack.enabled !== false || readBack.workspaceId !== workspaceId) throw new Error("disable read-back failed");
  console.log(JSON.stringify({ status: "disabled", workspaceId, projectionPath, readBack: true }, null, 2));
  process.exit(0);
}

if (!["plan", "plan-canary", "plan-ownership", "plan-batch-canary", "enable-shadow", "enable-canary", "enable-ownership", "enable-batch-canary"].includes(command)) {
  throw new Error("command must be plan, plan-canary, plan-ownership, plan-batch-canary, install, enable-shadow, enable-canary, enable-ownership, enable-batch-canary, status, or disable");
}
const batchCommand = batchCommandRequested;
const ownershipCommand = batchCommand || command === "plan-ownership" || command === "enable-ownership";
const canaryCommand = ownershipCommand || command === "plan-canary" || command === "enable-canary";
function checkActivation(projection: MemoryObservationProjectionV1) {
  acknowledged(options, "ack-loaded-plugin-readback");
  if (canaryCommand) {
    acknowledged(options, "ack-canary");
    if (ownershipCommand) {
      acknowledged(options, "ack-foreground-offload");
      acknowledged(options, "ack-decision-sidecars");
      if (batchCommand) {
        acknowledged(options, "ack-batch-cron");
        acknowledged(options, "ack-immediate-evaluator-off");
      }
    } else acknowledged(options, "ack-event-only");
    acknowledged(options, "ack-kill-switch");
  } else {
    acknowledged(options, "ack-shadow");
  }
  const plugin = inspectPlugin();
  if (!plugin.installed || !plugin.enabled || plugin.status !== "loaded" || plugin.digest !== bundle.digest || plugin.diagnostics.length > 0) {
    throw new Error("installed plugin is not loaded with the planned bytes and clean diagnostics");
  }
  if (!hostInferenceBoundary(projection).active) {
    throw new Error("host inference boundary read-back failed");
  }
  return plugin;
}

// Extending the admission list must not re-date a live queue or derive a
// different evaluator identity for jobs already admitted under this policy.
function planAddition() {
  const key = addingPeers ? "add-main-peers" : addingGroup ? "add-group-domain" : "add-session-domain";
  const name = addingPeers ? "" : required(options, key);
  const approvedBy = required(options, "approved-by");
  const approvedAt = new Date(required(options, "approved-at")).toISOString();
  const allowed = ["workspace", key, "qmd-manifest", "approved-by", "approved-at", "plan-digest"];
  if (approvedBy.length > 300 || Object.keys(options).some(key => !allowed.includes(key) && !key.startsWith("ack-")))
    throw new Error("domain addition cannot replace existing policy or bindings");
  const current = storedProjection(resolveMemoryObservationProjection({ workspace, workspaceId, expectedPluginDigest: bundle.digest }));
  const previous = current.consumers?.dailyNote.qmdBinding;
  if (["execution-profiles.json", "model-transition.json"].some(file => existsSync(join(dirname(projectionPath), file))))
    throw new Error("domain addition requires a dedicated Worker without transitions");
  const context = resolveQmdContext({ value: workspace, source: "explicit" });
  const resolver = defineCanaryQmdRuntimeResolver({ workspace, workspaceId,
    manifestPath: required(options, "qmd-manifest"), context });
  if (addingPeers) {
    if (workspaceId !== "main" || current.schema !== MEMORY_OBSERVATION_PROJECTION_SCHEMA_V6
      || !previous || !("resolver" in previous) || !current.captureOwnership
      || current.evaluation?.mode !== "batch-cron" || existsSync(join(dirname(projectionPath), "quality-rollout.json")))
      throw new Error("main peers require an active mixed v6 Worker without a quality sidecar");
    const peers = configuredMainPeers(workspace);
    const unchanged = current.bindings.some(isMainPeer);
    const bindings = unchanged ? current.bindings : [...current.bindings, ...peers];
    if (bindings.length > MAX_WORKER_BINDINGS) throw new Error("too many Worker bindings");
    const host = configuredTopicRoutes();
    assertGroupHostRoutes(host, workspace, workspaceId, bindings.filter(b => b.topicDomain || b.groupDomain));
    assertPeerHostRoutes(host, workspace, workspaceId, peers);
    const daily = current.consumers!.dailyNote;
    preflightMainPeers({ workspace, peers, previous, resolver, context,
      timezone: daily.timezone, destinationAt: daily.applyAfter });
    if (unchanged && JSON.stringify(resolver) !== JSON.stringify(previous)) throw new Error("main peers already pinned");
    const projection = unchanged ? current : {
      ...current, bindings, approvedBy, approvedAt,
      consumers: { dailyNote: { ...daily, qmdBinding: resolver } },
    };
    return { projection, unchanged, planDigest: additionDigest(projection, unchanged) };
  }
  if (addingGroup) {
    if (workspaceId !== "main" || (current.schema !== MEMORY_OBSERVATION_PROJECTION_SCHEMA_V2 && current.schema !== MEMORY_OBSERVATION_PROJECTION_SCHEMA_V6)
      || !current.bindings.some(validExactMainBinding) || !current.captureOwnership || current.evaluation?.mode !== "batch-cron")
      throw new Error("group addition requires an active exact main Worker");
    if (current.bindings.some(isMainPeer)) throw new Error("review mixed peer assignments before changing groups");
    const host = configuredTopicRoutes();
    const group = configuredMainGroupBinding(host, workspace, name);
    const unchanged = current.bindings.some(b => b.groupDomain?.domain === name);
    const bindings = unchanged ? current.bindings : [...current.bindings, group];
    if (bindings.length > MAX_WORKER_BINDINGS) throw new Error("too many Worker bindings");
    assertGroupHostRoutes(host, workspace, workspaceId, bindings.filter(b => b.groupDomain));
    const daily = current.consumers!.dailyNote;
    for (const binding of bindings) {
      const session = { workspace, runtimeSessionKey: binding.runtimeSessionKey, timezone: daily.timezone, destinationAt: daily.applyAfter, context };
      const next = resolveCanaryQmdRuntimeBinding({ ...session, resolver });
      if (binding.groupDomain) domainQmdCollections(workspace, workspaceId, binding.groupDomain.domain, resolver, context);
      if (previous && current.bindings.includes(binding)) {
        const old = "resolver" in previous ? resolveCanaryQmdRuntimeBinding({ ...session, resolver: previous }) : previous;
        if (next.collection !== old.collection) throw new Error("existing QMD collection changed");
      }
    }
    if (unchanged && JSON.stringify(resolver) !== JSON.stringify(previous)) throw new Error("existing group uses a different QMD snapshot");
    const projection: MemoryObservationProjectionV1 = unchanged ? current : {
      ...current, schema: MEMORY_OBSERVATION_PROJECTION_SCHEMA_V6, approvedBy, approvedAt, bindings,
      consumers: { dailyNote: { ...daily, qmdBinding: resolver } },
    };
    return { projection, unchanged, planDigest: additionDigest(projection, unchanged) };
  }
  if (current.schema !== PROJECT_SESSIONS_SCHEMA || !current.sessionDomains || !previous || !("resolver" in previous)) {
    throw new Error("domain addition requires an active dedicated v8 Worker");
  }
  const unchanged = current.sessionDomains.includes(name);
  const names = unchanged ? current.sessionDomains : [...current.sessionDomains, name].sort();
  preflightDomainAddition({ workspace, workspaceId, domainName: name, names, previous, resolver, context });
  if (unchanged && JSON.stringify(resolver) !== JSON.stringify(previous))
    throw new Error("existing domain uses a different QMD snapshot");
  const projection = unchanged ? current : {
    ...current, approvedBy, approvedAt, sessionDomains: names,
    consumers: { dailyNote: { ...current.consumers!.dailyNote, qmdBinding: resolver } },
  };
  return { projection, unchanged, planDigest: additionDigest(projection, unchanged) };
}

// Pin assignments, not the growing list of chats. A retry works after the first session.
function additionDigest(projection: MemoryObservationProjectionV1, unchanged: boolean) {
  if (addingPeers) {
    assertMainPeers(workspace, projection.bindings.filter(isMainPeer));
    assertGroupDomainRegistry(workspace, workspaceId, projection.bindings.filter(b => b.topicDomain || b.groupDomain));
    return "sha256:" + createHash("sha256").update(JSON.stringify(["main-peers", projection, unchanged])).digest("hex");
  }
  if (addingGroup) {
    assertGroupDomainRegistry(workspace, workspaceId, projection.bindings.filter(b => b.groupDomain));
    return "sha256:" + createHash("sha256").update(JSON.stringify([options["add-group-domain"], projection, unchanged])).digest("hex");
  }
  const name = required(options, "add-session-domain");
  const names = projection.sessionDomains!;
  const index = projectSessionIndex(workspace, workspaceId, names);
  const sender = index.profiles.get(name)?.id;
  if (!sender || names.some(n => !index.profiles.get(n)?.routeRef || index.profiles.get(n)?.id !== sender)
    || (!unchanged && index.profiles.get(name)!.keys.length))
    throw new Error("expected an empty domain with the same shared sender");
  const routes = names.map(n => [n, sender, index.profiles.get(n)!.routeRef]);
  return "sha256:" + createHash("sha256").update(JSON.stringify([name, projection, routes])).digest("hex");
}

if (adding) {
  const plan = planAddition();
  if (command === "plan-batch-canary") {
    console.log(JSON.stringify({ schema: "engram.memory-observation-plan.v1", status: "planned-batch-canary",
      mutatesRuntime: false, ...plan, hostBoundary: hostInferenceBoundary(plan.projection) }, null, 2));
    process.exit(0);
  }
  const confirmed = required(options, "plan-digest");
  if (confirmed !== plan.planDigest) throw new Error("domain addition plan changed");
  checkActivation(plan.projection);
  withDailyNoteLock(projectionPath, () => {
    const live = planAddition();
    // Only recheck routes and publish under the short lock used by first-session enrollment.
    withDailyNoteLock(join(workspace, "memory/domains/registry.json"), () => {
      if (live.planDigest !== confirmed || additionDigest(live.projection, live.unchanged) !== confirmed)
        throw new Error("domain addition plan changed");
      if (!live.unchanged) atomicWrite(projectionPath, live.projection);
    });
    const saved = storedProjection(resolveMemoryObservationProjection({ workspace, workspaceId, expectedPluginDigest: bundle.digest }));
    if (JSON.stringify(saved) !== JSON.stringify(live.projection)) throw new Error("projection read-back mismatch");
    console.log(JSON.stringify({ schema: "engram.memory-observation-activation.v1", status: "enabled-batch-canary",
      workspaceId, projectionPath, planDigest: confirmed, unchanged: live.unchanged, readBack: true }, null, 2));
  });
  process.exit(0);
}

const topicNames = typeof options["topic-domains"] === "string" ? String(options["topic-domains"]).split(",").map(s => s.trim()) : null;
const groupNames = typeof options["group-domains"] === "string" ? String(options["group-domains"]).split(",").map(s => s.trim()) : null;
if (topicNames && groupNames) throw new Error("choose topic-domains or group-domains, not both");
const topicBindings = groupNames ? configuredGroupDirectBindings(configuredTopicRoutes(), workspace, workspaceId, groupNames)
  : topicNames ? configuredTopicBindings(configuredTopicRoutes(), workspace, workspaceId, topicNames) : null;
if (topicBindings && workspaceId === "main") throw new Error("main topics require additive ensureTopicDomainRuntime; family replacement is forbidden");
if (topicBindings && (!batchCommand || options["session-key"] || options["scope-id"])) throw new Error("topic domains require batch mode without session-key/scope-id overrides");
const peerKeys = typeof options["peer-session-keys"] === "string" ? String(options["peer-session-keys"]).split(",").map(key => key.trim()).sort() : null;
if (peerKeys && (!batchCommand || topicBindings || options["session-key"] || options["scope-id"]
  || peerKeys.length > 20 || new Set(peerKeys).size !== peerKeys.length)) {
  throw new Error("--peer-session-keys requires distinct exact DM keys and batch mode without other scope options");
}
const peerBindings = peerKeys?.map(key => configuredPeerBinding(workspace, workspaceId, key)) ?? null;
if (peerBindings) {
  assertPeerDomains(workspace, workspaceId, peerBindings);
  assertPeerHostRoutes(configuredPersonalRoutes(), workspace, workspaceId, peerBindings);
}
const sessionDomains = options["session-domains"];
if (sessionDomains !== undefined && (typeof sessionDomains !== "string" || !batchCommand || peerBindings || topicBindings
  || options["scope-id"] || options["session-key"])) {
  throw new Error("--session-domains requires batch mode without other scope options");
}
const projectDomains = typeof sessionDomains === "string" ? sessionDomains.split(",").map(name => name.trim()).sort() : null;
const project = projectDomains ? projectSessionIndex(workspace, workspaceId, projectDomains) : null;
const projectBindings = project?.bindings ?? null;
const profileKeys = project ? [...project.profiles.values()].flatMap(profile => profile.keys) : [];
const projectCollections = projectBindings && new Map(projectBindings.map(b => [b.scopeId, b]));
if (projectDomains && project && projectCollections && projectCollections.size + project.profiles.size !== projectDomains.length) {
  throw new Error("each selected domain needs a session or an active session route for QMD preflight");
}
if (projectDomains && ["execution-profiles.json", "model-transition.json"].some(file => existsSync(join(dirname(projectionPath), file)))) {
  throw new Error("project domains require a dedicated Worker without static execution profiles or model transitions");
}
const exactBindings = projectBindings ?? peerBindings ?? topicBindings;
const sessionKey = exactBindings ? exactBindings.map(b => b.runtimeSessionKey).join(",") : required(options, "session-key");
if (!project && !sessionKey.startsWith("agent:")) throw new Error("--session-key must be a full canonical agent session key");
const personalBinding = !exactBindings && !sessionKey.startsWith("agent:main:")
  ? personalBatchBinding(configuredPersonalRoutes(), workspace, workspaceId, sessionKey) : null;
if (personalBinding && !batchCommand) throw new Error("non-main personal activation requires the batch evaluator");
if (sessionKey.includes("*") && sessionKey !== "agent:main:*") {
  throw new Error("the only supported family selector is agent:main:*");
}
const scopeId = projectBindings ? `workspace:${workspaceId}:domains` : peerBindings ? `workspace:${workspaceId}:peers` : topicBindings ? `workspace:${workspaceId}:topics` : required(options, "scope-id");
if (personalBinding && scopeId !== personalBinding.scopeId) throw new Error("personal scope must match the configured direct peer");
const approvedBy = required(options, "approved-by");
const approvedAt = required(options, "approved-at");
if (!Number.isFinite(Date.parse(approvedAt))) throw new Error("--approved-at must be an ISO instant");
const effectiveAfter = typeof options["effective-after"] === "string"
  ? String(options["effective-after"]).trim()
  : approvedAt;
if (!Number.isFinite(Date.parse(effectiveAfter))) throw new Error("--effective-after must be an ISO instant");
if (Date.parse(effectiveAfter) < Date.parse(approvedAt)) throw new Error("--effective-after cannot precede --approved-at");
const inferenceModel = inferenceModelOption(options);
const projection: MemoryObservationProjectionV1 = {
  schema: MEMORY_OBSERVATION_PROJECTION_SCHEMA,
  workspaceId,
  enabled: true,
  mode: "shadow",
  ...(projectDomains && { sessionDomains: projectDomains }),
  bindings: projectDomains ? [] : exactBindings ?? (personalBinding ? [personalBinding] : [{
    runtimeSessionKey: sessionKey,
    scopeClass: "self",
    scopeId,
    requireOwner: true,
    allowedChannels: sessionKey === "agent:main:*" ? ["telegram", "openclaw"] : ["telegram"],
  }]),
  pluginDigest: bundle.digest,
  inference: {
    provider: inferenceModel.split("/", 1)[0]!,
    model: inferenceModel,
    evaluateAfter: new Date(effectiveAfter).toISOString(),
  },
  limits: {
    evidenceTtlHours: integer(options, "evidence-ttl-hours", 72, 1, 72),
    maxJobs: integer(options, "max-jobs", 1_000, 1, 100_000),
    maxBytes: integer(options, "max-bytes", 67_108_864, 1_024, 1_073_741_824),
    maxQueueAgeHours: integer(options, "max-queue-age-hours", 168, 1, 720),
    maxAttempts: integer(options, "max-attempts", 2, 1, 5),
    claimTtlSeconds: integer(options, "claim-ttl-seconds", 300, 1, 3_600),
    maxInferenceCalls: integer(options, "max-inference-calls", 0, 0, 1) as 0 | 1,
  },
  approvedBy,
  approvedAt: new Date(approvedAt).toISOString(),
};

if (batchCommand) {
  const schedulerId = required(options, "scheduler-id");
  const sourceKeys = projectBindings ? [...projectBindings.map(binding => binding.runtimeSessionKey), ...profileKeys] : peerKeys ?? [sessionKey];
  const sourcePolicyDigest = latestSourcePolicyDigest(workspace, sourceKeys);
  if (existsSync(projectionPath)) {
    const current = json(projectionPath);
    if (current?.bindings?.length === 1
      && current.bindings[0]?.runtimeSessionKey === sessionKey
      && typeof current?.inference?.evaluateAfter === "string"
      && Number.isFinite(Date.parse(current.inference.evaluateAfter))) {
      projection.inference.evaluateAfter = new Date(current.inference.evaluateAfter).toISOString();
    }
  }
  const batch = {
    sourcePolicyDigest,
    inactivityGapSeconds: integer(options, "batch-inactivity-gap-seconds", 300, 1, 3_600),
    maxTurns: integer(options, "batch-max-turns", 8, 2, 100),
    maxEvidenceBytes: integer(options, "batch-max-evidence-bytes", 262_144, 1_024, 1_073_741_824),
    maxAgeSeconds: integer(options, "batch-max-age-seconds", 900, 1, 86_400),
    maxInferenceCallsPerRun: 1 as const,
    schedulerId,
  };
  if (batch.maxAgeSeconds < batch.inactivityGapSeconds) {
    throw new Error("--batch-max-age-seconds cannot be below --batch-inactivity-gap-seconds");
  }
  projection.schema = projectBindings ? PROJECT_SESSIONS_SCHEMA : peerBindings ? PEER_PROJECTION_SCHEMA : groupNames ? MEMORY_OBSERVATION_PROJECTION_SCHEMA_V5 : topicBindings ? MEMORY_OBSERVATION_PROJECTION_SCHEMA_V4 : sessionKey === "agent:main:*"
    ? MEMORY_OBSERVATION_PROJECTION_SCHEMA_V3
    : MEMORY_OBSERVATION_PROJECTION_SCHEMA_V2;
  projection.evaluation = {
    mode: "batch-cron",
    policyDigest: deriveBatchEvaluationPolicyDigest({
      workspaceId,
      sessionKey: projectDomains ? `domains:${projectDomains.join(",")}` : sessionKey,
      scopeId,
      model: inferenceModel,
      pluginDigest: bundle.digest,
      batch,
    }),
    batch,
  };
}

if (canaryCommand) {
  if (projection.limits.maxInferenceCalls !== 1) throw new Error("daily-note canary requires --max-inference-calls 1");
  const timezone = typeof options["daily-note-timezone"] === "string"
    ? String(options["daily-note-timezone"]).trim()
    : "Europe/Moscow";
  try { new Intl.DateTimeFormat("sv-SE", { timeZone: timezone }).format(new Date()); }
  catch { throw new Error("--daily-note-timezone must be a valid IANA timezone"); }
  projection.mode = "canary";
  projection.consumers = {
    dailyNote: {
      mode: "canary",
      applyAfter: new Date(effectiveAfter).toISOString(),
      timezone,
      allowedObservationClasses: ownershipCommand
        ? ["episodic.event", "episodic.decision"]
        : ["episodic.event"],
      maxAppliesPerWake: 1,
    },
  };
  if (ownershipCommand) {
    projection.captureOwnership = {
      owner: "observer",
      effectiveAfter: new Date(effectiveAfter).toISOString(),
      foregroundDailyNoteCapture: "disabled",
    };
  }
}

const qmdCollection = typeof options["qmd-collection"] === "string" ? String(options["qmd-collection"]).trim() : "";
const qmdManifestPath = typeof options["qmd-manifest"] === "string" ? String(options["qmd-manifest"]).trim() : "";
if (canaryCommand && (exactBindings || sessionKey.endsWith(":*")) && !qmdManifestPath) {
  throw new Error("family canary requires --qmd-manifest for exact-session QMD coverage");
}
if (canaryCommand && (qmdCollection || qmdManifestPath)) {
  const context = resolveQmdContext({ value: workspace, source: "explicit" });
  if (exactBindings || sessionKey.endsWith(":*")) {
    if (qmdCollection || !qmdManifestPath) throw new Error("family canary QMD handoff requires only --qmd-manifest");
    projection.consumers!.dailyNote.qmdBinding = defineCanaryQmdRuntimeResolver({
      workspace,
      workspaceId,
      manifestPath: qmdManifestPath,
      context,
    });
    if (project) for (const domainName of project.profiles.keys()) {
      preflightProfileCollection({ workspace, workspaceId, domainName,
        resolver: projection.consumers!.dailyNote.qmdBinding, context });
    }
    const qmdBindings = projectCollections?.values() ?? exactBindings;
    if (qmdBindings) for (const binding of qmdBindings) {
      resolveCanaryQmdRuntimeBinding({ workspace, runtimeSessionKey: binding.runtimeSessionKey,
        timezone: projection.consumers!.dailyNote.timezone, destinationAt: effectiveAfter,
        resolver: projection.consumers!.dailyNote.qmdBinding as any, context });
    }
  } else {
    if (!qmdCollection || !qmdManifestPath) throw new Error("--qmd-collection and --qmd-manifest must be paired for an exact canary");
    const manifest = json(qmdManifestPath);
    const binding = preflightCanaryQmdBinding({
      workspace,
      runtimeSessionKey: sessionKey,
      qmdCollection,
      timezone: projection.consumers!.dailyNote.timezone,
      applyAfter: projection.consumers!.dailyNote.applyAfter,
      manifest,
      context,
    });
    projection.consumers!.dailyNote.qmdBinding = { collection: binding.collection };
  }
}

if (command === "plan" || command === "plan-canary" || command === "plan-ownership" || command === "plan-batch-canary") {
  console.log(JSON.stringify({
    schema: "engram.memory-observation-plan.v1",
    status: batchCommand ? "planned-batch-canary" : ownershipCommand ? "planned-ownership" : canaryCommand ? "planned-canary" : "planned",
    mutatesRuntime: false,
    projectionPath,
    pluginDigest: bundle.digest,
    projection,
    ...(projectBindings && { exactBindingCount: projectBindings.length + profileKeys.length }),
    hostBoundary: hostInferenceBoundary(projection),
  }, null, 2));
  process.exit(0);
}

const plugin = checkActivation(projection);
const currentProjection = existsSync(projectionPath) ? json(projectionPath) : null;
if (currentProjection) {
  const current = currentProjection;
  const sameAuthority = current.workspaceId === projection.workspaceId
    && (projectDomains || current.schema === PROJECT_SESSIONS_SCHEMA
      ? current.schema === projection.schema && JSON.stringify(current.sessionDomains) === JSON.stringify(projectDomains)
      : JSON.stringify(current.bindings) === JSON.stringify(projection.bindings));
  const explicitlyDisabled = current.workspaceId === projection.workspaceId
    && current.enabled === false
    && typeof current.disabledBy === "string"
    && typeof current.disabledAt === "string"
    && Number.isFinite(Date.parse(current.disabledAt));
  if (!sameAuthority && !explicitlyDisabled) {
    throw new Error("existing projection has different authority; disable and review it before replacement");
  }
}
if (currentProjection && JSON.stringify(currentProjection) !== JSON.stringify(projection)) {
  assertModelTransitionRetirable(workspace, currentProjection);
}
const qualityRolloutPath = join(workspace, "memory-state", "memory-observation", "quality-rollout.json");
let reboundQualityRollout: ReturnType<typeof rebindQualityRollout> | null = null;
if (batchCommand && currentProjection && existsSync(qualityRolloutPath)) {
  reboundQualityRollout = rebindQualityRollout(
    json(qualityRolloutPath),
    {
      workspaceId: currentProjection.workspaceId,
      pluginDigest: currentProjection.pluginDigest,
      baseEvaluationPolicyDigest: currentProjection.evaluation?.policyDigest,
      sourcePolicyDigest: currentProjection.evaluation?.batch?.sourcePolicyDigest,
      applyAfter: currentProjection.consumers?.dailyNote?.applyAfter,
    },
    {
      workspaceId: projection.workspaceId,
      pluginDigest: projection.pluginDigest,
      baseEvaluationPolicyDigest: projection.evaluation!.policyDigest,
      sourcePolicyDigest: projection.evaluation!.batch!.sourcePolicyDigest,
      applyAfter: projection.consumers!.dailyNote.applyAfter,
    },
    qualityTransitionInventory(workspace).inventoryDigest,
    new Date().toISOString(),
  );
}
const publish = () => {
  atomicWrite(projectionPath, projection);
  if (reboundQualityRollout) {
    atomicWrite(qualityRolloutPath, reboundQualityRollout);
    if (JSON.stringify(json(qualityRolloutPath)) !== JSON.stringify(reboundQualityRollout)) throw new Error("quality rollout read-back mismatch");
  }
};
mkdirSync(dirname(projectionPath), { recursive: true, mode: 0o700 });
withDailyNoteLock(projectionPath, () => {
  if (currentProjection) publishAfterModelTransitionDrain(workspace, currentProjection, projection, publish);
  else if (!existsSync(projectionPath)) publish();
  else throw new Error("projection changed before activation");
});
const readBack = json(projectionPath);
if (JSON.stringify(readBack) !== JSON.stringify(projection)) throw new Error("projection read-back mismatch");
if (projectDomains) resolveMemoryObservationProjection({ workspace, workspaceId, expectedPluginDigest: bundle.digest });
console.log(JSON.stringify({
  schema: "engram.memory-observation-activation.v1",
  status: batchCommand ? "enabled-batch-canary" : ownershipCommand ? "enabled-ownership" : canaryCommand ? "enabled-canary" : "enabled-shadow",
  workspaceId,
  projectionPath,
  pluginDigest: bundle.digest,
  plugin,
  qualityRolloutRebound: Boolean(reboundQualityRollout),
  readBack: true,
}, null, 2));
