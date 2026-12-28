#!/usr/bin/env bun
/** Offline, same-filesystem move of one initialized queue. No SQLite or cron writes. */
import { closeSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, readdirSync,
  realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, sep } from "node:path";
import { parseArgs } from "node:util";
import { resolveQmdContext } from "../src/qmd/context.ts";
import { auditQmdGlobalRegistry } from "../src/qmd/global-registry.ts";
import { checkExternalRoot, checkManifestIndex, checkQueueDirectory, checkQueueState, maintenanceLocation, maintenanceRoot, ROOT_SCHEMA } from "../src/qmd/maintenance-root.ts";
import { qmdMaintenancePaths, readQmdMaintenanceState } from "../src/qmd/maintenance.ts";

const { values, tokens } = parseArgs({ tokens: true, options: {
  workspace: { type: "string" }, manifest: { type: "string" }, "state-root": { type: "string" },
  apply: { type: "boolean" }, "ack-quiescent": { type: "boolean" }, "restore-default": { type: "boolean" },
  help: { type: "boolean" },
} });
const names = tokens.flatMap(token => token.kind === "option" ? [token.name] : []);
if (new Set(names).size !== names.length) throw Error("Duplicate option");
if (values.help) {
  console.log("qmd-maintenance-root.ts --workspace DIR --manifest FILE --state-root DIR [--restore-default] [--apply --ack-quiescent]");
  process.exit(0);
}
function sync(path: string) {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function move() {
  const external = values["state-root"];
  if (!values.workspace || !values.manifest || !external) throw Error("Workspace, registry and external state-root required");
  const doc = JSON.parse(readFileSync(values.manifest, "utf8"));
  const registry = doc.schema === "engram.qmd.global-migration.v1" ? doc.registry : doc;
  const ctx = resolveQmdContext({ value: values.workspace, source: "explicit" });
  const index = ctx.physicalIndex;
  checkManifestIndex(doc, index.path);
  if (lstatSync(index.path + ".engram-provision.lock", { throwIfNoEntry: false }))
    throw Error("Provisioning lock present");
  if (!auditQmdGlobalRegistry(registry).ok || ctx.selector.kind !== "named" || ctx.selector.name !== registry.index.name
    || !index.exists || !statSync(index.path).isFile() || statSync(index.path).uid !== process.getuid!())
    throw Error("Expected the registry's existing named index and its service user");
  const workspaces = registry.workspaces.map((w: {path: string}) => realpathSync(w.path));
  if (!workspaces.includes(ctx.workspace)) throw Error("Workspace absent from registry");
  checkExternalRoot(external, workspaces);
  const { base, marker, slot } = maintenanceLocation(index);
  const restore = values["restore-default"];
  const from = restore ? external : base;
  const to = restore ? base : external;
  checkQueueDirectory(base);
  checkQueueDirectory(dirname(marker));
  if (base === external || external.startsWith(base + sep) || base.startsWith(external + sep))
    throw Error("QMD maintenance roots must not overlap");
  if (maintenanceRoot(index, workspaces) !== from)
    throw Error("Source root mismatch");
  const source = qmdMaintenancePaths(from, index.key);
  const target = qmdMaintenancePaths(to, index.key);
  const device = statSync(index.path).dev;
  if ([base, external, source.directory].some(path => statSync(path).dev !== device))
    throw Error("Queue and physical index must be on one filesystem");
  if (!restore && lstatSync(target.directory, { throwIfNoEntry: false })) throw Error("Destination already exists");
  function idle(directory: string) {
    checkQueueDirectory(directory);
    if (readdirSync(directory).join() !== "state.json")
      throw Error("Queue not idle or missing state. Drain writers and leases first");
  }
  idle(source.directory);
  checkQueueState(source.state);
  const state = readQmdMaintenanceState(from, index.key);
  if (![state.updateCompletedGeneration, state.embedCompletedGeneration].every(
    value => Number.isSafeInteger(value) && value >= 0 && value <= state.generation))
    throw Error("Invalid maintenance completion counters");
  const bytes = readFileSync(source.state);
  const report = { indexKey: index.key, from, to, generation: state.generation,
    update: state.updateCompletedGeneration, embed: state.embedCompletedGeneration };
  if (!values.apply) return { ...report, status: "plan" };
  if (!values["ack-quiescent"]) throw Error("Stop all writers, coordinator and provisioners before --ack-quiescent");

  // An incomplete pair fences access until recovery. Publish the last link
  // (or remove the last link on rollback) only after byte-for-byte readback.
  if (restore) unlinkSync(slot);
  else {
    writeFileSync(marker, JSON.stringify({ schema: ROOT_SCHEMA, indexKey: index.key, stateRoot: external }),
      { flag: "wx", mode: 0o600 });
    sync(marker);
  }
  sync(dirname(marker));
  sync(base);
  idle(source.directory);
  if (lstatSync(target.directory, { throwIfNoEntry: false }) || !bytes.equals(readFileSync(source.state)))
    throw Error("Queue changed while offline");
  renameSync(source.directory, target.directory);
  sync(base);
  sync(external);
  idle(target.directory);
  if (!bytes.equals(readFileSync(target.state))) throw Error("Queue readback mismatch");
  if (restore) unlinkSync(marker);
  else linkSync(marker, slot);
  sync(base);
  sync(dirname(marker));
  if (maintenanceRoot(index, workspaces) !== to) throw Error("Route readback mismatch");
  return { ...report, status: "moved" };
}

try { console.log(JSON.stringify(move())); }
catch (e) { console.error(String(e)); process.exitCode = 1; }
