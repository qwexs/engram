import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { sealDeliveryOwnerPolicy } from "./contracts.ts";
import { ContextDeliveryOwner } from "./owner.ts";
import { DELIVERY_OWNER_POLICY_RELATIVE_PATH } from "./policy.ts";

const roots: string[] = [];

function digest(value: string): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function write(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : `${JSON.stringify(value)}\n`);
}

function fixture() {
  const workspace = mkdtempSync(join(tmpdir(), "engram-owner-workspace-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "engram-owner-state-"));
  roots.push(workspace, stateRoot);
  write(join(workspace, "engram.json"), {
    workspace: { id: "main" },
    oll: { adaptation: { mode: "active", companyRuleStore: "${ENGRAM_STATE_ROOT}/oll/company-rules" } },
  });
  return { workspace, stateRoot };
}

function policy(mode: "shadow" | "canary") {
  return sealDeliveryOwnerPolicy({
    schema: "engram.context-delivery-owner-policy.v2",
    revision: 2,
    mode,
    canarySessionKeys: ["agent:main:telegram:direct:42"],
    caps: {
      totalBytes: 24 * 1024,
      sourceBytes: { oll: 8 * 1024, domain: 12 * 1024, session: 8 * 1024, kg: 12 * 1024 },
      minContextTokenBudget: 16_000,
    },
  });
}

function activeWorkspaceRule(workspace: string): void {
  const text = "Use compact owner test updates";
  const id = randomUUID();
  write(join(workspace, "memory-state/oll/rules", `${id}.json`), {
    schema: "oll.adaptation-rule.v1",
    id,
    workspaceId: "main",
    scope: { level: "workspace", subject: "main" },
    status: "active",
    revision: 1,
    activatedAt: "2026-09-19T00:00:00.000Z",
    expiresAt: null,
    contentDigest: digest(text),
    rule: text,
  });
}

const context = (workspace: string) => ({
  runId: "run-owner-1",
  agentId: "main",
  sessionKey: "agent:main:telegram:direct:42",
  workspaceDir: workspace,
  channel: "telegram",
  accountId: "default",
  chatId: "42",
  senderId: "42",
  trigger: "user",
  contextTokenBudget: 272_000,
});

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("context delivery owner", () => {
  test("preserves legacy as a no-op when no owner policy is installed", () => {
    const env = fixture();
    const owner = new ContextDeliveryOwner({
      stateRoot: env.stateRoot,
      resolveAgentWorkspaceDir: () => env.workspace,
    });
    expect(owner.prepare({}, context(env.workspace))).toEqual({ context: null, receipt: null });
  });

  test("observes in shadow without contributing prompt context", () => {
    const env = fixture();
    activeWorkspaceRule(env.workspace);
    write(join(env.workspace, DELIVERY_OWNER_POLICY_RELATIVE_PATH), policy("shadow"));
    const owner = new ContextDeliveryOwner({
      stateRoot: env.stateRoot,
      resolveAgentWorkspaceDir: () => env.workspace,
      now: () => "2026-09-19T00:00:00.000Z",
    });
    const result = owner.prepare({}, context(env.workspace));
    expect(result.context).toBeNull();
    expect(result.receipt?.reason).toBe("OBSERVED_WOULD_DELIVER");
    expect(result.receipt?.sources.find((source) => source.source === "oll")?.selected).toBe(true);
  });

  test("returns one prependable envelope only for the exact canary", () => {
    const env = fixture();
    activeWorkspaceRule(env.workspace);
    write(join(env.workspace, "memory/agent-main/telegram-direct-42/2026-09-19.md"), "# Daily\n\n## Events\n- exact session event\n\n## Decisions\n\n## Active Threads\n- capsule rollout\n\n## Next\n- inspect model input\n");
    write(join(env.workspace, DELIVERY_OWNER_POLICY_RELATIVE_PATH), policy("canary"));
    const owner = new ContextDeliveryOwner({
      stateRoot: env.stateRoot,
      resolveAgentWorkspaceDir: () => env.workspace,
      now: () => "2026-09-19T00:00:00.000Z",
    });
    const result = owner.prepare({}, context(env.workspace));
    expect(result.context).toContain("engram-context-delivery:v1");
    expect(result.context).toContain("Use compact owner test updates");
    expect(result.context).toContain("exact session event");
    expect(result.context).toContain("engram-session-context:v1");
    expect(result.context?.match(/engram-context-delivery:v1/g)).toHaveLength(1);
    const missed = owner.prepare({}, {
      ...context(env.workspace), runId: "run-owner-2", sessionKey: "agent:main:telegram:direct:43", chatId: "43", senderId: "43",
    });
    expect(missed.context).toBeNull();
    expect(missed.receipt?.reason).toBe("CANARY_NOT_SELECTED");
  });

  test("fails closed on host workspace disagreement and non-user triggers", () => {
    const env = fixture();
    const other = mkdtempSync(join(tmpdir(), "engram-owner-other-"));
    roots.push(other);
    const owner = new ContextDeliveryOwner({ stateRoot: env.stateRoot, resolveAgentWorkspaceDir: () => other });
    expect(owner.prepare({}, context(env.workspace))).toEqual({ context: null, receipt: null });
    const matching = new ContextDeliveryOwner({ stateRoot: env.stateRoot, resolveAgentWorkspaceDir: () => env.workspace });
    expect(matching.prepare({}, { ...context(env.workspace), trigger: "cron" })).toEqual({ context: null, receipt: null });
  });

  test("accepts an omitted optional trigger only after canonical conversation checks", () => {
    const env = fixture();
    activeWorkspaceRule(env.workspace);
    write(join(env.workspace, DELIVERY_OWNER_POLICY_RELATIVE_PATH), policy("shadow"));
    const owner = new ContextDeliveryOwner({ stateRoot: env.stateRoot, resolveAgentWorkspaceDir: () => env.workspace });
    expect(owner.prepare({}, { ...context(env.workspace), trigger: undefined }).receipt?.reason).toBe("OBSERVED_WOULD_DELIVER");
    expect(owner.prepare({}, { ...context(env.workspace), trigger: undefined, sessionKey: "agent:main:cron:1" })).toEqual({ context: null, receipt: null });
  });
});

test("project sessions share domain memory, keep exact receipt identities and never fall back to another domain", () => {
  const { workspace, stateRoot } = fixture();
  const agentId = "team";
  write(join(workspace, "engram.json"), { agent: "agent-team", workspace: { id: agentId } });
  const a = "agent:team:thread:one", b = "agent:team:thread:two", c = "agent:team:thread-one";
  const run = (script: string, ...args: string[]) => {
    const result = Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir, "../../scripts", script), "--workspace", workspace, ...args],
      { cwd: workspace, env: { PATH: process.env.PATH, HOME: stateRoot, ENGRAM_QMD: "/bin/false" } });
    if (result.exitCode) throw Error(result.stderr.toString());
  };
  run("add-domain.js", "--domain", "alpha", "--session-key", a, "--session-key", b);
  run("add-domain.js", "--domain", "beta", "--session-key", c);
  expect(() => run("add-domain.js", "--domain", "duplicate", "--session-key", a)).toThrow("already bound");
  const save = (key: string, text: string) => run("daily-note-append.js", "--session", key, "--section", "learnings", "--text", text);
  expect(() => run("daily-note-append.js", "--session", a, "--agent-id", "other",
    "--section", "events", "--text", "wrong project")).toThrow("Invalid daily owner");
  save(a, "violet-marker");
  save(c, "other-marker");
  const owner = new ContextDeliveryOwner({ stateRoot, resolveAgentWorkspaceDir: () => workspace });
  const read = (key: string, profile?: string, ref?: string) => owner.prepare({}, { agentId, sessionKey: key, workspaceDir: workspace,
    trigger: "user", channel: "openclaw", runId: "probe", contextTokenBudget: 32000 }, profile, ref);
  expect(read(a).context).toBeNull();
  const { policyDigest, ...base } = policy("shadow");
  write(join(workspace, DELIVERY_OWNER_POLICY_RELATIVE_PATH), sealDeliveryOwnerPolicy({ ...base, mode: "canary", canarySessionKeys: [a, b] }));
  expect(read(b).context).toContain("violet-marker");
  expect(read(c).context).toBeNull();
  write(join(workspace, DELIVERY_OWNER_POLICY_RELATIVE_PATH), sealDeliveryOwnerPolicy({ ...base, mode: "active", canarySessionKeys: [] }));
  expect(read(b).context).toContain("Domain: alpha");
  expect(read(b).context).toContain("violet-marker");
  expect(read(b).context).not.toContain("other-marker");
  expect(read(a).receipt?.scopeDigest).not.toEqual(read(b).receipt?.scopeDigest);
  expect(read(c).context).toContain("other-marker");
  expect(read(c).context).not.toContain("violet-marker");
  const workflow = join(workspace, "memory/domains/alpha/workflow.md");
  rmSync(workflow);
  write(join(workspace, "memory/domains/beta/workflow.md"), "private-workflow");
  symlinkSync("../beta/workflow.md", workflow);
  expect(read(b).context).not.toContain("private-workflow");
  expect(read("agent:team:thread:missing").context).toBeNull();
  expect(read("agent:else:thread:one").context).toBeNull();
  write(join(workspace, "memory/domains/registry.json"), {
    domains: { alpha: { type: "dev-project", gatewayProfileId: "alice", sessionKeys: [a] } },
  });
  expect(read(a).context).toBeNull();
  expect(read(a, "bob").context).toBeNull();
  expect(read(a, "alice").context).toContain("violet-marker");
  const shared = "agent:team:dashboard:" + randomUUID(), ref = "a".repeat(32);
  write(join(workspace, "memory/domains/registry.json"), {
    domains: { alpha: { type: "dev-project", sessionRoute: { sender: "space", ref }, sessionKeys: [shared] } },
  });
  expect(read(shared, "space").context).toBeNull();
  expect(read(shared, "space", "b".repeat(32)).context).toBeNull();
  expect(read(shared, "space", ref).context).toContain("violet-marker");
  expect(JSON.stringify(read(shared, "space", ref))).not.toContain(ref);
  for (const invalid of [{ archived: true }, { enabled: false }, { pending: true }, { sessionKeys: [a, a] }]) {
    write(join(workspace, "memory/domains/registry.json"), { domains: { alpha: { type: "dev-project", sessionKeys: [a], ...invalid } } });
    expect(read(a).context).toBeNull();
    expect(() => save(a, "blocked")).toThrow();
  }
});
