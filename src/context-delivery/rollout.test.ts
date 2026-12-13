import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultLegacyDeliveryOwnerPolicy } from "./policy.ts";
import { planDeliveryPolicyTransition, readInstalledDeliveryPolicy, writeDeliveryPolicyAtomic } from "./rollout.ts";

const roots: string[] = [];

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), "engram-context-rollout-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("context delivery policy rollout", () => {
  test("enforces shadow before canary and exact keys before active", () => {
    const legacy = defaultLegacyDeliveryOwnerPolicy();
    expect(() => planDeliveryPolicyTransition({ current: legacy, mode: "canary", canarySessionKeys: ["agent:main:main"] })).toThrow("not allowed");
    const shadow = planDeliveryPolicyTransition({ current: legacy, mode: "shadow" }).policy;
    const canary = planDeliveryPolicyTransition({ current: shadow, mode: "canary", canarySessionKeys: ["agent:main:telegram:direct:42"] }).policy;
    expect(canary.revision).toBe(3);
    expect(canary.canarySessionKeys).toEqual(["agent:main:telegram:direct:42"]);
    expect(planDeliveryPolicyTransition({ current: canary, mode: "active" }).to).toBe("active");
  });

  test("writes with compare-and-swap semantics and reads the sealed policy back", () => {
    const root = workspace();
    const legacy = readInstalledDeliveryPolicy(root);
    const shadow = planDeliveryPolicyTransition({ current: legacy, mode: "shadow" }).policy;
    expect(writeDeliveryPolicyAtomic({ workspace: root, expectedPolicyDigest: legacy.policyDigest, policy: shadow })).toEqual(shadow);
    expect(readInstalledDeliveryPolicy(root)).toEqual(shadow);
    expect(() => writeDeliveryPolicyAtomic({ workspace: root, expectedPolicyDigest: legacy.policyDigest, policy: shadow })).toThrow("changed after planning");
  });

  test("rollback to legacy clears canary keys", () => {
    const legacy = defaultLegacyDeliveryOwnerPolicy();
    const shadow = planDeliveryPolicyTransition({ current: legacy, mode: "shadow" }).policy;
    const canary = planDeliveryPolicyTransition({ current: shadow, mode: "canary", canarySessionKeys: ["agent:main:main"] }).policy;
    const rollback = planDeliveryPolicyTransition({ current: canary, mode: "legacy" }).policy;
    expect(rollback.mode).toBe("legacy");
    expect(rollback.canarySessionKeys).toEqual([]);
  });
});

test.each(["allowPromptInjection", "allowPromptModification"])("rollout installs and reads back %s", key => {
  const root = workspace();
  const script = join(import.meta.dir, "../../scripts/context-delivery-rollout.ts");
  // An isolated CLI accepts exactly one spelling. Reading the installed
  // bytes lets the actual rollout script check its normal digest contract.
  writeFileSync(join(root, "openclaw"), `#!${process.execPath}
    import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
    const [group, cmd, path, ...args] = process.argv.slice(2);
    if (group === "plugins") {
      if (cmd === "inspect") {
        if (!existsSync("index.js")) process.exit(1);
        console.log(JSON.stringify({source: process.cwd() + "/index.js", status: "loaded"}));
      } else if (cmd === "install") copyFileSync(args.at(-1) + "/index.js", "index.js");
      else if (cmd !== "enable") process.exit(2);
    } else if (group === "config" && cmd === "set") {
      const field = path.split(".").at(-1);
      if (!["allowConversationAccess", "${key}"].includes(field)) process.exit(1);
      if (!args.includes("--dry-run")) writeFileSync(field, args[0]);
    } else if (group === "config" && cmd === "get") {
      console.log(JSON.stringify({allowConversationAccess: existsSync("allowConversationAccess"), ${key}: existsSync("${key}")}));
    } else process.exit(2);
  `, { mode: 0o700 });
  const result = Bun.spawnSync([process.execPath, "--no-env-file", script, "install",
    "--workspace", root, "--ack-plugin-install"], { cwd: root, env: { PATH: root } });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(readFileSync(join(root, key), "utf8")).toBe("true");
  expect(JSON.parse(result.stdout.toString()).permissions).toEqual({ allowConversationAccess: true, allowPromptInjection: true });
});
