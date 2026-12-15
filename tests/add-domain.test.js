import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildDomainPayload } from "../hooks/_lib/domain-inject.ts";
import { resolveDomainContextSource } from "../src/context-delivery/source-adapters.ts";
import { parseCanonicalSessionKey, renderedDeliverySourceBytes } from "../src/context-delivery/contracts.ts";
import { projectSessionIndex } from "../src/memory-observation/projection.ts";
import { splitCanonicalSessionKey } from "../src/session-key.ts";

const ENGRAM_DIR = join(import.meta.dir, "..");
const ADD_DOMAIN = join(ENGRAM_DIR, "scripts", "add-domain.js");
const FAKE_QMD = process.platform === "win32"
  ? `bun "${join(import.meta.dir, "fixtures", "fake-qmd.js")}"`
  : "true";

let workspace;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "engram-add-domain-test-"));
  // Minimal engram.json — add-domain.js reads agent/agentId from it
  mkdirSync(join(workspace, "memory", "domains"), { recursive: true });
  // Initialize registry.json so add-domain sees a valid file
  // (add-domain will write to it, no need to pre-create)
});

afterEach(() => {
  if (workspace?.startsWith(tmpdir())) {
    rmSync(workspace, { recursive: true, force: true });
  }
});

function runAddDomain(args = [], env = {}) {
  const proc = Bun.spawnSync(
    ["bun", ADD_DOMAIN, ...args],
    {
      cwd: workspace,
      env: {
        ...process.env,
        ENGRAM_WORKSPACE: workspace,
        // Never let tests fall back to the operator's production QMD index.
        ENGRAM_QMD: FAKE_QMD,
        ...env,
      },
      stdout: "pipe",
      stderr: "pipe",
    }
  );
  const stdout = proc.stdout.toString();
  const stderr = proc.stderr.toString();
  return { exitCode: proc.exitCode, stdout, stderr };
}

function readRegistry() {
  const registryPath = join(workspace, "memory", "domains", "registry.json");
  return JSON.parse(readFileSync(registryPath, "utf-8"));
}

describe("fresh chat-domain structure and instruction delivery", () => {
  const cases = [
    ["topic-thread", ["--topic", "-1009999999:46", "--pending"], "telegram:group:-1009999999:topic:46", "telegram-group--1009999999-topic-46"],
    ["peer-direct", ["--peer", "100000001"], "telegram:direct:100000001", "telegram-direct-100000001"],
    ["group-direct", ["--group", "-1009999999"], "telegram:group:-1009999999", "telegram-group--1009999999"],
    ["meta-domain", ["--topic", "-1009999999:46"], "telegram:group:-1009999999:topic:46", "telegram-group--1009999999-topic-46"],
    ["meta-domain", ["--peer", "100000001"], "telegram:direct:100000001", "telegram-direct-100000001"],
  ];
  for (const [type, args, suffix, session] of cases) {
    test(`${type} ${suffix}: complete current rules through both loaders, including long UTF-8 role`, () => {
      const description = "Профильная роль $& $` $': визуальные правила и ограничения. ".repeat(12);
      const result = runAddDomain(["--domain", "fresh-chat", "--type", type, ...args, "--description", description]);
      expect(result.exitCode).toBe(0);
      const dir = join(workspace, "memory/domains/fresh-chat");
      const files = Object.fromEntries(["agents", "decisions", "status", "changelog"].map(name => [`${name}Path`, join(dir, `${name}.md`)]));
      const instructions = readFileSync(files.agentsPath, "utf8");
      for (const name of ["agents.md", "decisions.md", "status.md", "changelog.md", "README.md", "archives"]) {
        expect(existsSync(join(dir, name))).toBe(true);
        if (name.endsWith(".md")) expect(readFileSync(join(dir, name), "utf8")).not.toContain("{{");
      }
      expect(instructions).toContain(session);
      expect(splitCanonicalSessionKey(`agent:main:${suffix}`).sessionKey).toBe(session);
      expect(instructions).toContain(description);
      expect(instructions).toContain("Worker");
      expect(instructions).toContain("foreground fallback");
      expect(instructions).toContain("--workspace");
      expect(instructions).not.toContain("life//");
      expect(result.stdout).not.toContain("auto-inject в daily note");
      // Pending blocks production use. Clear ONLY the fixture's pending flag to
      // inspect the exact generated instructions through the modern resolver.
      const registry = readRegistry();
      delete registry.domains["fresh-chat"].pending;
      require("node:fs").writeFileSync(join(workspace, "memory/domains/registry.json"), JSON.stringify(registry));
      const modern = resolveDomainContextSource({ workspace, workspaceId: "main",
        scope: parseCanonicalSessionKey(`agent:main:${suffix}`), maxRenderedBytes: 12 * 1024 });
      expect(modern.status).toBe("selected");
      expect(modern.block.content).toContain(instructions.trim());
      expect(renderedDeliverySourceBytes(modern.block)).toBeLessThanOrEqual(12 * 1024);
      const sessionKind = suffix.includes(":topic:") ? "topic-thread" : suffix.includes(":direct:") ? "peer-direct" : "group-direct";
      const legacy = buildDomainPayload({ domainName: "fresh-chat", domainEntry: registry.domains["fresh-chat"],
        sessionKind, sessionLocation: sessionKind === "topic-thread" ? "-1009999999:46" : sessionKind === "peer-direct" ? "100000001" : "-1009999999",
        contentHash: "00000000", agents: { body: instructions, source: "file" }, files });
      expect(legacy).toContain(instructions.trim());
      expect(Buffer.byteLength(legacy)).toBeLessThanOrEqual(12 * 1024);
    });
  }
  test("oversized UTF-8 rules fail before scaffold, registry or QMD registration", () => {
    const result = runAddDomain(["--domain", "oversized", "--type", "topic-thread", "--topic", "-1009999999:46", "--pending", "--description", "Я".repeat(8000)]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("DOMAIN_INSTRUCTIONS_TOO_LARGE");
    expect(existsSync(join(workspace, "memory/domains/oversized"))).toBe(false);
    expect(existsSync(join(workspace, "memory/domains/registry.json"))).toBe(false);
    expect(result.stdout).not.toContain("QMD collection registered");
  });
  for (const [type, args] of [["peer-direct", ["--peer", "100000001"]], ["group-direct", ["--group", "-1009999999"]], ["meta-domain", ["--topic", "-1009999999:46"]]]) {
    test(`${type}: duplicate binding leaves no orphan scaffold or registry change`, () => {
      expect(runAddDomain(["--domain", "first", "--type", type, ...args]).exitCode).toBe(0);
      const path = join(workspace, "memory/domains/registry.json");
      const before = readFileSync(path, "utf8");
      const result = runAddDomain(["--domain", "duplicate", "--type", type, ...args]);
      expect(result.exitCode).toBe(1);
      expect(existsSync(join(workspace, "memory/domains/duplicate"))).toBe(false);
      expect(readFileSync(path, "utf8")).toBe(before);
    });
  }
  test("corrupt registry fails before writing files and is not reset to an empty registry", () => {
    const path = join(workspace, "memory/domains/registry.json");
    require("node:fs").writeFileSync(path, "{corrupt registry");
    const result = runAddDomain(["--domain", "new-chat", "--type", "peer-direct", "--peer", "100000001"]);
    expect(result.exitCode).toBe(1);
    expect(existsSync(join(workspace, "memory/domains/new-chat"))).toBe(false);
    expect(readFileSync(path, "utf8")).toBe("{corrupt registry");
  });
  for (const domains of [[{ existing: "must not be lost" }], "invalid", null]) {
    test(`invalid registry domains=${JSON.stringify(domains)} is preserved without scaffold writes`, () => {
      const path = join(workspace, "memory/domains/registry.json");
      const before = JSON.stringify({ domains });
      require("node:fs").writeFileSync(path, before);
      const result = runAddDomain(["--domain", "new-chat", "--type", "peer-direct", "--peer", "100000001"]);
      expect(result.exitCode).toBe(1);
      expect(existsSync(join(workspace, "memory/domains/new-chat"))).toBe(false);
      expect(readFileSync(path, "utf8")).toBe(before);
    });
  }
  test("empty legacy domains array remains compatible", () => {
    require("node:fs").writeFileSync(join(workspace, "memory/domains/registry.json"), '{"domains":[]}');
    expect(runAddDomain(["--domain", "new-chat", "--type", "peer-direct", "--peer", "100000001"]).exitCode).toBe(0);
    expect(readRegistry().domains["new-chat"].peer.chatId).toBe("100000001");
  });
  test("topic binding uniqueness normalizes signed and numeric identities before writes", () => {
    const path = join(workspace, "memory/domains/registry.json");
    const before = JSON.stringify({ domains: { first: { type: "meta-domain", topic: { chatId: -1009999999, topicId: 46 } } } });
    require("node:fs").writeFileSync(path, before);
    const result = runAddDomain(["--domain", "duplicate", "--type", "meta-domain", "--topic", "1009999999:46"]);
    expect(result.exitCode).toBe(1);
    expect(existsSync(join(workspace, "memory/domains/duplicate"))).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(before);
  });
});

describe("add-domain.js — ISS-9 A7 cadenceAdaptive default", () => {
  test("explicit absolute workspace is honored from an unrelated cwd; relative targets fail before writes", () => {
    const foreign = mkdtempSync(join(tmpdir(), "engram-unrelated-caller-"));
    try {
      const run = target => Bun.spawnSync(["bun", ADD_DOMAIN, "--workspace", target, "--domain", "explicit-target", "--type", "topic-thread", "--topic", "-1009999999:49", "--pending"], {
        cwd: foreign, env: {...process.env, ENGRAM_QMD: FAKE_QMD}, stdout: "pipe", stderr: "pipe",
      });
      expect(run("relative-target").exitCode).toBe(1);
      expect(existsSync(join(foreign,"memory"))).toBe(false);
      expect(run(workspace).exitCode).toBe(0);
      expect(existsSync(join(workspace,"memory/domains/explicit-target/agents.md"))).toBe(true);
      expect(existsSync(join(foreign,"memory"))).toBe(false);
    } finally { rmSync(foreign,{recursive:true,force:true}); }
  });
  test("topic instructions use exact collections, explicit workspace and ownership-aware capture", () => {
    const result = runAddDomain(["--domain", "current-rules", "--type", "topic-thread", "--topic", "-1009999999:46", "--pending", "--description", "Topic role $& literal"]);
    expect(result.exitCode).toBe(0);
    const path = join(workspace, "memory/domains/current-rules/agents.md");
    const text = readFileSync(path, "utf8");
    expect(text).toContain(`bun '${workspace}/skills/engram/bin/engram' --workspace '${workspace}' qmd query`);
    expect(text).toContain("-c domain-current-rules -c topic-memory-current-rules");
    expect(text).toContain(`--workspace '${workspace}' --session telegram-group--1009999999-topic-46`);
    expect(text).toContain("observer-owned exact binding");
    expect(text).toContain("foreground fallback");
    expect(text).toContain("Topic role");
    expect(text).not.toContain("openclaw-memory-agent-");
    expect(text).not.toContain("{{");

    // Backfill must preserve a deliberate local override unless --force is given.
    require("node:fs").writeFileSync(path, "# local override\n");
    const script = join(ENGRAM_DIR, "scripts/backfill-domain-agents.js");
    const invoke = (args) => Bun.spawnSync(["bun", script, "--domain", "current-rules", ...args], {
      cwd: workspace, stdout: "pipe", stderr: "pipe",
      // Publication must not depend on /tmp or cross-filesystem rename.
      env: {...process.env, TMPDIR: join(workspace, "unavailable-external-tmp")},
    });
    expect(invoke([]).exitCode).toBe(0);
    expect(readFileSync(path, "utf8")).toBe("# local override\n");
    expect(invoke(["--force"]).exitCode).toBe(0);
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  test("topic command workspace quoting survives spaces, apostrophes and shell expansion characters", () => {
    rmSync(workspace, {recursive: true, force: true});
    workspace = mkdtempSync(join(tmpdir(), "engram path's $&literal-"));
    expect(runAddDomain(["--domain", "quoted", "--type", "topic-thread", "--topic", "-1009999999:47", "--pending"]).exitCode).toBe(0);
    const text = readFileSync(join(workspace, "memory/domains/quoted/agents.md"), "utf8");
    const command = text.match(/^bun .+ --workspace (.+) qmd query/m)[1];
    const proc = Bun.spawnSync(["sh", "-c", `printf '%s' ${command}`], {stdout: "pipe", stderr: "pipe"});
    expect(proc.exitCode).toBe(0);
    expect(proc.stdout.toString()).toBe(workspace);
  });

  test("non-pending topic creation fails before scaffold when Memory Worker is absent", () => {
    const { exitCode, stderr } = runAddDomain([
      "--domain", "must-be-complete",
      "--type", "topic-thread",
      "--topic", "-1009999999:99",
    ]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("требует активную topic-проекцию Memory Worker");
    expect(existsSync(join(workspace, "memory/domains/must-be-complete"))).toBe(false);
  });

  test("topic-thread domain gets cadenceAdaptive:true + windowDays:7 by default", () => {
    const { exitCode, stderr } = runAddDomain([
      "--domain", "test-topic",
      "--type", "topic-thread",
      "--topic", "-1009999999:1",
      "--pending",
      "--description", "Test topic-thread domain",
    ]);
    expect(exitCode).toBe(0);
    if (stderr) console.error("stderr:", stderr);

    const registry = readRegistry();
    expect(registry.domains["test-topic"]).toBeDefined();
    expect(registry.domains["test-topic"].type).toBe("topic-thread");
    expect(registry.domains["test-topic"].cadenceDays).toBe(2);
    expect(registry.domains["test-topic"].cadenceAdaptive).toBe(true);
    expect(registry.domains["test-topic"].cadenceAdaptiveWindowDays).toBe(7);
  });

  // ISS-9 audit 2026-07-02 — cadenceAdaptive is now topic-thread-only.
  // dev-project / cron-task have no chat session by design, so the flag would
  // be a permanent no-op there. Operators can flip it manually in registry.json
  // if a non-topic domain ever gains a topic binding.
  test("dev-project domain does NOT get cadenceAdaptive by default", () => {
    const { exitCode, stdout } = runAddDomain([
      "--domain", "test-dev",
      "--type", "dev-project",
      "--description", "Test dev-project domain",
    ]);
    expect(exitCode).toBe(0);

    const registry = readRegistry();
    expect(registry.domains["test-dev"].type).toBe("dev-project");
    expect(registry.domains["test-dev"].cadenceDays).toBe(3);
    expect(registry.domains["test-dev"].cadenceAdaptive).toBeUndefined();
    expect(registry.domains["test-dev"].cadenceAdaptiveWindowDays).toBeUndefined();
    // Output line should NOT mention cadenceAdaptive for non-topic types
    expect(stdout).not.toContain("cadenceAdaptive");
  });

  test("cron-task domain does NOT get cadenceAdaptive by default", () => {
    const { exitCode, stdout } = runAddDomain([
      "--domain", "test-cron",
      "--type", "cron-task",
      "--description", "Test cron-task domain",
    ]);
    expect(exitCode).toBe(0);

    const registry = readRegistry();
    expect(registry.domains["test-cron"].type).toBe("cron-task");
    expect(registry.domains["test-cron"].cadenceDays).toBe(1);
    expect(registry.domains["test-cron"].cadenceAdaptive).toBeUndefined();
    expect(registry.domains["test-cron"].cadenceAdaptiveWindowDays).toBeUndefined();
    expect(stdout).not.toContain("cadenceAdaptive");
  });

  test("output advertises cadenceAdaptive in registry summary line (topic-thread only)", () => {
    const { exitCode, stdout } = runAddDomain([
      "--domain", "test-advert",
      "--type", "topic-thread",
      "--topic", "-1009999999:2",
      "--pending",
    ]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("cadenceAdaptive=7d");
  });

  test("operator can override cadenceAdaptive via later registry edit (smoke)", () => {
    const { exitCode } = runAddDomain([
      "--domain", "test-override",
      "--type", "topic-thread",
      "--topic", "-1009999999:3",
      "--pending",
    ]);
    expect(exitCode).toBe(0);

    // Edit registry.json to disable adaptive for this domain
    const registryPath = join(workspace, "memory", "domains", "registry.json");
    const registry = JSON.parse(readFileSync(registryPath, "utf-8"));
    registry.domains["test-override"].cadenceAdaptive = false;
    require("node:fs").writeFileSync(registryPath, JSON.stringify(registry, null, 2) + "\n");

    const reread = JSON.parse(readFileSync(registryPath, "utf-8"));
    expect(reread.domains["test-override"].cadenceAdaptive).toBe(false);
    // cadenceAdaptiveWindowDays preserved for re-enable later
    expect(reread.domains["test-override"].cadenceAdaptiveWindowDays).toBe(7);
  });

  test("scanDomains picks up default cadenceAdaptive=true on a fresh topic-thread domain", () => {
    const { exitCode } = runAddDomain([
      "--domain", "scan-test",
      "--type", "topic-thread",
      "--topic", "-1009999999:42",
      "--pending",
    ]);
    expect(exitCode).toBe(0);

    // This fixture uses --pending because it has no live Worker projection;
    // clear the bootstrap-only flag before exercising the active-domain scan.
    const registryPath = join(workspace, "memory", "domains", "registry.json");
    const registry = JSON.parse(readFileSync(registryPath, "utf-8"));
    delete registry.domains["scan-test"].pending;
    require("node:fs").writeFileSync(registryPath, JSON.stringify(registry, null, 2) + "\n");

    // Write minimal daily-note (lastCheckedAt suppression needs cadenceDays=2 so today < 2 days)
    const agentDir = join(workspace, "memory", "agent-agent-main");
    const sessionDir = join(agentDir, "telegram-group--1009999999-topic-42");
    mkdirSync(sessionDir, { recursive: true });
    const today = new Date().toISOString().split("T")[0];
    require("node:fs").writeFileSync(
      join(sessionDir, `${today}.md`),
      `# ${today}\n\n## Events\n\n- test event\n\n## Decisions\n\n## Next\n\n`
    );

    // Also seed a domain dir so scanDomains doesn't flag it as missing
    const domainDir = join(workspace, "memory", "domains", "scan-test");
    mkdirSync(domainDir, { recursive: true });
    require("node:fs").writeFileSync(join(domainDir, "decisions.md"), "# decisions\n");
    require("node:fs").writeFileSync(join(domainDir, "status.md"), "# status\n");
    require("node:fs").writeFileSync(join(domainDir, "changelog.md"), `# changelog\n`);

    const proc = Bun.spawnSync(
      ["bun", join(ENGRAM_DIR, "scripts", "domains-runner.js"), "--workspace", workspace, "--dry-run"],
      { cwd: workspace, env: { ...process.env, ENGRAM_WORKSPACE: workspace }, stdout: "pipe", stderr: "pipe" }
    );
    expect(proc.exitCode).toBe(0);
    const scan = JSON.parse(proc.stdout.toString());
    const dom = scan.domains.find((d) => d.name === "scan-test");
    expect(dom).toBeDefined();
    // cadenceAdaptive should be populated (object), not null
    expect(dom.cadenceAdaptive).not.toBeNull();
    expect(dom.cadenceAdaptive.windowDays).toBe(7);
  });
});

describe("add-domain.js — meta-domain type", () => {
  test("meta-domain with --topic binding creates registry entry with qmdCollections", () => {
    const { exitCode, stderr } = runAddDomain([
      "--domain", "managers-general",
      "--type", "meta-domain",
      "--topic", "-1009999999:1",
      "--qmd-collections", "managers-memory,managers-domains,projectA-memory",
      "--description", "General meta-domain for managers",
    ]);
    expect(exitCode).toBe(0);
    if (stderr) console.error("stderr:", stderr);

    const registry = readRegistry();
    const entry = registry.domains["managers-general"];
    expect(entry).toBeDefined();
    expect(entry.type).toBe("meta-domain");
    expect(entry.metaDomain).toBe(true);
    expect(entry.qmdCollections).toEqual(["managers-memory", "managers-domains", "projectA-memory"]);
    expect(entry.topic).toEqual({ chatId: "-1009999999", topicId: "1" });
    expect(entry.cadenceDays).toBe(2);
    expect(entry.staleAfterDays).toBe(90);
    expect(entry.cadenceAdaptive).toBe(true);
    expect(entry.cadenceAdaptiveWindowDays).toBe(7);
  });

  test("meta-domain with --peer binding creates registry entry", () => {
    const { exitCode, stderr } = runAddDomain([
      "--domain", "alice-general",
      "--type", "meta-domain",
      "--peer", "100000001",
      "--qmd-collections", "alice-memory,managers-memory",
      "--description", "Executive A meta-domain",
    ]);
    expect(exitCode).toBe(0);
    if (stderr) console.error("stderr:", stderr);

    const registry = readRegistry();
    const entry = registry.domains["alice-general"];
    expect(entry).toBeDefined();
    expect(entry.type).toBe("meta-domain");
    expect(entry.metaDomain).toBe(true);
    expect(entry.peer).toEqual({ chatId: "100000001" });
    expect(entry.qmdCollections).toEqual(["alice-memory", "managers-memory"]);
  });

  test("meta-domain without --qmd-collections creates entry with no qmdCollections field", () => {
    const { exitCode } = runAddDomain([
      "--domain", "bare-meta",
      "--type", "meta-domain",
      "--peer", "12345",
      "--description", "Bare meta-domain without qmd-collections",
    ]);
    expect(exitCode).toBe(0);

    const registry = readRegistry();
    const entry = registry.domains["bare-meta"];
    expect(entry).toBeDefined();
    expect(entry.metaDomain).toBe(true);
    expect(entry.qmdCollections).toBeUndefined();
  });

  test("meta-domain creates domain files (README, decisions, status, changelog, agents)", () => {
    const { exitCode } = runAddDomain([
      "--domain", "files-meta",
      "--type", "meta-domain",
      "--peer", "12345",
      "--qmd-collections", "coll1",
      "--description", "File structure test",
    ]);
    expect(exitCode).toBe(0);

    const domainDir = join(workspace, "memory", "domains", "files-meta");
    expect(existsSync(join(domainDir, "README.md"))).toBe(true);
    expect(existsSync(join(domainDir, "decisions.md"))).toBe(true);
    expect(existsSync(join(domainDir, "status.md"))).toBe(true);
    expect(existsSync(join(domainDir, "changelog.md"))).toBe(true);
    expect(existsSync(join(domainDir, "agents.md"))).toBe(true);
  });

  test("meta-domain without binding (no --topic/--peer/--group) still works", () => {
    const { exitCode } = runAddDomain([
      "--domain", "unbound-meta",
      "--type", "meta-domain",
      "--qmd-collections", "coll1,coll2",
      "--description", "Unbound meta-domain",
    ]);
    expect(exitCode).toBe(0);

    const registry = readRegistry();
    expect(registry.domains["unbound-meta"]).toBeDefined();
    expect(registry.domains["unbound-meta"].topic).toBeUndefined();
    expect(registry.domains["unbound-meta"].peer).toBeUndefined();
    expect(registry.domains["unbound-meta"].group).toBeUndefined();
  });

  test("auto-propagation: new domain adds its collection to existing meta-domain", () => {
    // First create a meta-domain
    const { exitCode: metaExit } = runAddDomain([
      "--domain", "existing-meta",
      "--type", "meta-domain",
      "--peer", "99999",
      "--qmd-collections", "some-collection",
      "--description", "Existing meta-domain",
    ]);
    expect(metaExit).toBe(0);

    // Now add a new topic-thread domain — should auto-propagate domain-new-topic
    const { exitCode: newExit } = runAddDomain([
      "--domain", "new-topic",
      "--type", "topic-thread",
      "--topic", "-1009999999:5",
      "--pending",
      "--description", "New topic domain",
    ]);
    expect(newExit).toBe(0);

    const registry = readRegistry();
    const meta = registry.domains["existing-meta"];
    expect(meta.qmdCollections).toContain("domain-new-topic");
  });

  test("auto-propagation: does not duplicate existing collections", () => {
    // Create meta-domain with domain-already-there in qmdCollections
    const { exitCode: metaExit } = runAddDomain([
      "--domain", "dedup-meta",
      "--type", "meta-domain",
      "--peer", "88888",
      "--qmd-collections", "domain-already-there",
      "--description", "Dedup test meta",
    ]);
    expect(metaExit).toBe(0);

    // Create a domain named "already-there" — domain-already-there already in list
    const { exitCode: newExit } = runAddDomain([
      "--domain", "already-there",
      "--type", "topic-thread",
      "--topic", "-1009999999:6",
      "--pending",
      "--description", "Already there",
    ]);
    expect(newExit).toBe(0);

    const registry = readRegistry();
    const meta = registry.domains["dedup-meta"];
    const count = meta.qmdCollections.filter(c => c === "domain-already-there").length;
    expect(count).toBe(1);
  });

  test("auto-propagation: meta-domain does not propagate to itself", () => {
    // Create a meta-domain, then create another domain — meta should not
    // add its own collection to itself via propagation from non-meta domains
    const { exitCode: metaExit } = runAddDomain([
      "--domain", "self-meta",
      "--type", "meta-domain",
      "--peer", "77777",
      "--qmd-collections", "base-coll",
      "--description", "Self meta",
    ]);
    expect(metaExit).toBe(0);

    // Create another meta-domain — should NOT propagate to the first meta
    // (meta-domains only receive propagation from non-meta domain creation)
    const { exitCode: newMetaExit } = runAddDomain([
      "--domain", "other-meta",
      "--type", "meta-domain",
      "--peer", "66666",
      "--qmd-collections", "other-coll",
      "--description", "Other meta",
    ]);
    expect(newMetaExit).toBe(0);

    const registry = readRegistry();
    const selfMeta = registry.domains["self-meta"];
    // self-meta should NOT have domain-other-meta (meta-domains don't propagate to each other)
    expect(selfMeta.qmdCollections).not.toContain("domain-other-meta");
  });
});

describe("add-domain.js — meta-domain validation", () => {
  test("rejects invalid --qmd-collections with empty entries (parses to valid array)", () => {
    const { exitCode } = runAddDomain([
      "--domain", "empty-coll",
      "--type", "meta-domain",
      "--peer", "55555",
      "--qmd-collections", "coll1,,coll2,", // empty entries should be filtered
      "--description", "Empty entries test",
    ]);
    expect(exitCode).toBe(0);

    const registry = readRegistry();
    const entry = registry.domains["empty-coll"];
    expect(entry.qmdCollections).toEqual(["coll1", "coll2"]); // empty strings filtered
  });
});

describe("project session domain provisioning", () => {
  const args = ["--domain", "alpha", "--type", "dev-project", "--session-domain"];
  const registryPath = () => join(workspace, "memory/domains/registry.json");
  const qmd = () => ({
    ENGRAM_QMD: process.execPath,
    FAKE_QMD_LOG: join(workspace, "qmd.log"),
    XDG_CACHE_HOME: join(workspace, "cache"),
  });

  beforeEach(async () => {
    await Bun.write(join(workspace, "engram.json"), JSON.stringify({
      agent: "agent-team", workspace: { id: "team" },
      qmd: { index: "lab", collections: ["domain-alpha"], commandArgs: [join(import.meta.dir, "fixtures/fake-qmd.js")] },
    }));
    await Bun.write(registryPath(), JSON.stringify({
      domains: { shared: { type: "meta-domain", metaDomain: true, qmdCollections: ["shared"] } },
    }));
  });

  test("many session keys register one collection and do not widen meta-domain access", () => {
    const keys = ["agent:team:thread:1", "agent:team:thread:2"];
    const result = runAddDomain(["--domain", "alpha", ...keys.flatMap(key => ["--session-key", key])], qmd());
    expect(result.exitCode).toBe(0);
    expect(readRegistry().domains.alpha.sessionKeys).toEqual(keys);
    expect(readRegistry().domains.shared.qmdCollections).toEqual(["shared"]);
    expect(JSON.parse(readFileSync(qmd().FAKE_QMD_LOG, "utf8"))).toContain("domain-alpha");
  });

  test("registers only the domain collection, then accepts real keys in the same domain", async () => {
    mkdirSync(join(workspace, "life/projects/alpha"), { recursive: true });
    const result = runAddDomain([...args, "--kg-entity", "projects/alpha"], qmd());
    expect(result.exitCode).toBe(0);
    const registry = readRegistry();
    expect(registry.domains.shared.qmdCollections).toEqual(["shared"]);
    expect(registry.domains.alpha.sessionKeys).toBeUndefined();
    expect(projectSessionIndex(workspace, "team", ["alpha"]).bindings).toEqual([]);
    expect(JSON.parse(readFileSync(qmd().FAKE_QMD_LOG, "utf8"))).toEqual([
      "--index", "lab", "collection", "add", join(workspace, "memory/domains/alpha"),
      "--name", "domain-alpha", "--mask", "**/*.md",
    ]);
    const keys = ["agent:team:thread:1", "agent:team:thread:2"];
    registry.domains.alpha.sessionKeys = keys;
    await Bun.write(registryPath(), JSON.stringify(registry));
    const bindings = projectSessionIndex(workspace, "team", ["alpha"]).bindings;
    expect(bindings.map(b => b.runtimeSessionKey)).toEqual(keys);
    expect(bindings.every(b => b.scopeId === "domain:team:alpha")).toBe(true);
  });

  const route = ["--session-sender", "space", "--session-ref", "a".repeat(32)];

  test("a shared sender prepares independent project domains before either first session", () => {
    const config = readFileSync(join(workspace, "engram.json"), "utf8");
    expect(runAddDomain([...args, ...route], qmd()).exitCode).toBe(0);
    const beta = ["--domain", "beta", "--session-domain"];
    const first = readRegistry();
    expect(runAddDomain([...beta, "--gateway-profile", "space"], qmd()).exitCode).not.toBe(0);
    expect(runAddDomain([...beta, ...route], qmd()).exitCode).not.toBe(0);
    expect(readRegistry()).toEqual(first);
    expect(runAddDomain([...beta, ...route.slice(0, -1), "b".repeat(32)], qmd()).exitCode).toBe(0);
    const index = projectSessionIndex(workspace, "team", ["alpha", "beta"]);
    expect(index.bindings).toEqual([]);
    expect([...index.profiles.values()]).toEqual(["a", "b"].map(c => ({
      id: "space", keys: [], routeRef: c.repeat(32),
    })));
    expect(readRegistry().domains.shared.qmdCollections).toEqual(["shared"]);
    expect(readFileSync(join(workspace, "engram.json"), "utf8")).toBe(config);
    const calls = readFileSync(qmd().FAKE_QMD_LOG, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(calls.map(call => call[call.indexOf("--name") + 1])).toEqual(["domain-alpha", "domain-beta"]);
  });

  test("rejects incomplete or conflicting routes before creating collections", async () => {
    const registry = readRegistry();
    registry.domains.old = { type: "dev-project", enabled: false, sessionRoute: { sender: "past", ref: "d".repeat(32) } };
    registry.domains.single = { type: "dev-project", gatewayProfileId: "alice" };
    await Bun.write(registryPath(), JSON.stringify(registry));
    for (const extra of [
      route.slice(0, 2), route.slice(2), [...route, "--gateway-profile", "bob"],
      [...route, "--session-ref", "b".repeat(32)], [...route, "--session-sender", "other"],
      ["--session-sender", "gateway-owner", ...route.slice(2)],
      ["--session-sender", "alice", ...route.slice(2)],
      [...route.slice(0, -1), "d".repeat(32)], [...route.slice(0, -1), "A".repeat(32)],
    ]) expect(runAddDomain([...args, ...extra], qmd()).exitCode).not.toBe(0);
    expect(runAddDomain(["--domain", "alpha", ...route], qmd()).exitCode).not.toBe(0);
    await Bun.write(join(workspace, "engram.json"), JSON.stringify({ agent: "agent-main", workspace: { id: "main" } }));
    expect(runAddDomain([...args, ...route], qmd()).exitCode).not.toBe(0);
    expect(readRegistry()).toEqual(registry);
    expect(existsSync(qmd().FAKE_QMD_LOG)).toBe(false);
  });

  test("opts in one personal profile per prepared domain, without guessing keys", () => {
    for (const id of ["gateway-owner", " ", "bad id"]) {
      expect(runAddDomain([...args, "--gateway-profile", id], qmd()).exitCode).not.toBe(0);
    }
    const profile = ["--gateway-profile", "alice"];
    expect(runAddDomain(["--domain", "alpha", ...profile], qmd()).exitCode).not.toBe(0);
    expect(existsSync(qmd().FAKE_QMD_LOG)).toBe(false);
    expect(runAddDomain([...args, ...profile], qmd()).exitCode).toBe(0);
    expect(readRegistry().domains.alpha.gatewayProfileId).toBe("alice");
    expect(readRegistry().domains.alpha.sessionKeys).toBeUndefined();
    expect(runAddDomain(["--domain", "beta", "--session-domain", ...profile], qmd()).exitCode).not.toBe(0);
    expect(readRegistry().domains.beta).toBeUndefined();
  });

  test("session domains allow an alias for the workspace root", () => {
    const alias = join(workspace, "alias");
    symlinkSync(workspace, alias, "junction");
    expect(runAddDomain([...args, "--workspace", alias, "--gateway-profile", "alice"], qmd()).exitCode).toBe(0);
    expect(readRegistry().domains.alpha.gatewayProfileId).toBe("alice");
  });

  test("failed registration leaves preparation retryable", () => {
    const before = readRegistry();
    const result = runAddDomain(args, { ...qmd(), FAKE_QMD_MODE: "non-zero" });
    expect(result.exitCode).not.toBe(0);
    expect(readRegistry()).toEqual(before);
    expect(runAddDomain(args, qmd()).exitCode).toBe(0);
    expect(readRegistry().domains.alpha.type).toBe("dev-project");
  });

  test("legacy dev-project still registers shared collections and updates meta-domains", () => {
    expect(runAddDomain(["--domain", "alpha"], qmd()).exitCode).toBe(0);
    expect(readRegistry().domains.shared.qmdCollections).toEqual(["shared", "domain-alpha"]);
    const calls = readFileSync(qmd().FAKE_QMD_LOG, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(calls.map(call => call[call.indexOf("--name") + 1])).toEqual(["domains", "domain-alpha"]);
  });

  test("does not adopt a nonempty directory or replace existing bindings", async () => {
    await Bun.write(join(workspace, "memory/domains/alpha/notes.md"), "existing");
    expect(runAddDomain(args, qmd()).exitCode).not.toBe(0);
    const registry = readRegistry();
    registry.domains.beta = { type: "dev-project", sessionKeys: ["agent:team:thread:1"] };
    await Bun.write(registryPath(), JSON.stringify(registry));
    expect(runAddDomain(["--domain", "beta", "--session-domain"], qmd()).exitCode).not.toBe(0);
    expect(readRegistry()).toEqual(registry);
    expect(existsSync(qmd().FAKE_QMD_LOG)).toBe(false);
  });

  test("refuses a redirected domain before registration", () => {
    const other = join(workspace, "other");
    mkdirSync(other);
    symlinkSync(other, join(workspace, "memory/domains/alpha"), "junction");
    expect(runAddDomain(args, qmd()).exitCode).not.toBe(0);
    expect(existsSync(qmd().FAKE_QMD_LOG)).toBe(false);
    expect(existsSync(join(other, "README.md"))).toBe(false);
  });

  test("preserves a concurrent registry edit during QMD registration", async () => {
    const config = await Bun.file(join(workspace, "engram.json")).json();
    const update = join(workspace, "concurrent-edit.js");
    const newer = readRegistry();
    newer.domains.shared.qmdCollections.push("other");
    await Bun.write(update, 'await Bun.write(process.env.REGISTRY, process.env.UPDATED);');
    config.qmd.commandArgs = [update];
    await Bun.write(join(workspace, "engram.json"), JSON.stringify(config));
    const result = runAddDomain(args, { ...qmd(), REGISTRY: registryPath(), UPDATED: JSON.stringify(newer) });
    expect(result.exitCode).not.toBe(0);
    expect(readRegistry()).toEqual(newer);
    expect(existsSync(join(workspace, "memory/domains/alpha/README.md"))).toBe(false);
  });

  test("rejects incompatible options before provisioning", () => {
    for (const extra of [["--type", "cron-task"], ["--session-key", "agent:team:thread:1"], ["--pending"]]) {
      expect(runAddDomain(["--domain", "alpha", "--session-domain", ...extra], qmd()).exitCode).not.toBe(0);
    }
    expect(existsSync(qmd().FAKE_QMD_LOG)).toBe(false);
    expect(readRegistry().domains.alpha).toBeUndefined();
  });
});

describe("shared domain registry writers", () => {
  const args = ["--type", "dev-project", "--domain", "alpha"];
  const registry = () => join(workspace, "memory/domains/registry.json");

  test("a conflict before commit leaves no scaffold and an ordinary retry succeeds", async () => {
    const before = { domains: { sibling: { type: "dev-project" } } };
    const after = { domains: { sibling: { type: "dev-project", sessionKeys: ["agent:team:thread:1"] } } };
    await Bun.write(registry(), JSON.stringify(before));
    // Inject a sibling write immediately after CLI preflight reads the registry.
    const preload = join(workspace, "concurrent.js");
    await Bun.write(preload, `
      import { writeFileSync } from "node:fs";
      const parse = JSON.parse;
      JSON.parse = (text, reviver) => {
        const value = parse(text, reviver);
        if (value?.domains?.sibling) {
          JSON.parse = parse;
          writeFileSync(process.env.REGISTRY, process.env.UPDATED);
        }
        return value;
      };
    `);
    const result = Bun.spawnSync(["bun", "--preload", preload, ADD_DOMAIN, ...args], {
      cwd: workspace, env: { ...process.env, ENGRAM_WORKSPACE: workspace, ENGRAM_QMD: FAKE_QMD,
        REGISTRY: registry(), UPDATED: JSON.stringify(after) },
    });
    expect(result.exitCode).not.toBe(0);
    expect(readRegistry()).toEqual(after);
    expect(existsSync(join(workspace, "memory/domains/alpha"))).toBe(false);
    expect(runAddDomain(args).exitCode).toBe(0);
    expect(readRegistry().domains.sibling).toEqual(after.domains.sibling);
  });

  test("a sibling write during QMD registration preserves both the domain and meta collections", async () => {
    const update = join(workspace, "qmd-edit.js");
    await Bun.write(update, `
      const file = Bun.file(process.env.REGISTRY);
      const registry = await file.json();
      registry.domains.sibling.sessionKeys = ["agent:team:thread:1"];
      await Bun.write(file, JSON.stringify(registry));
    `);
    await Bun.write(join(workspace, "engram.json"), JSON.stringify({
      workspace: { id: "team" }, qmd: { index: "lab", collections: ["domain-alpha"], commandArgs: [update] },
    }));
    await Bun.write(registry(), JSON.stringify({ domains: {
      shared: { type: "meta-domain", metaDomain: true, qmdCollections: ["shared"] },
      sibling: { type: "dev-project" },
    } }));
    const result = runAddDomain(args, { ENGRAM_QMD: process.execPath, REGISTRY: registry(),
      XDG_CACHE_HOME: join(workspace, "cache") });
    expect(result.exitCode).toBe(0);
    const { domains } = readRegistry();
    expect(domains.alpha.type).toBe("dev-project");
    expect(domains.shared.qmdCollections).toEqual(["shared", "domain-alpha"]);
    expect(domains.sibling.sessionKeys).toEqual(["agent:team:thread:1"]);
  });

  test("a failed file write rolls back only new files, leaving an ordinary retry possible", async () => {
    const dir = join(workspace, "memory/domains/alpha");
    const blocker = join(dir, "workflow.md");
    mkdirSync(blocker, { recursive: true });
    await Bun.write(join(dir, "status.md"), "existing note");
    expect(runAddDomain(args).exitCode).not.toBe(0);
    expect(existsSync(registry())).toBe(false);
    expect(existsSync(join(dir, "README.md"))).toBe(false);
    expect(existsSync(join(dir, "decisions.md"))).toBe(false);
    expect(existsSync(blocker)).toBe(true);
    rmSync(blocker, { recursive: true });
    expect(runAddDomain(args).exitCode).toBe(0);
    expect(readFileSync(join(dir, "status.md"), "utf8")).toBe("existing note");
  });

  test("session domains reject a linked registry before QMD, dangling links are never replaced", async () => {
    const target = join(workspace, "shared.json");
    symlinkSync(target, registry());
    expect(runAddDomain(args).exitCode).not.toBe(0);
    await Bun.write(target, JSON.stringify({ domains: {} }));
    const log = join(workspace, "attempts");
    await Bun.write(join(workspace, "engram.json"), JSON.stringify({
      workspace: { id: "team" }, qmd: { index: "lab", collections: ["domain-alpha"],
        commandArgs: [join(import.meta.dir, "fixtures/fake-qmd.js")] },
    }));
    expect(runAddDomain([...args, "--session-domain", "--gateway-profile", "alice"],
      { ENGRAM_QMD: process.execPath, FAKE_QMD_LOG: log }).exitCode).not.toBe(0);
    expect(existsSync(log)).toBe(false);
    expect(realpathSync(registry())).toBe(target);
    expect(readRegistry()).toEqual({ domains: {} });
  });

  test("legacy creation and promotion update the linked registry without replacing the link", async () => {
    const target = join(workspace, "shared.json");
    await Bun.write(target, JSON.stringify({ domains: { staged: { type: "dev-project", pending: true } } }));
    await Bun.write(join(workspace, "memory/domains/staged/README.md"), "fixture");
    symlinkSync(target, registry());
    const promote = Bun.spawnSync(["bun", join(ENGRAM_DIR, "scripts/promote-domain.js"), "--domain", "staged"],
      { cwd: workspace, env: { ...process.env, ENGRAM_QMD: FAKE_QMD } });
    expect(promote.exitCode).toBe(0);
    expect((await Bun.file(target).json()).domains.staged.pending).toBeUndefined();
    expect(runAddDomain(args).exitCode).toBe(0);
    expect((await Bun.file(target).json()).domains.alpha.type).toBe("dev-project");
    expect(realpathSync(registry())).toBe(target);
  });
});
