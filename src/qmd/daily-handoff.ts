import { resolveSessionDomain } from "../domain-sessions.ts";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, readlinkSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { withDailyNoteLock } from "../daily-note-lock.ts";
import { normalizeSessionSegment } from "../session-key.ts";
import { resolveMemoryObservationProjection } from "../memory-observation/projection.ts";
import { preflightCanaryQmdBinding, preflightForegroundMainRecovery, resolveCanaryQmdRuntimeBinding } from "../memory-observation/qmd-binding-preflight.ts";
import { resolveQmdContext } from "./context.ts";
import type { QmdGlobalRegistry } from "./global-registry.ts";
import { resolveWorkspaceQmdMaintenanceMode } from "./maintenance-adapter.ts";
import { maintenanceRoot } from "./maintenance-root.ts";
import { markWorkspaceQmdDirty } from "./maintenance-integration.ts";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const check = (ok: unknown, reason: string) => { if (!ok) throw Error("daily handoff: " + reason); };
const base = (workspace: string) => join(workspace, "memory-state", "daily-handoff-v1");

function syncFile(path: string) {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function directory(path: string) {
  if (!existsSync(path)) {
    directory(dirname(path));
    mkdirSync(path, { recursive: true, mode: 0o700 });
    syncFile(dirname(path));
  }
  check(realpathSync(path) === path && lstatSync(path).isDirectory(), "unsafe directory");
}

// Same-directory rename: a reader never sees a partial intent or partial Markdown.
export function publishDailyFile(path: string, value: string) {
  directory(dirname(path));
  const mode = existsSync(path) ? lstatSync(path).mode & 0o777 : 0o600;
  const temp = path + ".tmp-" + randomUUID();
  try {
    writeFileSync(temp, value, { flag: "wx", mode });
    syncFile(temp);
    renameSync(temp, path);
    syncFile(dirname(path));
  } finally { if (existsSync(temp)) unlinkSync(temp); }
}

type Intent = {
  key: string; input: string; owner: string; session: string; day: string;
  project?: { key: string; domain: string };
  anonymous?: { pid: number; host: string; phase: "prepared" | "writing" };
  timestamp: string; index: string; bodyHash: string; length: number;
};
const paths = (workspace: string, key: string) => ({
  pending: join(base(workspace), "pending", key + ".json"),
  done: join(base(workspace), "done", key + ".json"),
});
export function dailyPath(workspace: string, op: Intent) {
  check(/^[\w.-]+$/.test(op.owner) && !!op.session && normalizeSessionSegment(op.session) === op.session
    && !op.session.includes("*") && /^\d{4}-\d{2}-\d{2}$/.test(op.day), "invalid destination");
  if (op.project) {
    const domain = resolveSessionDomain(workspace, op.owner, op.project.key);
    if (!domain || domain.domainName !== op.project.domain) throw Error("daily domain assignment changed");
    return join(domain.domainDir, op.day + ".md");
  }
  return join(workspace, "memory", "agent-" + op.owner, op.session, op.day + ".md");
}

function readIntent(path: string, key: string): Intent {
  check(realpathSync(path) === path && lstatSync(path).isFile(), "unsafe intent");
  const { op, checksum } = JSON.parse(readFileSync(path, "utf8"));
  check(checksum === digest(JSON.stringify(op)) && op.key === key && /^[a-f0-9]{64}$/.test(key), "invalid intent");
  return op;
}

export function prepareDaily(input: {
  workspace: string; owner: string; session: string; operationId: string; day: string;
  project?: Intent["project"];
  anonymous?: boolean; payload: string; render: (timestamp: string) => string;
}) {
  const { workspace, owner, session, operationId, day } = input;
  check(typeof operationId === "string" && /^[A-Za-z0-9._:-]{1,160}$/.test(operationId), "invalid operation ID");
  const key = digest(operationId);
  const fingerprint = digest(JSON.stringify([owner, session, input.payload, ...(input.project ? [input.project] : [])]));
  const { pending, done } = paths(workspace, key);
  const index = resolveQmdContext({ value: workspace, source: "explicit" }).physicalIndex.key;
  directory(dirname(pending));
  directory(dirname(done));
  return withDailyNoteLock(pending, () => {
    check(!existsSync(join(base(workspace), "retired", key)), "retired operation");
    // Never overwrite an existing receipt.
    if (existsSync(pending) || existsSync(done)) {
      let op: Intent;
      try { op = readIntent(pending, key); }
      catch (err) { if (!existsSync(done)) throw err; op = readIntent(done, key); }
      check(op.input === fingerprint && op.index === index, "operation ID conflict");
      return op;
    }
    const timestamp = new Date().toISOString();
    const body = input.render(timestamp);
    const op: Intent = { key, owner, session, day, timestamp, input: fingerprint, index,
      ...(input.project ? { project: input.project } : {}),
      ...(input.anonymous ? { anonymous: { pid: process.pid, host: localHost(), phase: "prepared" as const } } : {}),
      bodyHash: digest(body), length: body.length };
    const note = dailyPath(workspace, op);
    directory(dirname(note));
    persistIntent(pending, op);
    return op;
  });
}

export const marker = (op: Intent) => "<!-- engram-daily:" + op.key + " -->";

export function hasDailyEntry(workspace: string, op: Intent, content: string) {
  const mark = marker(op);
  const start = content.indexOf(mark);
  if (start < 0) {
    check(!existsSync(paths(workspace, op.key).done), "receipt without Markdown");
    return false;
  }
  const pos = start + mark.length + 1;
  check(content.lastIndexOf(mark) === start && content[pos - 1] === "\n"
    && digest(content.slice(pos, pos + op.length)) === op.bodyHash
    && (pos + op.length === content.length || content[pos + op.length] === "\n"), "Markdown conflict");
  return true;
}

type Recovery = { registry: QmdGlobalRegistry; owner: string; index: string; stateRoot: string };

export async function handoffDaily(workspace: string, op: Intent, recovery?: Recovery) {
  const { pending, done } = paths(workspace, op.key);
  if (existsSync(done)) return;
  check(resolveWorkspaceQmdMaintenanceMode(workspace) === "coordinated", "maintenance mode changed");
  if (recovery) check(recovery.owner === op.owner, "owner mismatch");
  const note = dailyPath(workspace, op);
  check(realpathSync(note) === note && lstatSync(note).isFile(), "unsafe note");
  check(hasDailyEntry(workspace, op, readFileSync(note, "utf8")), "awaiting Markdown");
  const context = resolveQmdContext({ value: workspace, source: "explicit" });
  check(context.physicalIndex.key === op.index, "index drift");
  const runtimeSessionKey = op.project?.key ?? "agent:" + op.owner + ":" + op.session;
  const destinationAt = op.day + "T12:00:00.000Z";
  const common = { workspace, runtimeSessionKey, timezone: "UTC", context };
  const pinnedResolver = () => {
    const projection = resolveMemoryObservationProjection({ workspace, workspaceId: op.owner });
    const resolver = projection.consumers?.dailyNote.qmdBinding;
    if (!resolver || !("resolver" in resolver)) throw Error("awaiting coordinator registry");
    return resolver;
  };
  let binding: ReturnType<typeof preflightCanaryQmdBinding>;
  if (recovery) {
    check(recovery.index === op.index
      && recovery.stateRoot === maintenanceRoot(context.physicalIndex, [workspace]), "coordinator mismatch");
    const matches = recovery.registry.collections.filter(c => resolve(c.path) === dirname(note));
    const entry = matches[0];
    if (matches.length !== 1 || !entry || entry.owner !== op.owner) throw Error("no unique owned session root");
    const input = { ...common, manifest: recovery.registry, qmdCollection: entry.name, applyAfter: destinationAt };
    binding = op.session === "main" && entry.mask === "**/*.md"
      ? preflightForegroundMainRecovery(input, pinnedResolver())
      : preflightCanaryQmdBinding(input);
  } else {
    binding = resolveCanaryQmdRuntimeBinding({ ...common, resolver: pinnedResolver(), destinationAt });
  }
  check(binding.destinationFile === note, "destination mismatch");
  const { collection } = binding;
  const result = await markWorkspaceQmdDirty({ workspace, expectedIndexKey: op.index,
    collections: [collection], reason: "daily-note-append:" + op.key });
  check(result.status === "marked" && result.mode === "coordinated" && result.indexKey === op.index
    && result.collections?.length === 1 && result.collections[0] === collection, "dirty not confirmed");
  // Concurrent retries may publish another harmless dirty generation, never another fact.
  try { renameSync(pending, done); }
  catch (err) { if (!existsSync(done)) throw err; }
  syncFile(dirname(done));
  syncFile(dirname(pending));
}

export async function recoverDaily(registry: QmdGlobalRegistry, index: string, stateRoot: string) {
  const failures: string[] = [];
  let recovered = 0;
  for (const owner of registry.workspaces) {
    const workspace = resolve(owner.path);
    const dir = join(base(workspace), "pending");
    let names: string[];
    try {
      check(realpathSync(dir) === dir, "unsafe queue");
      names = readdirSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") failures.push(owner.id + ":queue");
      continue;
    }
    for (const name of names.filter(n => n.endsWith(".json"))) {
      const key = name.slice(0, -5);
      try {
        const op = readIntent(join(dir, name), key);
        await handoffDaily(workspace, op, { owner: owner.id, registry, index, stateRoot });
        recovered++;
      } catch {
        if (existsSync(join(dir, name)) || !existsSync(paths(workspace, key).done)) failures.push(owner.id + ":" + key);
      }
    }
  }
  return { recovered, failures };
}

// A PID alone is not evidence across machines or PID namespaces.
function localHost() {
  try {
    return digest(readFileSync("/proc/sys/kernel/random/boot_id", "utf8") + readlinkSync("/proc/self/ns/pid"));
  } catch { return ""; } // Normal writing remains available; no operator retirement.
}

function persistIntent(path: string, op: Intent) {
  publishDailyFile(path, JSON.stringify({ op, checksum: digest(JSON.stringify(op)) }));
}

// Called inside the same daily-note lock as the Markdown rename. Once fenced,
// absence of a marker is no longer sufficient evidence, even after a crash.
export function beginAnonymousWrite(workspace: string, op: Intent) {
  if (!op.anonymous) return;
  const { pending } = paths(workspace, op.key);
  const current = readIntent(pending, op.key);
  check(current.input === op.input && current.anonymous && !existsSync(join(base(workspace), "retired", op.key)),
    "anonymous intent changed");
  if (current.anonymous?.phase !== "prepared") throw Error("daily handoff: ambiguous anonymous write");
  current.anonymous.phase = "writing";
  persistIntent(pending, current);
}

function absent(path: string) {
  try { lstatSync(path); return false; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

// Explicit local operation, not a coordinator policy. No caller-supplied paths
// below workspace, no text reconstruction and no stale-lock takeover.
export function retireAnonymousDaily(workspace: string, owner: string, key: string, confirmation?: string) {
  check(/^[a-f0-9]{64}$/.test(key) && /^[\w.-]+$/.test(owner), "exact owner and key required");
  check(realpathSync(workspace) === workspace, "canonical workspace required");
  const { pending, done } = paths(workspace, key);
  const archive = join(base(workspace), "retired", key);
  const first = readIntent(pending, key);
  check(first.owner === owner, "wrong owner");
  const note = dailyPath(workspace, first);
  check(realpathSync(dirname(note)) === dirname(note), "unsafe note directory");
  return withDailyNoteLock(note, () => {
    const op = readIntent(pending, key);
    check(JSON.stringify(first) === JSON.stringify(op) && absent(done), "intent changed or already marked");
    const config = JSON.parse(readFileSync(join(workspace, "engram.json"), "utf8"));
    check((config.workspace?.id ?? config.agent?.replace(/^agent-/, "")) === owner
      && resolveWorkspaceQmdMaintenanceMode(workspace) === "coordinated"
      && resolveQmdContext({ value: workspace, source: "explicit" }).physicalIndex.key === op.index,
    "workspace or index mismatch");
    const a = op.anonymous;
    if (!a || a.phase !== "prepared" || !a.host || a.host !== localHost()
      || !Number.isSafeInteger(a.pid) || a.pid <= 0) throw Error("daily handoff: not provably unstarted");
    let dead = false;
    try { process.kill(a.pid, 0); }
    catch (error) { dead = (error as NodeJS.ErrnoException).code === "ESRCH"; }
    check(dead, "writer alive or unknown");
    let noteHash: string | null = null;
    if (!absent(note)) {
      check(realpathSync(note) === note && lstatSync(note).isFile(), "unsafe note");
      const content = readFileSync(note, "utf8");
      check(!content.includes(key), "operation evidence in note");
      noteHash = digest(content);
    }
    const token = digest(JSON.stringify([workspace, op, noteHash]));
    const report = { owner, key, day: op.day, session: op.session, token };
    if (confirmation === undefined) return { ...report, status: "dry-run" };
    check(confirmation === token, "stale or invalid confirmation");
    directory(archive);
    const target = join(archive, "intent.json");
    check(absent(target), "archive conflict");
    const receipt = join(archive, token + ".json");
    if (absent(receipt)) {
      publishDailyFile(receipt, JSON.stringify({ schema: "engram.daily-retirement.v1", ...report,
        noteHash, at: new Date().toISOString(), uid: process.getuid?.(), action: "retire-unwritten" }));
    } else {
      const previous = JSON.parse(readFileSync(receipt, "utf8"));
      check(previous.token === token && previous.key === key && previous.owner === owner, "receipt conflict");
    }
    // Only the archived intent commits the staged receipt; interruption before
    // this rename leaves the original pending and the coordinator non-clean.
    renameSync(pending, target);
    syncFile(archive);
    syncFile(dirname(pending));
    return { ...report, status: "retired", receipt };
  }, { staleMs: Infinity, waitMs: 0 });
}
