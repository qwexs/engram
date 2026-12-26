import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { extendModelTransitionForMainTopics } from "./memory-observation/model-transition.ts";
import { assertModelTransitionRetirable, publishAfterModelTransitionDrain } from "./memory-observation/model-transition-retirement.ts";
import { readExecutionProfiles } from "./memory-observation/execution-profiles.ts";
import { readModelTransition } from "./memory-observation/model-transition.ts";
import { publishTopicProfileExtension, resumeTopicProfileExtension } from "./memory-observation/topic-profile-extension.ts";
import { auditQmdGlobalRegistry, type QmdGlobalRegistry } from "./qmd/global-registry.ts";
import { sdkRoute } from "./qmd/upstream-route.ts";
import { resolveQmdContext } from "./qmd/context.ts";
import { markWorkspaceQmdDirty } from "./qmd/maintenance-integration.ts";
import {
  defineCanaryQmdRuntimeResolver,
  resolveCanaryQmdRuntimeBinding,
} from "./memory-observation/qmd-binding-preflight.ts";
import {
  validMainFamilyBinding,
  memoryObservationProjectionPath,
  resolveMemoryObservationProjection,
  type MemoryObservationProjectionV1,
} from "./memory-observation/projection.ts";
import {
  assertTopicDomainRegistry,
  assertTopicHostRoutes,
  configuredTopicBindings,
} from "./memory-observation/topic-bindings.ts";

type Json = Record<string, any>;
type GatewayResult = Json;

export type TopicDomainRuntimeOptions = {
  workspace: string;
  domain: string;
  chatId: string;
  topicId: string;
  registerCollection: (input: { workspace: string; collection: string; path: string; mask: string }) => Promise<{ ok: boolean; stderr?: string; exitCode?: number }>;
  gatewayCall?: (method: string, params: Json) => Promise<GatewayResult>;
  restartGateway?: () => Promise<void>;
  globalManifestPath?: string;
  markDirty?: typeof markWorkspaceQmdDirty;
  approvedBy?: string;
};

export type TopicDomainRuntimeResult = {
  status: "active" | "already-active";
  workspaceId: string;
  domain: string;
  runtimeSessionKey: string;
  collections: [string, string];
  hostRouteChanged: boolean;
  gatewayRestarted: boolean;
  projectionPath: string;
  qmdManifestPath: string;
  qmdDirty: string;
};

function readJson(path: string): Json {
  return JSON.parse(readFileSync(path, "utf8"));
}

function body(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function atomicWrite(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const next = body(value);
  if (existsSync(path) && readFileSync(path, "utf8") === next) return;
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, next, { mode: 0o600 });
  renameSync(temp, path);
  if (readFileSync(path, "utf8") !== next) throw new Error(`read-back failed: ${path}`);
}

function union(left: string[] = [], right: string[] = []): string[] {
  return [...new Set([...left, ...right])].sort();
}

function sameTopic(left: unknown, right: { chatId: string; topicId: string }): boolean {
  const value = left as { chatId?: unknown; topicId?: unknown } | null;
  return String(value?.chatId) === right.chatId && String(value?.topicId) === right.topicId;
}

function gatewayCli(method: string, params: Json): GatewayResult {
  const result = Bun.spawnSync([
    "openclaw", "gateway", "call", method, "--json", "--params", JSON.stringify(params), "--timeout", "30000",
  ], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) {
    throw new Error(`OpenClaw ${method} failed: ${result.stderr.toString().trim() || `exit ${result.exitCode}`}`);
  }
  try { return JSON.parse(result.stdout.toString()); }
  catch { throw new Error(`OpenClaw ${method} returned invalid JSON`); }
}

async function defaultGatewayCall(method: string, params: Json): Promise<GatewayResult> {
  return gatewayCli(method, params);
}

async function defaultRestartGateway(): Promise<void> {
  const result = Bun.spawnSync(["openclaw", "gateway", "restart"], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) {
    throw new Error(`OpenClaw gateway restart failed: ${result.stderr.toString().trim() || `exit ${result.exitCode}`}`);
  }
}

function hostRoute(config: Json, chatId: string, topicId: string): Json | undefined {
  return config?.channels?.telegram?.groups?.[chatId]?.topics?.[topicId];
}

function assertWorkspaceHost(config: Json, workspace: string, workspaceId: string): void {
  const entries = config?.agents?.entries;
  const agent = Array.isArray(entries)
    ? entries.find((entry: Json) => entry?.id === workspaceId)
    : entries?.[workspaceId];
  if (!agent?.workspace || resolve(agent.workspace) !== resolve(workspace)) {
    throw new Error("OpenClaw agent/workspace binding is missing or changed");
  }
}

async function ensureHostRoute(input: {
  workspace: string;
  workspaceId: string;
  chatId: string;
  topicId: string;
  gatewayCall: (method: string, params: Json) => Promise<GatewayResult>;
  restartGateway: () => Promise<void>;
}): Promise<{ config: Json; changed: boolean; restarted: boolean }> {
  const first = await input.gatewayCall("config.get", {});
  const firstConfig = first.config;
  if (!firstConfig || typeof first.hash !== "string") throw new Error("OpenClaw config.get read-back is incomplete");
  assertWorkspaceHost(firstConfig, input.workspace, input.workspaceId);
  const current = hostRoute(firstConfig, input.chatId, input.topicId);
  if (current?.enabled === true && current?.agentId === input.workspaceId) {
    return { config: firstConfig, changed: false, restarted: false };
  }
  if (current && current.agentId && current.agentId !== input.workspaceId) {
    throw new Error(`Telegram topic route already belongs to agent ${current.agentId}`);
  }
  const patch = {
    channels: { telegram: { groups: { [input.chatId]: { topics: {
      [input.topicId]: { enabled: true, agentId: input.workspaceId },
    } } } } },
  };
  const applied = await input.gatewayCall("config.patch", { baseHash: first.hash, patch });
  if (applied?.ok !== true) throw new Error("OpenClaw config.patch did not confirm success");
  let restarted = false;
  if (applied.restartRequired === true) {
    await input.restartGateway();
    restarted = true;
  }
  let readBack: GatewayResult | null = null;
  let lastError: unknown = null;
  for (let attempt = 0; attempt < (restarted ? 20 : 1); attempt += 1) {
    try {
      readBack = await input.gatewayCall("config.get", {});
      if (readBack?.config) break;
    } catch (error) { lastError = error; }
    if (restarted) await Bun.sleep(500);
  }
  if (!readBack) throw lastError instanceof Error ? lastError : new Error("OpenClaw config.get after restart failed");
  if (!readBack.config) throw new Error("OpenClaw config.get after patch is incomplete");
  assertWorkspaceHost(readBack.config, input.workspace, input.workspaceId);
  const route = hostRoute(readBack.config, input.chatId, input.topicId);
  if (route?.enabled !== true || route?.agentId !== input.workspaceId) {
    throw new Error("OpenClaw topic route read-back failed");
  }
  return { config: readBack.config, changed: true, restarted };
}

function manifestRegistry(manifest: Json): QmdGlobalRegistry {
  const registry = manifest?.registry;
  const audit = auditQmdGlobalRegistry(registry);
  if (!audit.ok) throw new Error(`QMD registry is invalid: ${audit.findings.filter((item) => item.severity === "error").map((item) => item.code).join(",")}`);
  return registry;
}

function locateGlobalManifest(workspace: string, config: Json, workerManifest: Json, explicit?: string): string {
  const configured = explicit || config?.qmd?.globalManifest;
  if (typeof configured === "string" && configured.trim()) {
    const path = resolve(configured);
    if (!existsSync(path)) throw new Error(`QMD global manifest is missing: ${path}`);
    return path;
  }
  const registry = manifestRegistry(workerManifest);
  const main = registry.workspaces.find((entry) => entry.id === "main");
  const candidate = main ? join(main.path, "ops", "qmd-global-migration", "migration.json") : "";
  if (!candidate || !existsSync(candidate)) {
    throw new Error(`QMD global manifest is not configured for ${workspace}`);
  }
  return resolve(candidate);
}

function ancestorsOf(registry: QmdGlobalRegistry, workspaceId: string): Set<string> {
  const byId = new Map(registry.workspaces.map((entry) => [entry.id, entry]));
  const result = new Set<string>();
  const pending = [...(byId.get(workspaceId)?.parents ?? [])];
  while (pending.length) {
    const id = pending.pop()!;
    if (result.has(id)) continue;
    result.add(id);
    pending.push(...(byId.get(id)?.parents ?? []));
  }
  return result;
}

function addCollection(registry: QmdGlobalRegistry, collection: { name: string; path: string; owner: string; mask: string }): void {
  const matches = registry.collections.filter((entry) => entry.name === collection.name || resolve(entry.path) === resolve(collection.path));
  if (matches.length > 1 || (matches.length === 1 && (
    matches[0].name !== collection.name || matches[0].owner !== collection.owner ||
    matches[0].path !== collection.path || matches[0].mask !== collection.mask
  ))) {
    throw new Error(`QMD collection collision: ${collection.name}`);
  }
  if (!matches.length) registry.collections.push(collection);
}

function updateMetaDomains(workspacePath: string, collections: string[]): Array<{ path: string; value: Json }> {
  const registryPath = join(workspacePath, "memory", "domains", "registry.json");
  if (!existsSync(registryPath)) return [];
  const registry = readJson(registryPath);
  let changed = false;
  for (const entry of Object.values<Json>(registry.domains ?? {})) {
    if ((entry.type !== "meta-domain" && entry.metaDomain !== true) || entry.archived === true || entry.enabled === false) continue;
    const next = union(entry.qmdCollections ?? [], collections);
    if (JSON.stringify(next) !== JSON.stringify(entry.qmdCollections ?? [])) {
      entry.qmdCollections = next;
      changed = true;
    }
  }
  if (!changed) return [];
  const changes = [{ path: registryPath, value: registry }];
  const configPath = join(workspacePath, "engram.json");
  if (existsSync(configPath)) {
    const config = readJson(configPath);
    for (const [name, entry] of Object.entries<Json>(registry.domains ?? {})) {
      if (config.domains?.[name] && Array.isArray(entry.qmdCollections)) {
        config.domains[name].qmdCollections = entry.qmdCollections;
      }
    }
    changes.push({ path: configPath, value: config });
  }
  return changes;
}

function snapshotName(workerManifestPath: string, manifest: Json): string {
  const digest = createHash("sha256").update(body(manifest)).digest("hex").slice(0, 16);
  return join(dirname(workerManifestPath), `qmd-manifest.${digest}.json`);
}

function activeAlready(projection: MemoryObservationProjectionV1, domain: string, chatId: string, topicId: string): boolean {
  return projection.bindings.some((binding) => binding.topicDomain?.domain === domain
    && binding.topicDomain.chatId === chatId && binding.topicDomain.topicId === topicId);
}

export function hasActiveTopicMemoryWorker(workspace: string): boolean {
  const path = memoryObservationProjectionPath(workspace);
  if (!existsSync(path)) return false;
  try {
    const projection = readJson(path);
    return projection.enabled === true
      && ["engram.memory-observation-rollout.v4", "engram.memory-observation-rollout.v5", "engram.memory-observation-rollout.v6"].includes(projection.schema)
      || projection.enabled === true && projection.workspaceId === "main" && projection.schema === "engram.memory-observation-rollout.v3";
  } catch { return false; }
}

/** Refuse to strand queued family work when changing an existing session's scope. */
function assertMainTopicTransferIdle(workspace: string, runtimeSessionKey: string): void {
  const root = join(workspace, "memory-state/memory-observation/v1");
  const rows = (directory: string): Json[] => existsSync(join(root, directory))
    ? readdirSync(join(root, directory)).filter(n => n.endsWith(".json")).map(n => readJson(join(root, directory, n))) : [];
  const prior = (scope: any) => scope?.runtimeSessionKey === runtimeSessionKey && scope.scopeClass === "self" && scope.scopeId === "workspace:main";
  const queued = new Map(rows("queues/evaluator").map(q => [q.traceId, q]));
  if (rows("envelopes").some(e => prior(e.scope) && queued.get(e.traceId)?.status !== "terminal")) {
    throw new Error("main topic has pending family evaluator work; drain the existing worker before transfer");
  }
  const daily = new Map(rows("consumers/daily-note/queue").map(q => [q.observationId, q]));
  if ([...rows("observations/batch"), ...rows("observations/typed")]
    .some(o => prior(o.scope) && daily.has(o.observationId) && daily.get(o.observationId)?.status !== "terminal")) {
    throw new Error("main topic has pending family daily work; drain the existing worker before transfer");
  }
}

export async function ensureTopicDomainRuntime(options: TopicDomainRuntimeOptions): Promise<TopicDomainRuntimeResult> {
  const workspace = resolve(options.workspace);
  resumeTopicProfileExtension(workspace);
  const configPath = join(workspace, "engram.json");
  const config = readJson(configPath);
  const workspaceId = String(config.workspace?.id || config.agent || "").replace(/^agent-/, "");
  if (!workspaceId) throw new Error("topic-domain runtime requires an existing workspace");
  const mainTopics = workspaceId === "main";
  const topic = { chatId: String(options.chatId), topicId: String(options.topicId) };
  const domainRegistry = readJson(join(workspace, "memory", "domains", "registry.json"));
  const entry = domainRegistry.domains?.[options.domain];
  if (!entry || !sameTopic(entry.topic, topic) || !["topic-thread", "meta-domain"].includes(entry.type)) {
    throw new Error("topic domain registry entry is missing or changed");
  }
  const projection = resolveMemoryObservationProjection({ workspace, workspaceId });
  const profiles = readExecutionProfiles(workspace, projection);
  if (profiles && !activeAlready(projection, options.domain, topic.chatId, topic.topicId) && !options.approvedBy?.trim()) throw Error("PROFILE_TOPIC_OPERATOR_REQUIRED");
  if (!(mainTopics ? ["engram.memory-observation-rollout.v3", "engram.memory-observation-rollout.v6"].includes(projection.schema) : projection.schema === "engram.memory-observation-rollout.v4")) {
    throw new Error(projection.schema === "engram.memory-observation-rollout.v5"
      ? "group-direct workspace does not support Telegram topics"
      : "workspace is not connected to the topic Memory Worker fleet");
  }
  if (mainTopics && projection.bindings.filter(validMainFamilyBinding).length !== 1) throw new Error("main topics require the existing owner-only main family");
  if (projection.bindings.length >= 20 && !activeAlready(projection, options.domain, topic.chatId, topic.topicId)) {
    throw new Error("workspace already has the maximum 20 Memory Worker bindings");
  }
  const qmdBinding = projection.consumers?.dailyNote.qmdBinding;
  if (!qmdBinding || !("resolver" in qmdBinding) || qmdBinding.resolver !== "exact-session-registry") {
    throw new Error("Memory Worker projection has no exact-session QMD resolver");
  }
  const workerManifest = readJson(qmdBinding.manifestPath);
  const globalManifestPath = locateGlobalManifest(workspace, config, workerManifest, options.globalManifestPath);
  const globalManifest = readJson(globalManifestPath);
  const registry = manifestRegistry(globalManifest);
  const owner = registry.workspaces.find((item) => item.id === workspaceId && resolve(item.path) === workspace);
  if (!owner) throw new Error("workspace is missing from the QMD global registry");
  // Profile-backed additive authority preserves historical work and lineage.
  // Legacy provisioning still requires a verified transition drain.
  if (profiles) readModelTransition(workspace, projection);
  else if (!mainTopics) assertModelTransitionRetirable(workspace, projection);

  const gatewayCall = options.gatewayCall ?? defaultGatewayCall;
  const restartGateway = options.restartGateway ?? defaultRestartGateway;
  const host = await ensureHostRoute({ workspace, workspaceId, ...topic, gatewayCall, restartGateway });

  const lockPath = `${globalManifestPath}.project-provision.lock`;
  const lock = openSync(lockPath, "wx", 0o600);
  try {
    const currentProjection = resolveMemoryObservationProjection({ workspace, workspaceId });
    if (!(mainTopics ? ["engram.memory-observation-rollout.v3", "engram.memory-observation-rollout.v6"].includes(currentProjection.schema) : currentProjection.schema === "engram.memory-observation-rollout.v4")) {
      throw new Error("topic Memory Worker projection changed during setup");
    }
    if (currentProjection.bindings.length >= 20 && !activeAlready(currentProjection, options.domain, topic.chatId, topic.topicId)) {
      throw new Error("workspace already has the maximum 20 Memory Worker bindings");
    }
    const currentQmdBinding = currentProjection.consumers?.dailyNote.qmdBinding;
    if (!currentQmdBinding || !("resolver" in currentQmdBinding) || currentQmdBinding.resolver !== "exact-session-registry") {
      throw new Error("Memory Worker exact-session QMD resolver changed during setup");
    }
    const freshGlobalManifest = readJson(globalManifestPath);
    const freshRegistry = manifestRegistry(freshGlobalManifest);
    const freshOwner = freshRegistry.workspaces.find((item) => item.id === workspaceId && resolve(item.path) === workspace);
    if (!freshOwner) throw new Error("workspace changed in the QMD global registry");

    const sessionKey = `telegram-group--${topic.chatId.replace(/^-/, "")}-topic-${topic.topicId}`;
    const runtimeSessionKey = `agent:${workspaceId}:telegram:group:${topic.chatId}:topic:${topic.topicId}`;
    if (mainTopics && !activeAlready(currentProjection, options.domain, topic.chatId, topic.topicId)) assertMainTopicTransferIdle(workspace, runtimeSessionKey);
    const sessionPath = join(workspace, "memory", `agent-${workspaceId}`, sessionKey);
    mkdirSync(sessionPath, { recursive: true });
    const domainCollection = `domain-${options.domain}`;
    const memoryCollection = `topic-memory-${options.domain}`;
    const collections: [string, string] = [domainCollection, memoryCollection];
    const domainPath = join(workspace, "memory", "domains", options.domain);
    addCollection(freshRegistry, { name: domainCollection, path: domainPath, owner: workspaceId, mask: "**/*.md" });
    addCollection(freshRegistry, { name: memoryCollection, path: sessionPath, owner: workspaceId, mask: "*.md" });
    freshOwner.readableCollections = union(freshOwner.readableCollections, collections);
    const ancestors = ancestorsOf(freshRegistry, workspaceId);
    for (const item of freshRegistry.workspaces) {
      if (ancestors.has(item.id)) item.readableCollections = union(item.readableCollections, collections);
    }
    const audit = auditQmdGlobalRegistry(freshRegistry);
    if (!audit.ok) throw new Error(`QMD registry update is invalid: ${audit.findings.filter((item) => item.severity === "error").map((item) => item.code).join(",")}`);

    const indexContext = resolveQmdContext({value:workspace,source:"explicit"});
    if (sdkRoute(indexContext)) {
      const {planQmdGlobalProvisioning, applyQmdGlobalProvisioning} = await import("./qmd/global-provisioning.ts");
      const manifest = freshGlobalManifest as import("./qmd/global-migration.ts").QmdGlobalMigrationManifest;
      if (manifest.indexPath !== indexContext.physicalIndex.path || indexContext.selector.kind !== "named"
          || manifest.registry.index.name !== indexContext.selector.name) throw new Error("Topic SDK index mismatch");
      const plan = planQmdGlobalProvisioning(manifest);
      if (plan.actions.some(a => a.status === "add" && !collections.includes(a.name)))
        throw new Error("Topic provisioning would add unrelated collections");
      if (plan.summary.add) {
        const backup = join(dirname(plan.indexPath), "topic-provision-" + randomUUID());
        await applyQmdGlobalProvisioning(manifest, backup, plan.index);
        console.log("QMD provisioning backup: " + backup);
      }
    } else for (const item of [
      { collection: domainCollection, path: domainPath, mask: "**/*.md" },
      { collection: memoryCollection, path: sessionPath, mask: "*.md" },
    ]) {
      const result = await options.registerCollection({ workspace, ...item });
      if (!result.ok) throw new Error(`QMD collection registration failed (${item.collection}): ${result.stderr?.trim() || result.exitCode || "unknown error"}`);
    }

    const nextConfig = structuredClone(config);
    nextConfig.qmd.collections = union(nextConfig.qmd.collections ?? [], collections);
    if (!nextConfig.qmd.globalManifest) nextConfig.qmd.globalManifest = globalManifestPath;
    const localMetaChanges = updateMetaDomains(workspace, collections);
    const localConfigChange = localMetaChanges.find((change) => change.path === configPath);
    if (localConfigChange?.value?.domains) nextConfig.domains = localConfigChange.value.domains;
    const upperMetaChanges = [...ancestors]
      .map((id) => freshRegistry.workspaces.find((item) => item.id === id))
      .filter(Boolean)
      .flatMap((item) => updateMetaDomains(item!.path, collections));

    const nextWorkerManifest = structuredClone(freshGlobalManifest);
    const nextWorkerManifestPath = snapshotName(currentQmdBinding.manifestPath, nextWorkerManifest);
    atomicWrite(globalManifestPath, freshGlobalManifest);
    atomicWrite(configPath, nextConfig);
    for (const change of [...localMetaChanges.filter((item) => item.path !== configPath), ...upperMetaChanges]) atomicWrite(change.path, change.value);
    atomicWrite(nextWorkerManifestPath, nextWorkerManifest);

    const context = resolveQmdContext({ value: workspace, source: "explicit" });
    const nextResolver = defineCanaryQmdRuntimeResolver({
      workspace,
      workspaceId,
      manifestPath: nextWorkerManifestPath,
      context,
    });
    const newBinding = configuredTopicBindings(host.config, workspace, workspaceId, [options.domain])[0]!;
    const existing = currentProjection.bindings.filter((binding) => binding.runtimeSessionKey !== runtimeSessionKey);
    const nextProjection: MemoryObservationProjectionV1 = {
      ...currentProjection,
      schema: mainTopics ? "engram.memory-observation-rollout.v6" : "engram.memory-observation-rollout.v4",
      bindings: [...existing, newBinding].sort((left, right) => left.runtimeSessionKey.localeCompare(right.runtimeSessionKey)),
      consumers: {
        ...currentProjection.consumers!,
        dailyNote: { ...currentProjection.consumers!.dailyNote, qmdBinding: nextResolver },
      },
    };
    const wasActive = activeAlready(currentProjection, options.domain, topic.chatId, topic.topicId)
      && JSON.stringify(currentQmdBinding) === JSON.stringify(nextResolver);
    // Do not reset the family epoch or overwrite pending model/quality lineage.
    if (profiles) {
      publishTopicProfileExtension(workspace,currentProjection,nextProjection,options.approvedBy ?? profiles.approvedBy);
    } else if (mainTopics) {
      const transition = extendModelTransitionForMainTopics(workspace, currentProjection, nextProjection);
      if (transition) atomicWrite(join(workspace, "memory-state/memory-observation/model-transition.json"), transition);
      atomicWrite(memoryObservationProjectionPath(workspace), nextProjection);
    } else {
      publishAfterModelTransitionDrain(workspace, currentProjection, nextProjection,
        () => atomicWrite(memoryObservationProjectionPath(workspace), nextProjection));
    }

    const readBack = resolveMemoryObservationProjection({ workspace, workspaceId, expectedPluginDigest: currentProjection.pluginDigest });
    assertTopicDomainRegistry(workspace, workspaceId, readBack.bindings.filter(b => b.topicDomain));
    assertTopicHostRoutes(host.config, workspace, workspaceId, readBack.bindings.filter(b => b.topicDomain));
    for (const binding of readBack.bindings.filter(b => b.topicDomain)) {
      resolveCanaryQmdRuntimeBinding({
        workspace,
        runtimeSessionKey: binding.runtimeSessionKey,
        timezone: readBack.consumers!.dailyNote.timezone,
        destinationAt: readBack.consumers!.dailyNote.applyAfter,
        resolver: nextResolver,
        context,
      });
    }
    const dirty = await (options.markDirty ?? markWorkspaceQmdDirty)({
      workspace,
      collections,
      reason: `topic-domain:${options.domain}:configured`,
    });
    if (dirty.status !== "marked") throw new Error(`QMD dirty mark failed: ${dirty.error || dirty.status}`);
    const readyRegistry = readJson(join(workspace, "memory/domains/registry.json"));
    delete readyRegistry.domains[options.domain].pending;
    atomicWrite(join(workspace, "memory/domains/registry.json"), readyRegistry);
    return {
      status: wasActive && !host.changed ? "already-active" : "active",
      workspaceId,
      domain: options.domain,
      runtimeSessionKey,
      collections,
      hostRouteChanged: host.changed,
      gatewayRestarted: host.restarted,
      projectionPath: memoryObservationProjectionPath(workspace),
      qmdManifestPath: nextWorkerManifestPath,
      qmdDirty: dirty.status,
    };
  } finally {
    closeSync(lock);
    unlinkSync(lockPath);
  }
}
