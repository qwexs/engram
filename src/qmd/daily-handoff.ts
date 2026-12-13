import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { withDailyNoteLock } from "../daily-note-lock.ts";
import { normalizeSessionSegment } from "../session-key.ts";
import { resolveMemoryObservationProjection } from "../memory-observation/projection.ts";
import { preflightCanaryQmdBinding, resolveCanaryQmdRuntimeBinding } from "../memory-observation/qmd-binding-preflight.ts";
import { resolveQmdContext } from "./context.ts";
import type { QmdGlobalRegistry } from "./global-registry.ts";
import { resolveWorkspaceQmdMaintenanceMode } from "./maintenance-adapter.ts";
import { markWorkspaceQmdDirty, resolveQmdMaintenanceStateRoot } from "./maintenance-integration.ts";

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
  timestamp: string; index: string; bodyHash: string; length: number;
};
const paths = (workspace: string, key: string) => ({
  pending: join(base(workspace), "pending", key + ".json"),
  done: join(base(workspace), "done", key + ".json"),
});
export function dailyPath(workspace: string, op: Intent) {
  check(/^[\w.-]+$/.test(op.owner) && !!op.session && normalizeSessionSegment(op.session) === op.session
    && !op.session.includes("*") && /^\d{4}-\d{2}-\d{2}$/.test(op.day), "invalid destination");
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
  payload: string; render: (timestamp: string) => string;
}) {
  const { workspace, owner, session, operationId, day } = input;
  check(typeof operationId === "string" && /^[A-Za-z0-9._:-]{1,160}$/.test(operationId), "invalid operation ID");
  const key = digest(operationId);
  const fingerprint = digest(JSON.stringify([owner, session, input.payload]));
  const { pending, done } = paths(workspace, key);
  const index = resolveQmdContext({ value: workspace, source: "explicit" }).physicalIndex.key;
  directory(dirname(pending));
  directory(dirname(done));
  return withDailyNoteLock(pending, () => {
    // The only concurrent transition is pending -> done. Never overwrite a receipt.
    if (existsSync(pending) || existsSync(done)) {
      let op: Intent;
      try { op = readIntent(pending, key); }
      catch (err) { if (!existsSync(done)) throw err; op = readIntent(done, key); }
      check(op.input === fingerprint && op.index === index, "operation ID conflict");
      return op;
    }
    const timestamp = new Date().toISOString();
    const body = input.render(timestamp);
    const op = { key, owner, session, day, timestamp, input: fingerprint, index,
      bodyHash: digest(body), length: body.length };
    const note = dailyPath(workspace, op);
    directory(dirname(note));
    publishDailyFile(pending, JSON.stringify({ op, checksum: digest(JSON.stringify(op)) }));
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
  const runtimeSessionKey = "agent:" + op.owner + ":" + op.session;
  const destinationAt = op.day + "T12:00:00.000Z";
  const common = { workspace, runtimeSessionKey, timezone: "UTC", context };
  let collection: string;
  if (recovery) {
    check(recovery.index === op.index
      && resolve(recovery.stateRoot) === resolve(resolveQmdMaintenanceStateRoot()), "coordinator mismatch");
    const matches = recovery.registry.collections.filter(c =>
      c.owner === op.owner && resolve(c.path) === dirname(note) && c.mask === "*.md");
    check(matches.length === 1, "no unique exact collection");
    const binding = preflightCanaryQmdBinding({ ...common, manifest: recovery.registry,
      qmdCollection: matches[0]!.name, applyAfter: destinationAt });
    check(binding.destinationFile === note, "destination mismatch");
    collection = binding.collection;
  } else {
    const projection = resolveMemoryObservationProjection({ workspace, workspaceId: op.owner });
    const resolver = projection.consumers?.dailyNote.qmdBinding;
    if (!resolver || !("resolver" in resolver)) throw Error("awaiting coordinator registry");
    const binding = resolveCanaryQmdRuntimeBinding({ ...common, resolver, destinationAt });
    check(binding.destinationFile === note, "resolver destination mismatch");
    collection = binding.collection;
  }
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
