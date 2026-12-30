import { isAbsolute, resolve } from "node:path";
import { realpathSync } from "node:fs";

// Never interpret host syntax (~ or inherited defaults) relative to operator cwd.
export function absoluteWorkspace(value: unknown): string {
  if (typeof value !== "string" || !isAbsolute(value) || value !== resolve(value))
    throw Error("CODE_REBIND_ABSOLUTE_WORKSPACE_REQUIRED");
  return value;
}

export function hostWorkspaces(rows: unknown) {
  if (!Array.isArray(rows) || !rows.length) throw Error("CODE_REBIND_HOST_INVENTORY_INVALID");
  const ids = new Set<string>();
  return rows.map(row => {
    if (typeof row?.id !== "string" || !/^[-a-z0-9]+$/.test(row.id) || ids.has(row.id))
      throw Error("CODE_REBIND_HOST_INVENTORY_INVALID");
    ids.add(row.id);
    return { workspaceId: row.id, workspace: absoluteWorkspace(row.workspace) };
  });
}

export function resolveObservationWorkspace(api: any, config: any, agentId: string): string | null {
  const entries = config?.agents?.entries;
  const entry = Array.isArray(entries) ? entries.find(row => row?.id === agentId)
    : entries && Object.hasOwn(entries, agentId) ? entries[agentId] : undefined;
  // A resolver can synthesize a default path for an unknown session. Do not
  // turn that into authorization to inspect an unconfigured workspace.
  const implicitMain = agentId === "main" && !Object.keys(entries ?? {}).length;
  if (!entry && !implicitMain) return null;
  try {
    const agent = api.runtime?.agent;
    const value = typeof agent?.resolveAgentWorkspaceDir === "function"
      ? agent.resolveAgentWorkspaceDir(config, agentId)
      : entry?.workspace ?? (agentId === "main" ? config?.agents?.defaults?.workspace : undefined);
    const path = absoluteWorkspace(value);
    return realpathSync(path) === path ? path : null;
  } catch { return null; }
}
