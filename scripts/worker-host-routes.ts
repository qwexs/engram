import { spawnSync } from "node:child_process";
import { join } from "node:path";

export function workerHostRoutes(kind: "project" | "peer" | "group") {
  const command = Bun.which("openclaw", {PATH: process.env.PATH});
  const failed = () => new Error("topic host route read-back failed");
  if (!command) throw failed();
  function read(bin: string, args: string[]) {
    const result = spawnSync(bin, args, { encoding: "utf8", timeout: 30000 });
    if (result.status !== 0 || result.error) throw failed();
    try { return JSON.parse(result.stdout); } catch { throw failed(); }
  }
  if (kind !== "project") {
    const snapshot = read("node", [join(import.meta.dir, "worker-route-snapshot.mjs"), command, kind]);
    if (snapshot !== null) {
      if (!snapshot?.agents?.entries || !Array.isArray(snapshot.bindings)
        || (kind === "group" && !snapshot.channels?.telegram?.groups)) throw failed();
      return snapshot;
    }
  }
  // Single-path deployments and older hosts without the public SDK.
  const get = (path: string) => read(command, ["config", "get", path]);
  return { agents: {entries: get("agents.entries")}, bindings: kind === "project" ? [] : get("bindings"),
    channels: kind === "group" ? {telegram: {groups: get("channels.telegram.groups")}} : undefined };
}
