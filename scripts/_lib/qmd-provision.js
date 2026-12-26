import { sdkRoute } from "../../src/qmd/upstream-route.ts";

import { resolve, join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { Database } from "bun:sqlite";
import { resolveQmdContext } from "../../src/qmd/context.ts";
import { createBootstrapQmdContext } from "../../src/qmd/bootstrap.ts";
import { buildQmdInvocation } from "../../src/qmd/invocation.ts";
import { authorizeQmdInvocation } from "../../src/qmd/policy.ts";
import { runQmdInvocation, runQmdInvocationSync } from "../../src/qmd/runner.ts";

export function usesSdkIndex(workspace) {
  if (!existsSync(join(workspace, "engram.json"))) return false;
  const config = JSON.parse(readFileSync(join(workspace, "engram.json"), "utf8"));
  if (!config.qmd?.index || config.qmd.localIndex === true) return false;
  const context = resolveQmdContext({value:resolve(workspace), source:"explicit"});
  if (sdkRoute(context)) return true;
  if (config.qmd.command === "/usr/bin/false") throw new Error("SDK-only workspace requires a valid SDK marker");
  return false;
}

function sdkCollection(context, collection, path, mask) {
  const marker = sdkRoute(context);
  if (!marker) return null;
  const route = JSON.parse(readFileSync(marker, "utf8"));
  const c = route.collections?.[collection];
  if (route.dbPath !== context.physicalIndex.path || !context.policy.ownedCollections.includes(collection)
      || c?.path !== resolve(path) || c?.pattern !== mask)
    throw new Error("SDK registration requires the approved global registry: " + collection);
  const existing = existingCollection(context, collection, path, mask);
  if (!existing) throw new Error("SDK catalog missing collection: " + collection);
  return existing;
}

function diagnosticsCaller() {
  return { kind: "provisioning", allowedCollections: [], capabilities: ["diagnostics"] };
}

// A resumed provisioning run must not recreate an exact existing collection.
// Read only registration metadata; a name collision with another root/mask
// remains an error, never a successful no-op.
function existingCollection(context, collection, path, mask) {
  if (!existsSync(context.physicalIndex.path)) return null;
  const db = new Database(context.physicalIndex.path, { readonly: true });
  try {
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='store_collections'").get()) return null;
    const row = db.query("SELECT path, pattern FROM store_collections WHERE name = ?").get(collection);
    if (!row) return null;
    const matches = resolve(row.path) === resolve(path) && row.pattern === mask;
    return { ok: matches, exitCode: matches ? 0 : 1, stdout: "", stderr: matches ? "" : `QMD collection drift: ${collection}` };
  } finally { db.close(); }
}

/**
 * Trusted script-side collection registration. Provisioning remains an
 * explicit, collection-scoped core operation; it never refreshes the index or
 * starts embedding. Callers decide separately when the coordinator may make
 * indexed content fresh.
 */
export async function addQmdCollection({ workspace, collection, path, mask, timeoutMs }) {
  const root = resolve(workspace);
  const context = resolveQmdContext({ value: root, source: "explicit" });
  const caller = {
    kind: "provisioning",
    allowedCollections: [collection],
    capabilities: ["provisioning"],
  };
  const invocation = buildQmdInvocation(context, {
    operation: "collection-add",
    collection,
    path: resolve(path),
    mask,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  const decision = authorizeQmdInvocation(context, invocation, caller);
  const existing = sdkCollection(context, collection, path, mask) ?? existingCollection(context, collection, path, mask);
  if (existing) return existing;
  return runQmdInvocation(context, invocation, { caller, decision });
}

export function addQmdCollectionSync({ workspace, collection, path, mask, timeoutMs }) {
  const root = resolve(workspace);
  const context = resolveQmdContext({ value: root, source: "explicit" });
  const caller = {
    kind: "provisioning",
    allowedCollections: [collection],
    capabilities: ["provisioning"],
  };
  const invocation = buildQmdInvocation(context, {
    operation: "collection-add",
    collection,
    path: resolve(path),
    mask,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  const decision = authorizeQmdInvocation(context, invocation, caller);
  const existing = sdkCollection(context, collection, path, mask) ?? existingCollection(context, collection, path, mask);
  if (existing) return existing;
  return runQmdInvocationSync(context, invocation, { caller, decision });
}

export function listQmdCollections({ workspace, timeoutMs }) {
  const context = resolveQmdContext({ value: resolve(workspace), source: "explicit" });
  const caller = diagnosticsCaller();
  const invocation = buildQmdInvocation(context, {
    operation: "collection-list",
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  const decision = authorizeQmdInvocation(context, invocation, caller);
  const marker = sdkRoute(context);
  if (marker) {
    const route = JSON.parse(readFileSync(marker, "utf8"));
    if (route.dbPath !== context.physicalIndex.path) throw new Error("SDK route mismatch");
    const allowed = new Set([...context.policy.ownedCollections, ...context.policy.readableCollections]);
    const db = new Database(context.physicalIndex.path, {readonly:true});
    try {
      const lines = [];
      for (const row of db.query("SELECT name,path,pattern FROM store_collections").all()) {
        if (!allowed.has(row.name)) continue;
        const c = route.collections[row.name];
        if (c?.path !== row.path || c.pattern !== row.pattern) throw new Error("SDK catalog drift: " + row.name);
        lines.push(row.name + " (qmd://" + row.name + "/)", "  Path: " + row.path, "  Pattern: " + row.pattern);
      }
      return {ok:true, exitCode:0, stdout:lines.join("\n"), stderr:"", sdk:true};
    } finally { db.close(); }
  }
  return runQmdInvocationSync(context, invocation, { caller, decision });
}

export function readQmdCapabilities({ workspace, timeoutMs }) {
  const context = resolveQmdContext({ value: resolve(workspace), source: "explicit" });
  const caller = diagnosticsCaller();
  const invocation = buildQmdInvocation(context, {
    operation: "capabilities",
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  const decision = authorizeQmdInvocation(context, invocation, caller);
  return runQmdInvocationSync(context, invocation, { caller, decision });
}

export function probeQmdExecutable({ workspace, executable, prefixArgs, probe = "help", timeoutMs }) {
  const context = createBootstrapQmdContext({ workspace: resolve(workspace), executable, prefixArgs });
  const caller = diagnosticsCaller();
  const invocation = buildQmdInvocation(context, {
    operation: "probe",
    probe,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  const decision = authorizeQmdInvocation(context, invocation, caller);
  return runQmdInvocationSync(context, invocation, { caller, decision });
}
