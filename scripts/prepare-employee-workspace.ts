// Initial operator provisioning for a dedicated local employee index. Never
// rewrite a live registry or infer an employee from a login, chat or prompt.
import { createHash } from "node:crypto";
import { deriveBatchEvaluationPolicyDigest } from "../src/memory-observation/batch-evaluation-policy.ts";
import { RUNTIME_POLICY } from "../src/memory-observation/runtime-authority.ts";
import { sha256 } from "../src/memory-observation/ledger.ts";
import { memoryObservationProjectionPath, type MemoryObservationProjectionV1 } from "../src/memory-observation/projection.ts";
import { existsSync, readFileSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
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
// The same batch profile serves every registered dashboard session. Existing
// workspaces can opt in without rewriting their registry or reindexing notes.
export function prepareWorker(workspace: string, database: string, plugin: string, model: string,
  approvedBy: string, at = new Date().toISOString()) {
  const config = JSON.parse(readFileSync(join(workspace, "engram.json"), "utf8"));
  const workspaceId = config.workspace.id;
  if (!config.qmd?.localIndex || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(workspaceId) || workspaceId === "main"
    || !/^[^\s/]{1,100}\/\S+$/.test(model) || !approvedBy?.trim() || realpathSync(database) !== database)
    throw Error("Expected employee workspace, bindings database, provider/model and approver");
  const pluginDigest = `sha256:${createHash("sha256").update(readFileSync(plugin)).digest("hex")}` as const;
  const batch = { sourcePolicyDigest:sha256(RUNTIME_POLICY), inactivityGapSeconds:300, maxTurns:8,
    maxEvidenceBytes:262144, maxAgeSeconds:900, maxInferenceCallsPerRun:1 as const, schedulerId:"employee-" + workspaceId };
  const policyDigest = deriveBatchEvaluationPolicyDigest({workspaceId, model, pluginDigest, batch,
    sessionKey:"agent:" + workspaceId + ":dashboard", scopeId:"employee"});
  const profile: MemoryObservationProjectionV1 = {
    schema:"engram.memory-observation-rollout.v3", workspaceId, enabled:true, mode:"canary", bindings:[],
    employeeBindings:database, pluginDigest, inference:{provider:model.split("/")[0]!, model, evaluateAfter:at},
    evaluation:{mode:"batch-cron",policyDigest,batch},
    limits:{evidenceTtlHours:72,maxJobs:1000,maxBytes:67108864,maxQueueAgeHours:168,maxAttempts:2,claimTtlSeconds:300,maxInferenceCalls:1},
    consumers:{dailyNote:{mode:"canary",applyAfter:at,timezone:process.env.ENGRAM_TZ || "Europe/Moscow",
      allowedObservationClasses:["episodic.event","episodic.decision"],maxAppliesPerWake:1}},
    captureOwnership:{owner:"observer",effectiveAfter:at,foregroundDailyNoteCapture:"disabled"}, approvedBy,approvedAt:at,
  };
  const path = memoryObservationProjectionPath(workspace);
  mkdirSync(dirname(path), {recursive:true, mode:0o700});
  writeFileSync(path, JSON.stringify(profile,null,2), {flag:"wx",mode:0o600});
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args[0] === "--worker" && args.length === 6) prepareWorker(args[1]!,args[2]!,args[3]!,args[4]!,args[5]!);
  else await provision(args[0]!, args[1]!, args.slice(2));
}
