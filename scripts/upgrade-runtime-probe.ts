import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";

export function checkRuntime(reply: any, nonce: string, expected: string) {
  if (!/^sha256:[0-9a-f]{64}$/.test(expected) ||
      reply?.schema !== "engram.observation.runtime.v1" ||
      reply.nonce !== nonce || reply.serviceStarted !== true ||
      reply.loadedDigest !== expected) throw Error("UPGRADE_RUNTIME_UNCONFIRMED");
  return { loadedDigest: reply.loadedDigest, serviceStarted: true };
}

export function probeRuntime(url: string, expected: string) {
  const nonce = randomBytes(16).toString("hex");
  const result = spawnSync("openclaw", [
    "gateway", "call", "engram.observation.runtime", "--expect-url", url,
    "--params", JSON.stringify({nonce}), "--json", "--timeout", "10000",
  ], { encoding: "utf8", timeout: 15000, maxBuffer: 65536 });
  if (result.status !== 0) throw Error("UPGRADE_RUNTIME_RPC_FAILED");
  let reply;
  try { reply = JSON.parse(result.stdout); }
  catch { throw Error("UPGRADE_RUNTIME_INVALID_JSON"); }
  return checkRuntime(reply, nonce, expected);
}

if (import.meta.main) {
  const [, , url, expected] = process.argv;
  if (!url || !expected) throw Error("Expected Gateway URL and loaded sha256 digest");
  console.log(JSON.stringify(probeRuntime(url, expected)));
}
