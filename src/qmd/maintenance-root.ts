import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { contextError } from "../cli/errors.ts";
import { canonicalizePath, type QmdContextRuntime } from "./context.ts";
import { qmdMaintenancePaths, readQmdMaintenanceState } from "./maintenance.ts";

type Runtime = Pick<QmdContextRuntime, "env" | "homedir">;
type Index = { path: string; key: string };
export const ROOT_SCHEMA = "engram.qmd.maintenance-root.v1";

export function resolveQmdMaintenanceStateRoot(runtime: Runtime = { env: process.env, homedir }): string {
  const configured = runtime.env.OPENCLAW_STATE_DIR?.trim();
  if (configured && !isAbsolute(configured)) throw contextError("OPENCLAW_STATE_DIR must be an absolute path.");
  return join(configured || join(runtime.homedir(), ".openclaw"), "engram", "qmd-maintenance");
}

export function checkOutside(root: string, workspaces: string[]) {
  const inside = (parent: string, child: string) => {
    const rel = relative(parent, child);
    return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
  };
  for (const workspace of workspaces) {
    if (inside(workspace, root) || inside(canonicalizePath(workspace), canonicalizePath(root)))
      throw contextError("QMD maintenance state must live outside indexed workspace content.");
  }
}

export function checkQueueDirectory(path: string) {
  const dir = lstatSync(path);
  if (realpathSync(path) !== path || !dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o022) !== 0)
    throw contextError("Expected a canonical service-owned QMD directory without group or public write access.");
  return dir;
}

export function checkQueueState(path: string) {
  const file = lstatSync(path);
  if (realpathSync(path) !== path || !file.isFile() || file.nlink !== 1 || file.uid !== process.getuid?.() || (file.mode & 0o022) !== 0)
    throw contextError("Unsafe QMD maintenance state file.");
}

export function checkExternalRoot(root: string, workspaces: string[]) {
  if (typeof root !== "string" || !isAbsolute(root) || resolve(root) !== root || (checkQueueDirectory(root).mode & 0o077) !== 0)
    throw contextError("Expected a private canonical absolute QMD maintenance directory.");
  checkOutside(root, workspaces);
}

export function checkManifestIndex(doc: Record<string, unknown>, path: string) {
  if (doc.schema === "engram.qmd.global-migration.v1" && doc.indexPath !== path)
    throw contextError("Migration manifest does not identify this physical index.");
}

export function maintenanceLocation(index: Index, runtime?: Runtime) {
  const base = resolveQmdMaintenanceStateRoot(runtime);
  return { base, slot: qmdMaintenancePaths(base, index.key).directory, marker: index.path + ".engram-maintenance.json" };
}

export function confirmedMaintenanceRoot(index: Index, workspaces: string[], requested?: string): string {
  const root = maintenanceRoot(index, workspaces);
  if (requested !== undefined && requested !== root) throw contextError("QMD state-root conflicts with the physical index.");
  return root;
}

// The index marker and the former queue slot are two hard links to ONE
// immutable setting. The slot blocks old writers. A missing link, a different
// OpenClaw home or an interrupted offline move must never start an empty queue.
export function maintenanceRoot(index: Index, workspaces: string[], runtime?: Runtime): string {
  const { base, slot, marker } = maintenanceLocation(index, runtime);
  const pin = lstatSync(marker, { throwIfNoEntry: false });
  const local = lstatSync(slot, { throwIfNoEntry: false });
  if (!pin && (!local || local.isDirectory())) return base;
  if (!pin?.isFile() || !local?.isFile() || pin.ino !== local.ino || pin.dev !== local.dev
    || realpathSync(slot) !== slot || pin.nlink !== 2 || (pin.mode & 0o022) !== 0 || pin.uid !== statSync(index.path).uid
    || realpathSync(index.path) !== index.path || createHash("sha256").update(index.path).digest("hex") !== index.key)
    throw contextError("QMD maintenance root conflict or interrupted transfer.");
  const binding = JSON.parse(readFileSync(marker, "utf8"));
  if (binding.schema !== ROOT_SCHEMA || binding.indexKey !== index.key || binding.stateRoot === base)
    throw contextError("Invalid QMD maintenance root binding.");
  const root = binding.stateRoot;
  checkExternalRoot(root, workspaces);
  const paths = qmdMaintenancePaths(root, index.key);
  checkQueueDirectory(paths.directory);
  checkQueueState(paths.state);
  if ([paths.stateMutex, paths.lease, paths.leaseMetadata, paths.leaseRecovery].some(path => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()))
    throw contextError("Unsafe QMD maintenance queue.");
  readQmdMaintenanceState(root, index.key);
  return root;
}
