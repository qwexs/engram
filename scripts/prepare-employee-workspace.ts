// Initial operator provisioning for a dedicated local employee index. Never
// rewrite a live registry or infer an employee from a login, chat or prompt.
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runWorkspaceQmdMaintenance } from "../src/qmd/maintenance-adapter.ts";

export async function provision(workspace: string, agentId: string, employees: string[]) {
  if (realpathSync(workspace) !== workspace || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(agentId) || agentId === "main"
    || !employees.length || new Set(employees).size !== employees.length ||
    employees.some(name => !/^employee-[a-f0-9]{64}$/.test(name))) throw Error("Invalid employee assignment");
  const domains = join(workspace, "memory/domains");
  const base = join(workspace, "memory", "agent-" + agentId);
  const local = join(workspace, ".qmd");
  const file = (path: string, value: string) => writeFileSync(path, value, { flag: "wx", mode: 0o600 });
  const dir = (path: string) => {
    mkdirSync(path, { mode: 0o700, recursive: true });
    if (realpathSync(path) !== path) throw Error("Noncanonical workspace path");
  };
  if ([join(workspace, "engram.json"), domains, local, ...employees.map(name => join(base, name))].some(p => existsSync(p)))
    throw Error("Existing employee setup; reconcile explicitly");
  dir(domains);
  dir(local);
  dir(base);
  const collections: Record<string, unknown> = {};
  const registry: Record<string, unknown> = {};
  for (const name of employees) {
    const directory = join(domains, name);
    dir(directory);
    for (const key of ["agents", "decisions", "status", "changelog"]) file(join(directory, key + ".md"), "");
    registry[name] = { type: "employee", enabled: true, qmdCollections: [name] };
    const root = join(base, name);
    dir(root);
    file(join(root, "scope.md"), "scope" + name.slice(9) + "\n");
    collections[name] = { path: root, pattern: "*.md" };
  }
  file(join(domains, "registry.json"), JSON.stringify({ domains: registry }, null, 2));
  file(join(local, "index.yaml"), JSON.stringify({ collections }, null, 2));
  file(join(workspace, "engram.json"), JSON.stringify({
    workspace: { id: agentId }, qmd: { localIndex: true, collections: employees },
  }, null, 2));
  const result = await runWorkspaceQmdMaintenance({ workspace, skipEmbed: true });
  if (result.status !== "ok") throw Error("Employee index is not ready");
}
if (import.meta.main) {
  const [workspace, agentId, ...employees] = process.argv.slice(2);
  await provision(workspace!, agentId!, employees);
}
