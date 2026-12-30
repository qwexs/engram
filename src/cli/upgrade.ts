import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { CliError, contextError, dependencyError, usageError } from "./errors.ts";
import type { CodeOnlyRebindPlan } from "../memory-observation/code-only-plugin-rebind.ts";

export const upgradeHelp = `Usage: engram upgrade [--apply] [--json]
  Check the staged Memory Observation release. Only --apply changes live state.
  Set OPENCLAW_STATE_DIR and ENGRAM_RELEASE_DIR; --apply also needs ENGRAM_UPGRADE_HOST.
  For systemd set ENGRAM_SYSTEMD_UNIT and run outside the target unit.
  See references/upgrade.md for the deployment contract.\n`;

type Plan = CodeOnlyRebindPlan;
const digest = (path: string) => existsSync(path)
  ? "sha256:" + createHash("sha256").update(readFileSync(path)).digest("hex") : null;

function write(path: string, value: string) {
  const temp = path + "." + randomUUID();
  const fd = openSync(temp, "wx", 0o600);
  try { writeFileSync(fd, value); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, path);
  const dir = openSync(dirname(path), "r");
  try { fsyncSync(dir); } finally { closeSync(dir); }
}

function verifyFiles(plan: Plan, side: "before" | "after" | "either") {
  for (const a of plan.artifacts) {
    const current = digest(a.path);
    if ((current !== null && realpathSync(a.path) !== a.path) ||
        (side === "either" ? current !== a.beforeDigest && current !== a.afterDigest
                          : current !== a[side + "Digest" as "beforeDigest" | "afterDigest"]))
      throw contextError("Upgrade artifact diverged; refusing overwrite.");
  }
}

type Host = (phase: string) => Record<string, unknown>;
export function transition(plan: Plan, host: Host, publish: () => void, mark: (phase: string) => void) {
  const { fromPluginDigest: old, toPluginDigest: next } = plan.attestation;
  const barrier = (phase: string) => {
    const r = host(phase);
    if (r.quiescent !== true || r.activeWorkers !== 0 || r.capturePaused !== true)
      throw contextError("Host has not confirmed the maintenance barrier.");
    return r;
  };
  const unchangedRuntime = (r: Record<string, unknown>) => r.stopped === true
    ? r.lastLoadedDigest === old && r.loadedDigest === undefined : r.loadedDigest === old;
  const verify = (side: "before" | "after") => {
    const expected = side === "after" ? next : old;
    const r = barrier("verify");
    if (r.loadedDigest !== expected || r.sourceDigest !== expected || r.healthy !== true ||
        digest(plan.installedPluginPath) !== expected) throw contextError("Runtime read-back failed.");
    if (plan.attestation.sourceOnly && r.sourceRevision !== plan.attestation.sourceOnly[side === "after" ? "to" : "from"])
      throw contextError("Source revision read-back failed.");
    verifyFiles(plan, side);
  };
  let paused = false, releasing = false, publishing = false;
  try {
    mark("pause");
    if (!unchangedRuntime(barrier("pause")) || digest(plan.installedPluginPath) !== old)
      throw contextError("Source changed during pause.");
    paused = true;
    verifyFiles(plan, "before");
    mark("stage");
    if (!unchangedRuntime(barrier("stage")) || digest(plan.installedPluginPath) !== next)
      throw contextError("Host did not stage without activation.");
    mark("rebind");
    publishing = true;
    publish();
    verifyFiles(plan, "after");
    mark("activate");
    barrier("activate");
    verify("after");
    mark("resume");
    releasing = true;
    if (host("resume").restored !== true) throw contextError("Worker restoration unconfirmed.");
    mark("complete");
  } catch (error) {
    if (!paused || releasing) throw error;
    mark("rollback");
    barrier("fence");
    verifyFiles(plan, publishing ? "either" : "before");
    for (const a of [...plan.artifacts].reverse()) {
      if (digest(a.path) === a.beforeDigest) continue;
      if (a.before === null || digest(a.path) !== a.afterDigest) throw contextError("Rollback conflict.");
      write(a.path, a.before);
    }
    barrier("rollback");
    verify("before");
    mark("resume-old");
    if (host("resume").restored !== true) throw contextError("Worker restoration unconfirmed.");
    mark("rolled-back");
    throw contextError("Upgrade failed; previous release verified and workers restored.");
  }
}

function required(name: string) {
  const path = process.env[name];
  if (!path || !isAbsolute(path) || realpathSync(path) !== path) throw contextError("Set canonical " + name);
  return path;
}

export function upgrade(args: string[]) {
  if (args.length > 1 || (args.length && args[0] !== "--apply")) throw usageError(upgradeHelp);
  const state = required("OPENCLAW_STATE_DIR"), release = required("ENGRAM_RELEASE_DIR");
  const driver = process.env.ENGRAM_UPGRADE_HOST ? required("ENGRAM_UPGRADE_HOST") : undefined;
  if (args.length && !driver) throw dependencyError("No ENGRAM_UPGRADE_HOST; no workers paused.");
  const root = join(state, "engram-upgrades"), lock = join(root, "active");
  const id = randomUUID(), run = join(root, id), file = join(run, "plan.json");
  const operator = join(import.meta.dir, "../../scripts/memory-observation-code-only-plugin-rebind.ts");
  function exec(program: string, params: string[]) {
    const r = spawnSync(program, params, { encoding: "utf8", timeout: 180000 });
    if (r.status !== 0) throw dependencyError("Upgrade step failed: " +
      (r.stderr?.match(/CODE_REBIND_[A-Z_]+/)?.[0] ?? params[0]));
    return JSON.parse(r.stdout);
  }
  mkdirSync(root, {recursive:true, mode:0o700});
  if (realpathSync(root) !== root) throw contextError("Unexpected upgrade root.");
  try { mkdirSync(lock, {mode:0o700}); } catch { throw contextError("Upgrade locked: " + lock); }
  let phase = "preflight", unlock = true;
  function mark(step: string) {
    phase = step;
    write(join(run, "status.json"), JSON.stringify({id,phase}));
  }
  try {
    mkdirSync(run, {mode:0o700});
    write(join(lock,"run"),run);
    mark("preflight");
    exec(process.execPath, [operator, "plan", "--from-openclaw", "--attestation", join(release,"attestation.json"),
      "--workspace-manifest",join(release,"fleet.json"),"--plan-out",file]);
    const plan: Plan = JSON.parse(readFileSync(file,"utf8"));
    if (!driver) {
      verifyFiles(plan,"before");
      if (digest(plan.installedPluginPath) !== plan.attestation.fromPluginDigest)
        throw contextError("Installed release differs from the declared source.");
      mark("plan-only-no-host");
      return {phase,run,workspaces:plan.workspaces.length,planId:plan.planId};
    }
    const pin = digest(file);
    const host: Host = step => {
      if (digest(file) !== pin) throw contextError("Plan changed.");
      const r = exec(driver,[step,id,file]);
      if (r.id !== id || r.phase !== step || r.planId !== plan.planId || r.ok !== true)
        throw contextError("Invalid host receipt: " + step);
      write(join(run,step+"-"+randomUUID()+".json"),JSON.stringify(r));
      return r;
    };
    const check = host("check"), old = plan.attestation.fromPluginDigest;
    if (plan.attestation.sourceOnly && (check.sourceRevision !== plan.attestation.sourceOnly.from ||
        check.candidateRevision !== plan.attestation.sourceOnly.to)) throw contextError("Host cannot verify source revisions.");
    if (check.loadedDigest !== old || check.sourceDigest !== old || digest(plan.installedPluginPath) !== old
        || check.deferredActivation !== true || check.rollbackReady !== true || check.isolatedCandidate !== true)
      throw contextError("Host cannot guarantee isolated staging and recovery.");
    verifyFiles(plan,"before");
    if (args.length) {
      unlock = false;
      transition(plan,host,()=>{
        if (digest(file) !== pin) throw contextError("Plan changed.");
        const r = exec(process.execPath,[operator,"apply","--plan",file,"--journal-root",join(run,"journal"),
          "--from-openclaw","--maintenance-barrier-id",id,"--ack-workers-paused"]);
        if (r.planId !== plan.planId || r.verifiedWorkspaceCount !== plan.workspaces.length || r.reboundWorkspaceCount !== (plan.attestation.sourceOnly ? 0 : plan.workspaces.length))
          throw contextError("Incomplete rebind receipt.");
      },mark);
      unlock = true;
    } else mark("ready");
    return {phase,run,workspaces:plan.workspaces.length,planId:plan.planId};
  } catch (e) {
    if (String(phase) === "rolled-back" && existsSync(join(run,"status.json")) &&
        JSON.parse(readFileSync(join(run,"status.json"),"utf8")).phase === "rolled-back") unlock = true;
    if (!unlock) throw new CliError("DEFERRED_PARTIAL","Inspect host and retained lock: "+run+" ("+phase+")",8);
    if (e instanceof CliError) throw e;
    throw contextError("Upgrade check failed: "+run);
  } finally { if (unlock) { if (existsSync(join(lock,"run"))) unlinkSync(join(lock,"run")); rmdirSync(lock); } }
}
