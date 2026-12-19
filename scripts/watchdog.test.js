/**
 * watchdog.test.js — read-only Engram workspace auditor tests.
 *
 * Fixtures are synthetic and live under os.tmpdir(). Tests run with
 * --no-core/--no-qmd unless explicitly checking CLI plumbing; this keeps the
 * auditor tests independent from local QMD/OpenClaw state.
 */

import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  auditWorkspace,
  parseQmdCollections,
  parseQmdIndexCollections,
} from "./_lib/workspace-watchdog.js";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "watchdog.js");
let workspace;
const TODAY = new Date().toISOString().slice(0, 10);

function createCleanWorkspace(root, { agent = "agent-main", project = "alpha" } = {}) {
  mkdirSync(join(root, "memory", "domains"), { recursive: true });
  mkdirSync(join(root, "memory", agent, "main"), { recursive: true });
  mkdirSync(join(root, "life", "projects", project), { recursive: true });
  writeFileSync(join(root, "engram.json"), JSON.stringify({
    schemaVersion: 1,
    workspace: { id: agent.replace(/^agent-/, "") },
    agent,
    qmd: { command: "qmd", collection: `${project}-memory` },
    oll: { scheduleOwner: "nightly", nightly: { enabled: false } },
    cron: { expectedJobName: `Heartbeat (Engram runner) — ${project}` },
  }, null, 2) + "\n");
  writeFileSync(join(root, "memory", "heartbeat-state.json"), JSON.stringify({
    lastDailyNoteCreated: { main: TODAY },
  }, null, 2) + "\n");
  mkdirSync(join(root, "memory-state", "oll"), { recursive: true });
  for (const directory of [
    "signals", "rules", "reviews", "operations", "audit",
    "handoffs/incoming", "handoffs/applied", "handoffs/rejected", "apply-journal",
  ]) {
    mkdirSync(join(root, "memory-state", "oll", directory), { recursive: true });
  }
  writeFileSync(join(root, "memory-state", "oll", "state.json"), JSON.stringify({
    schema: "oll-nightly-state.v1",
    nightlyEnabled: false,
  }, null, 2) + "\n");
  writeFileSync(join(root, "memory", "domains", "registry.json"), JSON.stringify({ domains: {} }, null, 2) + "\n");
  writeFileSync(join(root, "life", "projects", project, "items.json"), JSON.stringify({
    entityId: `projects/${project}`,
    entityType: "project",
    facts: [{
      id: "fact-1",
      fact: `${project} project exists.`,
      category: "context",
      timestamp: "2026-07-15T00:00:00.000Z",
      lastAccessed: "2026-07-15T00:00:00.000Z",
      accessCount: 0,
      confidence: 0.8,
      abstractionLevel: "episode",
      tags: [],
      status: "active",
    }],
  }, null, 2) + "\n");
}

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "engram-watchdog-test-"));
  createCleanWorkspace(workspace);
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
});

function runCli(args, hostBin) {
  const argv = hostBin ? args : [...args, "--no-routing"];
  const env = hostBin ? { ...process.env, PATH: `${hostBin}:${process.env.PATH}` } : process.env;
  const r = spawnSync("bun", [SCRIPT, ...argv], { cwd: workspace, encoding: "utf-8", env });
  return { status: r.status ?? -1, stdout: r.stdout || "", stderr: r.stderr || "" };
}

function codes(report) {
  return report.findings.map((f) => f.code);
}

describe("workspace watchdog core", () => {
  test("coordinated QMD is not diagnosed as per-heartbeat multi-collection embed", () => {
    const configPath = join(workspace, "engram.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    config.qmd.maintenance = { mode: "coordinated" };
    config.qmd.collections = ["alpha-memory", "topic-memory-alpha", "alpha-ops"];
    writeFileSync(configPath, JSON.stringify(config));
    const report = auditWorkspace(workspace, { core: false, qmd: false, hooks: false });
    expect(codes(report)).not.toContain("WD-QMD-014");
    expect(codes(report)).not.toContain("WD-QMD-009");
  });

  test("Memory Worker malformed projection is included in the main audit", () => {
    const root = join(workspace, "memory-state", "memory-observation");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "projection.json"), "{invalid");
    const report = auditWorkspace(workspace, { core: false, qmd: false, hooks: false });
    expect(codes(report)).toContain("WD-MW-005");
    expect(report.status).toBe("error");
  });

  test("active KG v3 missing authority is included in the main audit", () => {
    mkdirSync(join(workspace, "life", "v3"), { recursive: true });
    const report = auditWorkspace(workspace, { core: false, qmd: false, hooks: false });
    expect(codes(report)).toContain("WD-KGV3-001");
    expect(report.status).toBe("error");
  });

  test("clean synthetic workspace is ok when core/qmd checks are skipped", () => {
    const report = auditWorkspace(workspace, { core: false, qmd: false, hooks: false });
    expect(report.status).toBe("ok");
    expect(report.summary).toMatchObject({ errors: 0, warnings: 0, readOnly: true, fixed: 0 });
  });

  test("reports legacy OLL admission before cutover", () => {
    const configPath = join(workspace, "engram.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    delete config.oll;
    writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n");
    const report = auditWorkspace(workspace, { core: false, qmd: false, hooks: false });
    expect(codes(report)).toContain("WD-OLL-010");
  });

  test("reports deprecated heartbeat state and active legacy records after cutover", () => {
    writeFileSync(join(workspace, "memory", "heartbeat-state.json"), JSON.stringify({
      lastDailyNoteCreated: { main: "2026-07-15" },
      lastRethink: "2026-07-15T00:00:00.000Z",
      subagentRuns: { "hb-rethink": { status: "queued" } },
    }, null, 2) + "\n");
    const spawns = join(workspace, "workspace", "ops", "heartbeat-spawns");
    mkdirSync(spawns, { recursive: true });
    writeFileSync(join(spawns, "legacy.json"), JSON.stringify({
      phase: "hb-rethink",
      status: "queued",
      createdAt: "2026-07-15T00:00:00.000Z",
    }, null, 2) + "\n");
    const report = auditWorkspace(workspace, { core: false, qmd: false, hooks: false });
    expect(codes(report)).toContain("WD-OLL-011");
    expect(codes(report)).toContain("WD-OLL-013");
  });

  test("does not recommend legacy OLL remediation after nightly cutover", () => {
    writeFileSync(join(workspace, "memory", "heartbeat-state.json"), JSON.stringify({
      lastDailyNoteCreated: { main: "2026-07-15" },
      rethinkCount: 2,
      rethinkInProgress: true,
      rethinkStartedAt: "2026-07-15T00:00:00.000Z",
      rethink2InProgress: true,
      rethink2StartedAt: "2026-07-15T00:00:00.000Z",
      autoresearchInProgress: true,
      autoresearchStartedAt: "2026-07-15T00:00:00.000Z",
    }, null, 2) + "\n");
    const report = auditWorkspace(workspace, { core: false, qmd: false, hooks: false });
    const legacyRemediationCodes = new Set([
      "WD-OLL-001", "WD-OLL-002", "WD-OLL-003", "WD-OLL-004", "WD-OLL-005",
      "WD-OLL-007", "WD-OLL-008", "WD-OLL-009",
    ]);
    expect(codes(report).filter((code) => legacyRemediationCodes.has(code))).toEqual([]);
    expect(codes(report)).toContain("WD-OLL-011");
  });

  test("reports foreign or QMD-visible managed adaptation artifacts", () => {
    writeFileSync(join(workspace, "memory-state", "oll", "signals", "foreign.json"), JSON.stringify({
      schema: "oll.adaptation-signal.v1",
      workspaceId: "other",
    }, null, 2) + "\n");
    writeFileSync(join(workspace, "memory-state", "oll", "audit", "evidence.md"), "must not be indexed\n");
    const report = auditWorkspace(workspace, { core: false, qmd: false, hooks: false });
    expect(report.findings.filter((finding) => finding.code === "WD-OLL-014")).toHaveLength(2);
  });

  test("requires a matching rollout projection before nightly or active mode is accepted", () => {
    const configPath = join(workspace, "engram.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    config.oll.nightly.enabled = true;
    config.oll.adaptation = { mode: "active" };
    writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n");
    writeFileSync(join(workspace, "memory-state", "oll", "state.json"), JSON.stringify({
      schema: "oll-nightly-state.v1",
      nightlyEnabled: true,
    }, null, 2) + "\n");
    let report = auditWorkspace(workspace, { core: false, qmd: false, hooks: false });
    expect(codes(report)).toContain("WD-OLL-015");

    writeFileSync(join(workspace, "memory-state", "oll", "rollout.json"), JSON.stringify({
      schema: "oll.workspace-rollout-state.v1",
      workspaceId: "main",
      releaseId: "11111111-1111-4111-8111-111111111111",
      rolloutBatchId: "pr7-test",
      targetMode: "active",
      status: "active",
      schedulerJobId: "nightly-test",
      schedulerPayloadRevision: `sha256:${"a".repeat(64)}`,
      updatedAt: "2026-08-12T00:00:00.000Z",
      revision: 1,
    }, null, 2) + "\n");
    report = auditWorkspace(workspace, { core: false, qmd: false, hooks: false });
    expect(codes(report)).not.toContain("WD-OLL-015");
  });

  test("detects registry domain without folder", () => {
    writeFileSync(join(workspace, "memory", "domains", "registry.json"), JSON.stringify({
      domains: {
        missing: { type: "dev-project", description: "Missing folder" },
      },
    }, null, 2) + "\n");
    const report = auditWorkspace(workspace, { core: false, qmd: false, hooks: false });
    expect(report.status).toBe("error");
    expect(codes(report)).toContain("WD-DOMAIN-001");
  });

  test("detects folder without registry entry", () => {
    mkdirSync(join(workspace, "memory", "domains", "orphan"), { recursive: true });
    const report = auditWorkspace(workspace, { core: false, qmd: false, hooks: false });
    expect(report.status).toBe("warn");
    expect(codes(report)).toContain("WD-DOMAIN-002");
  });

  test("meta-domain coverage accepts aggregate domains collection", () => {
    writeFileSync(join(workspace, "memory", "domains", "registry.json"), JSON.stringify({
      domains: {
        general: {
          type: "meta-domain",
          topic: { chatId: "-1001", topicId: "1" },
          qmdCollections: ["alpha-memory", "alpha-domains"],
        },
        child: {
          type: "topic-thread",
          topic: { chatId: "-1001", topicId: "2" },
        },
      },
    }, null, 2) + "\n");
    mkdirSync(join(workspace, "memory", "domains", "general"), { recursive: true });
    mkdirSync(join(workspace, "memory", "domains", "child"), { recursive: true });
    const report = auditWorkspace(workspace, { core: false, qmd: false, hooks: false });
    expect(codes(report)).not.toContain("WD-DOMAIN-006");
  });

  test("meta-domain accepts peer or group binding without requiring topic", () => {
    writeFileSync(join(workspace, "memory", "domains", "registry.json"), JSON.stringify({
      domains: {
        peer_meta: {
          type: "meta-domain",
          peer: { id: "42" },
          qmdCollections: ["alpha-memory"],
        },
        group_meta: {
          type: "meta-domain",
          group: { id: "-1001" },
          qmdCollections: ["alpha-memory"],
        },
      },
    }, null, 2) + "\n");
    mkdirSync(join(workspace, "memory", "domains", "peer_meta"), { recursive: true });
    mkdirSync(join(workspace, "memory", "domains", "group_meta"), { recursive: true });
    const report = auditWorkspace(workspace, { core: false, qmd: false, hooks: false });
    expect(report.findings.filter((f) => f.code === "WD-DOMAIN-004")).toHaveLength(0);
  });

  test("meta-domain coverage warns when child domain is neither explicit nor aggregate-covered", () => {
    writeFileSync(join(workspace, "memory", "domains", "registry.json"), JSON.stringify({
      domains: {
        general: {
          type: "meta-domain",
          topic: { chatId: "-1001", topicId: "1" },
          qmdCollections: ["alpha-memory"],
        },
        child: {
          type: "topic-thread",
          topic: { chatId: "-1001", topicId: "2" },
        },
      },
    }, null, 2) + "\n");
    mkdirSync(join(workspace, "memory", "domains", "general"), { recursive: true });
    mkdirSync(join(workspace, "memory", "domains", "child"), { recursive: true });
    const report = auditWorkspace(workspace, { core: false, qmd: false, hooks: false });
    expect(codes(report)).toContain("WD-DOMAIN-006");
    const finding = report.findings.find((f) => f.code === "WD-DOMAIN-006");
    expect(finding.details.expectedCollection).toBe("domain-child");
  });

  test("warns when meta-domain vertical access has no qmd.collections maintenance allowlist", () => {
    writeFileSync(join(workspace, "memory", "domains", "registry.json"), JSON.stringify({
      domains: {
        general: {
          type: "meta-domain",
          topic: { chatId: "-1001", topicId: "1" },
          qmdCollections: ["alpha-memory", "child-memory"],
        },
      },
    }, null, 2) + "\n");
    mkdirSync(join(workspace, "memory", "domains", "general"), { recursive: true });
    const report = auditWorkspace(workspace, { core: false, qmd: false, hooks: false });
    expect(codes(report)).toContain("WD-QMD-008");
  });

  test("warns when qmd.collections includes vertical child access collections", () => {
    writeFileSync(join(workspace, "engram.json"), JSON.stringify({
      agent: "agent-main",
      qmd: {
        command: "qmd",
        collection: "alpha-memory",
        collections: ["alpha-memory", "alpha-domains", "child-memory"],
      },
      cron: { expectedJobName: "Heartbeat (Engram runner) — alpha" },
    }, null, 2) + "\n");
    writeFileSync(join(workspace, "memory", "domains", "registry.json"), JSON.stringify({
      domains: {
        general: {
          type: "meta-domain",
          topic: { chatId: "-1001", topicId: "1" },
          qmdCollections: ["alpha-memory", "alpha-domains", "child-memory"],
        },
      },
    }, null, 2) + "\n");
    mkdirSync(join(workspace, "memory", "domains", "general"), { recursive: true });
    const report = auditWorkspace(workspace, { core: false, qmd: false, hooks: false });
    expect(codes(report)).toContain("WD-QMD-009");
    const finding = report.findings.find((f) => f.code === "WD-QMD-009");
    expect(finding.details.collections).toEqual(["child-memory"]);
  });

  test("accepts qmd.collections limited to self-owned maintenance collections", () => {
    writeFileSync(join(workspace, "engram.json"), JSON.stringify({
      agent: "agent-main",
      qmd: {
        command: "qmd",
        collection: "alpha-memory",
        collections: ["alpha-memory", "alpha-domains", "domain-general"],
      },
      cron: { expectedJobName: "Heartbeat (Engram runner) — alpha" },
    }, null, 2) + "\n");
    writeFileSync(join(workspace, "memory", "domains", "registry.json"), JSON.stringify({
      domains: {
        general: {
          type: "meta-domain",
          topic: { chatId: "-1001", topicId: "1" },
          qmdCollections: ["alpha-memory", "alpha-domains", "child-memory"],
        },
      },
    }, null, 2) + "\n");
    mkdirSync(join(workspace, "memory", "domains", "general"), { recursive: true });
    const report = auditWorkspace(workspace, { core: false, qmd: false, hooks: false });
    expect(codes(report)).not.toContain("WD-QMD-008");
    expect(codes(report)).not.toContain("WD-QMD-009");
  });

  test("accepts custom-named maintenance collections owned by the audited workspace", () => {
    writeFileSync(join(workspace, "engram.json"), JSON.stringify({
      agent: "agent-alpha",
      qmd: {
        command: "qmd",
        index: "alpha",
        workspaceKgCollection: "alpha-life",
        collections: ["alpha-life", "alpha-outline", "child-topic-memory"],
      },
      cron: { expectedJobName: "Heartbeat (Alpha Engram runner)" },
    }, null, 2) + "\n");
    writeFileSync(join(workspace, "memory", "domains", "registry.json"), JSON.stringify({
      domains: {
        general: {
          type: "meta-domain",
          topic: { chatId: "-1001", topicId: "1" },
          qmdCollections: ["alpha-life", "alpha-outline", "child-topic-memory"],
        },
      },
    }, null, 2) + "\n");
    mkdirSync(join(workspace, "memory", "domains", "general"), { recursive: true });
    mkdirSync(join(workspace, ".qmd"), { recursive: true });
    writeFileSync(join(workspace, ".qmd", "index.yml"), `collections:
  alpha-life:
    path: ${join(workspace, "life")}
    pattern: "**/*.md"
  alpha-outline:
    path: ${join(workspace, "docs")}
    pattern: "**/*.md"
  child-topic-memory:
    path: ${join(workspace, "memory", "agent-alpha", "topic-2")}
    pattern: "**/*.md"
models:
  embed: test
`);

    const report = auditWorkspace(workspace, { core: false, qmd: false, hooks: false });
    expect(codes(report)).not.toContain("WD-QMD-009");
  });

  test("warns when heartbeat qmd embed can cover only the first configured collection", () => {
    writeFileSync(join(workspace, "engram.json"), JSON.stringify({
      agent: "agent-main",
      qmd: {
        command: "qmd",
        collection: "alpha-memory",
        collections: ["alpha-memory", "life", "alpha-domains"],
      },
      cron: { expectedJobName: "Heartbeat (Engram runner) — alpha" },
    }, null, 2) + "\n");

    const qmdList = `Collections (3):

alpha-memory (qmd://alpha-memory/)
  Files:    3

life (qmd://life/)
  Files:    2

alpha-domains (qmd://alpha-domains/)
  Files:    4
`;
    const report = auditWorkspace(workspace, {
      core: false,
      qmd: true,
      hooks: false,
      qmdListStdout: qmdList,
      qmdCapabilitiesStdout: JSON.stringify({ schema: "qmd.capabilities.v1", embed: { multipleCollections: false } }),
    });
    const finding = report.findings.find((f) => f.code === "WD-QMD-014");
    expect(finding).toBeTruthy();
    expect(finding.details).toEqual({
      embeddedCollection: "alpha-memory",
      uncoveredCollections: ["life", "alpha-domains"],
      configuredCollections: ["alpha-memory", "life", "alpha-domains"],
      capabilitySchema: "qmd.capabilities.v1",
      multipleCollections: false,
    });
  });

  test("accepts multiple heartbeat collections when QMD reports support", () => {
    writeFileSync(join(workspace, "engram.json"), JSON.stringify({
      agent: "agent-main",
      qmd: { collections: ["alpha-memory", "life", "alpha-domains"] },
    }, null, 2) + "\n");
    const qmdList = ["alpha-memory", "life", "alpha-domains"]
      .map((name) => `${name} (qmd://${name}/)\n  Files:    1`)
      .join("\n\n");

    const report = auditWorkspace(workspace, {
      core: false,
      qmd: true,
      hooks: false,
      qmdListStdout: `Collections (3):\n\n${qmdList}\n`,
      qmdCapabilitiesStdout: JSON.stringify({
        schema: "qmd.capabilities.v1",
        embed: { multipleCollections: true, indexScopedLock: true, structuredOutput: true },
      }),
    });
    expect(codes(report)).not.toContain("WD-QMD-014");
  });

  test("does not warn about qmd embed coverage for a single maintenance collection", () => {
    writeFileSync(join(workspace, "engram.json"), JSON.stringify({
      agent: "agent-main",
      qmd: {
        command: "qmd",
        collection: "alpha-memory",
        collections: ["alpha-memory"],
      },
      cron: { expectedJobName: "Heartbeat (Engram runner) — alpha" },
    }, null, 2) + "\n");

    const qmdList = `Collections (1):

alpha-memory (qmd://alpha-memory/)
  Files:    3
`;
    const report = auditWorkspace(workspace, { core: false, qmd: true, hooks: false, qmdListStdout: qmdList });
    expect(codes(report)).not.toContain("WD-QMD-014");
  });

  test("QMD parser captures path, pattern, and zero-file collections", () => {
    const parsed = parseQmdCollections(`Collections (2):

alpha (qmd://alpha/)
  Path:     /srv/openclaw/workspaces/main/memory/agent-main/main
  Pattern:  **/*.md
  Files:    3

empty-domain (qmd://empty-domain/)
  Path:     /srv/openclaw/workspaces/main/memory/domains/empty
  Pattern:  **/*.md
  Files:    0
`);
    expect(parsed.get("alpha").path).toBe("/srv/openclaw/workspaces/main/memory/agent-main/main");
    expect(parsed.get("alpha").pattern).toBe("**/*.md");
    expect(parsed.get("alpha").files).toBe(3);
    expect(parsed.get("empty-domain").files).toBe(0);
  });

  test("QMD index parser is workspace-path agnostic", () => {
    const parsed = parseQmdIndexCollections(`version: 1
collections:
  domain-main:
    path: /var/lib/openclaw/workspaces/main/memory/domains/main
    pattern: "**/*.md"
  root-scan:
    path: D:\\OpenClaw\\workspaces\\main
    pattern: '**/*.md'
models:
  embedding: test
`);
    expect(parsed.get("domain-main")).toEqual({
      path: "/var/lib/openclaw/workspaces/main/memory/domains/main",
      pattern: "**/*.md",
    });
    expect(parsed.get("root-scan")).toEqual({
      path: "D:\\OpenClaw\\workspaces\\main",
      pattern: "**/*.md",
    });
  });

  test("detects heartbeat-state/session drift", () => {
    mkdirSync(join(workspace, "memory", "agent-main", "telegram-group--100-topic-7"), { recursive: true });
    writeFileSync(join(workspace, "memory", "heartbeat-state.json"), JSON.stringify({
      lastDailyNoteCreated: { main: "2026-07-15", ghost: "2026-07-15" },
    }, null, 2) + "\n");
    const report = auditWorkspace(workspace, { core: false, qmd: false, hooks: false });
    expect(codes(report)).toContain("WD-SESSION-001");
    expect(codes(report)).toContain("WD-SESSION-002");
  });

  test("ephemeral, historical, archive, and test session dirs are not flagged", () => {
    mkdirSync(join(workspace, "memory", "agent-main", "cron-abc-123-run-def"), { recursive: true });
    mkdirSync(join(workspace, "memory", "agent-main", "subagent-xyz"), { recursive: true });
    mkdirSync(join(workspace, "memory", "agent-main", "_archive-openai-sessions"), { recursive: true });
    mkdirSync(join(workspace, "memory", "agent-main", "websearch-native-test"), { recursive: true });
    mkdirSync(join(workspace, "memory", "agent-main", "telegram-42"), { recursive: true });
    mkdirSync(join(workspace, "memory", "agent-main", "fc6e7e0b-4a74-4147-b45e-c3d9be5025bb"), { recursive: true });
    const report = auditWorkspace(workspace, { core: false, qmd: false, hooks: false });
    expect(codes(report)).not.toContain("WD-SESSION-001");
  });


  test("detects missing runtime hooks when hook drift check is enabled", () => {
    const hooksDir = join(workspace, "runtime-hooks");
    mkdirSync(hooksDir, { recursive: true });
    const report = auditWorkspace(workspace, { core: false, qmd: false, hooksDir });
    expect(codes(report)).toContain("WD-HOOK-001");
  });

  test("detects a KG bootstrap hook without canonical direct-session compatibility", () => {
    const hooksDir = join(workspace, "runtime-hooks");
    const hookDir = join(hooksDir, "engram-kg-context-load");
    mkdirSync(hookDir, { recursive: true });
    writeFileSync(join(hookDir, "handler.js"), "// legacy KG bootstrap hook\n");
    writeFileSync(join(hookDir, "HOOK.md"), "# KG bootstrap hook\n");
    const legacy = auditWorkspace(workspace, { core: false, qmd: false, hooksDir });
    expect(codes(legacy)).toContain("WD-HOOK-004");

    writeFileSync(join(hookDir, "handler.js"), "// engram.kg-context.session-key.v3\n");
    const missingCarrier = auditWorkspace(workspace, { core: false, qmd: false, hooksDir });
    expect(codes(missingCarrier)).toContain("WD-HOOK-004");

    writeFileSync(join(hookDir, "handler.js"), "// engram.kg-context.session-key.v3\n// engram.kg-context.bootstrap-file.v1\n");
    const current = auditWorkspace(workspace, { core: false, qmd: false, hooksDir });
    expect(codes(current)).not.toContain("WD-HOOK-004");
  });

  test("detects KG v2 schema errors and test pollution", () => {
    mkdirSync(join(workspace, "life", "projects", "test-project"), { recursive: true });
    writeFileSync(join(workspace, "life", "projects", "test-project", "items.json"), JSON.stringify({
      entityId: "projects/test-project",
      entityType: "project",
      facts: [{ id: "bad", title: "Old", content: "test fixture", category: "technical", tags: ["test"] }],
    }, null, 2) + "\n");
    const report = auditWorkspace(workspace, { core: false, qmd: false, hooks: false });
    expect(report.status).toBe("ok"); // Historical v2 errors do not describe current writer health.
    expect(report.summary.archive.errors).toBeGreaterThan(0);
    expect(codes(report)).toContain("WD-KG-001");
    expect(codes(report)).toContain("WD-KG-002");
    expect(codes(report)).toContain("WD-KG-003");
    expect(codes(report)).toContain("WD-KG-004");
    expect(report.findings.filter(f => f.code.startsWith("WD-KG-")).every(f => f.area === "archive" && f.fixable === false)).toBe(true);
  });

  test("detects generated runtime artifacts inside the Engram skill repo", () => {
    const skillDir = join(workspace, "synthetic-skill");
    mkdirSync(join(skillDir, "memory", "agent-main", "main"), { recursive: true });
    mkdirSync(join(skillDir, "memory", "domains", "smoke"), { recursive: true });
    mkdirSync(join(skillDir, "life", "_derived"), { recursive: true });
    mkdirSync(join(skillDir, "workspace", "ops", "watchdog"), { recursive: true });
    const report = auditWorkspace(workspace, { core: false, qmd: false, hooks: false, skillDir });
    const artifactFindings = report.findings.filter((f) => f.code === "WD-ARTIFACT-001");
    expect(artifactFindings.map((f) => f.path).sort()).toEqual([
      "skill:life/_derived",
      "skill:memory/agent-main",
      "skill:memory/domains",
      "skill:workspace/ops/watchdog",
    ]);
    expect(artifactFindings.every((f) => !JSON.stringify(f.details || {}).includes(skillDir))).toBe(true);
  });

  test("detects QMD path guardrails without treating stale index entries as live collections", () => {
    mkdirSync(join(workspace, ".qmd"), { recursive: true });
    mkdirSync(join(workspace, "memory", "domains", "main"), { recursive: true });
    mkdirSync(join(workspace, "memory", "domains", "empty"), { recursive: true });
    writeFileSync(join(workspace, "memory", "domains", "registry.json"), JSON.stringify({
      domains: {
        main: { type: "dev-project", qmdCollections: ["domain-main"] },
        ghost: { type: "dev-project", qmdCollections: ["domain-ghost"] },
      },
    }, null, 2) + "\n");
    writeFileSync(join(workspace, ".qmd", "index.yml"), `version: 1
collections:
  alpha-memory:
    path: ./memory/agent-main/main
    pattern: "**/*.md"
  domain-main:
    path: ./domain-main
    pattern: "**/*.md"
  domain-ghost:
    path: ./memory/domains/ghost
    pattern: "**/*.md"
  domain-empty:
    path: ./memory/domains/empty
    pattern: "**/*.md"
  root-scan:
    path: .
    pattern: "**/*"
  outside:
    path: ../outside
    pattern: "**/*.md"
models: {}
`);
    const qmdList = `Collections (5):

alpha-memory (qmd://alpha-memory/)
  Pattern:  **/*.md
  Files:    1

domain-main (qmd://domain-main/)
  Pattern:  **/*.md
  Files:    3

domain-empty (qmd://domain-empty/)
  Pattern:  **/*.md
  Files:    0

root-scan (qmd://root-scan/)
  Pattern:  **/*
  Files:    99

outside (qmd://outside/)
  Pattern:  **/*.md
  Files:    1
`;
    const report = auditWorkspace(workspace, { core: false, qmd: true, hooks: false, qmdListStdout: qmdList });
    expect(codes(report)).toContain("WD-QMD-001");
    expect(codes(report)).toContain("WD-QMD-010");
    expect(codes(report)).toContain("WD-QMD-011");
    expect(codes(report)).toContain("WD-QMD-012");
    expect(codes(report)).toContain("WD-QMD-013");
    const missing = report.findings.find((f) => f.code === "WD-QMD-001" && f.details?.collection === "domain-ghost");
    expect(missing).toBeTruthy();
    const empty = report.findings.find((f) => f.code === "WD-QMD-012");
    expect(empty.level).toBe("info");
    const mismatch = report.findings.find((f) => f.code === "WD-QMD-010");
    expect(mismatch.details.actualPath).toBe("domain-main");
  });

  test("allows external QMD paths explicitly declared by a meta-domain", () => {
    mkdirSync(join(workspace, ".qmd"), { recursive: true });
    mkdirSync(join(workspace, "memory", "domains", "general"), { recursive: true });
    writeFileSync(join(workspace, "memory", "domains", "registry.json"), JSON.stringify({
      domains: {
        general: {
          type: "meta-domain",
          peer: { id: "42" },
          qmdCollections: ["child-memory", "domain-child"],
        },
      },
    }, null, 2) + "\n");
    writeFileSync(join(workspace, ".qmd", "index.yml"), `version: 1
collections:
  child-memory:
    path: ../child/memory/agent-child/main
    pattern: "**/*.md"
  domain-child:
    path: ../child/memory/domains/child
    pattern: "**/*.md"
  undeclared:
    path: ../undeclared
    pattern: "**/*.md"
models: {}
`);
    const qmdList = `Collections (3):

child-memory (qmd://child-memory/)
  Files:    1

domain-child (qmd://domain-child/)
  Files:    1

undeclared (qmd://undeclared/)
  Files:    1
`;
    const report = auditWorkspace(workspace, { core: false, qmd: true, hooks: false, qmdListStdout: qmdList });
    const external = report.findings.filter((f) => f.code === "WD-QMD-013");
    expect(external.map((f) => f.details.collection)).toEqual(["undeclared"]);
    expect(report.findings.some((f) => f.code === "WD-QMD-010" && f.details.collection === "domain-child")).toBe(false);
  });

  test("does not flag qmd-config as test pollution by name alone", () => {
    mkdirSync(join(workspace, "life", "projects", "qmd-config"), { recursive: true });
    writeFileSync(join(workspace, "life", "projects", "qmd-config", "items.json"), JSON.stringify({
      entityId: "projects/qmd-config",
      entityType: "project",
      facts: [{
        id: "qmd-config-1",
        fact: "QMD model configuration is real operational memory, not a test fixture.",
        category: "decision",
        timestamp: "2026-07-15T00:00:00.000Z",
        lastAccessed: "2026-07-15T00:00:00.000Z",
        accessCount: 0,
        confidence: 0.8,
        abstractionLevel: "pattern",
        tags: ["qmd", "architecture"],
        status: "active",
      }],
    }, null, 2) + "\n");
    const report = auditWorkspace(workspace, { core: false, qmd: false, hooks: false });
    const pollution = report.findings.filter((f) => f.code === "WD-KG-004" && f.path?.includes("qmd-config"));
    expect(pollution).toHaveLength(0);
  });
});

describe("Telegram route audit", () => {
  const groupId = "-1001";
  const topic = { enabled: true, agentId: "project" };
  const misroutedSession = { key: `agent:main:telegram:group:${groupId}:topic:4`, agentId: "main" };

  function routeFindings(topics, sessions) {
    const report = auditWorkspace(workspace, { core: false, qmd: false, hooks: false, telegramRouting: {
      workspace, groups: { [groupId]: { enabled: true, topics } },
      inventory: { allAgents: true, hasMore: false, totalCount: sessions.length, sessions },
    } });
    return report.findings.filter(f => f.code.startsWith("WD-ROUTE-"));
  }

  test("finds an observed unrouted topic but not a dormant one, and does not infer a split group's owner", () => {
    const siblings = { "1": topic, "5": topic };
    expect(routeFindings(siblings, [misroutedSession])).toContainEqual(expect.objectContaining({
      code: "WD-ROUTE-001", level: "error", details: { groupId, topicId: "4", actualAgent: "main", expectedAgent: "project" },
    }));
    expect(routeFindings(siblings, []).filter(f => f.level === "error")).toEqual([]);
    const repaired = routeFindings({ ...siblings, "4": topic }, [misroutedSession]);
    expect(repaired.filter(f => f.level === "error")).toEqual([]);
    expect(repaired).toContainEqual(expect.objectContaining({ code: "WD-ROUTE-002", level: "warn" }));
    expect(routeFindings({ ...siblings, "4": { enabled: false } }, [misroutedSession]).filter(f => f.level === "error")).toEqual([]);
    expect(routeFindings({ ...siblings, "7": { enabled: true, agentId: "another" } }, [misroutedSession])
      .some(f => f.code === "WD-ROUTE-001")).toBe(false);
  });

  test("CLI uses effective host config and catalog metadata, not transcript files", () => {
    const bin = join(workspace, "bin");
    mkdirSync(bin);
    const groups = JSON.stringify({ [groupId]: { enabled: true, topics: { "1": topic } } });
    // Exercise JSON delivery over a pipe even when the report exceeds one buffer.
    const sessions = [misroutedSession, ...Array.from({ length: 130 }, (_, i) => ({
      key: `agent:main:telegram:group:-1002:topic:${i + 1}`, agentId: "main",
    }))];
    const inventory = JSON.stringify({ allAgents: true, hasMore: false, totalCount: sessions.length, sessions });
    writeFileSync(join(bin, "openclaw"), `#!/bin/sh
case "$*" in
  'config get agents.defaults.workspace --json') printf '%s\n' '${JSON.stringify(workspace)}' ;;
  'config get channels.telegram.groups --json') printf '%s\n' '${groups}' ;;
  'sessions --all-agents --json --limit all') printf '%s\n' '${inventory}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
    const result = runCli(["--workspace", workspace, "--json", "--no-core", "--no-qmd", "--no-hooks"], bin);
    expect(result.status).toBe(1);
    const findingCodes = codes(JSON.parse(result.stdout));
    expect(findingCodes).toContain("WD-ROUTE-001");
    expect(findingCodes.filter(code => code === "WD-ROUTE-003")).toHaveLength(130);
  });
});

describe("watchdog CLI", () => {
  test("--json prints structured report and returns 0 for clean workspace", () => {
    const r = runCli(["--workspace", workspace, "--json", "--no-core", "--no-qmd", "--no-hooks"]);
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.schema).toBe("engram.watchdog.v1");
    expect(out.summary.readOnly).toBe(true);
  });

  test("warnings-only exits 2 by default and 0 with --exit-zero-on-warn", () => {
    mkdirSync(join(workspace, "memory", "domains", "orphan"), { recursive: true });
    const strict = runCli(["--workspace", workspace, "--json", "--no-core", "--no-qmd", "--no-hooks"]);
    expect(strict.status).toBe(2);
    const cron = runCli(["--workspace", workspace, "--json", "--no-core", "--no-qmd", "--no-hooks", "--exit-zero-on-warn"]);
    expect(cron.status).toBe(0);
  }, 15000);

  test("merges global QMD registry scope violations into the read-only report", () => {
    const registry = join(workspace, "qmd-registry.json");
    writeFileSync(registry, JSON.stringify({
      schema: "engram.qmd.global-registry.v1",
      index: { name: "engram-global" },
      workspaces: [
        { id: "main", path: workspace, kind: "technical", parents: [], readableCollections: ["main-memory", "client-memory"] },
        { id: "client", path: join(workspace, "client"), kind: "business", parents: [], readableCollections: ["client-memory"] },
      ],
      collections: [
        { name: "main-memory", path: join(workspace, "memory"), owner: "main", mask: "**/*.md" },
        { name: "client-memory", path: join(workspace, "client", "memory"), owner: "client", mask: "**/*.md" },
      ],
    }));
    mkdirSync(join(workspace, "client", "memory"), { recursive: true });

    const r = runCli([
      "--workspace", workspace,
      "--qmd-registry", registry,
      "--json", "--no-core", "--no-qmd", "--no-hooks",
    ]);
    expect(r.status).toBe(1);
    const out = JSON.parse(r.stdout);
    expect(codes(out)).toContain("WD-QMD-REGISTRY-TECHNICAL_SCOPE_ESCAPE");
  });

  test("repeated --workspace audits only the selected workspaces", () => {
    const root = mkdtempSync(join(tmpdir(), "engram-watchdog-multi-"));
    try {
      const selectedMain = join(root, "main");
      const selectedSecondary = join(root, "secondary");
      const notSelected = join(root, "other");
      createCleanWorkspace(selectedMain, { agent: "agent-main", project: "main" });
      createCleanWorkspace(selectedSecondary, { agent: "agent-secondary", project: "secondary" });
      createCleanWorkspace(notSelected, { agent: "agent-other", project: "other" });

      const r = runCli([
        "--workspace", selectedMain,
        "--workspace", selectedSecondary,
        "--workspace", selectedMain,
        "--json",
        "--no-core",
        "--no-qmd",
        "--no-hooks",
      ]);

      expect(r.status).toBe(0);
      const out = JSON.parse(r.stdout);
      expect(out.summary.workspaces).toBe(2);
      expect(out.reports.map((report) => report.workspace).sort()).toEqual([
        resolve(selectedMain),
        resolve(selectedSecondary),
      ].sort());
      expect(out.reports.some((report) => report.workspace === resolve(notSelected))).toBe(false);
      expect(out.reports.every((report) => report.summary.readOnly && report.status === "ok")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 15000);

  test("requires explicit workspaces-dir for --all", () => {
    const r = runCli(["--all", "--json", "--no-core", "--no-qmd"]);
    expect(r.status).toBe(3);
    expect(r.stderr).toContain("--all requires");
  });
});

test("hook freshness compares canonical bytes even when timestamps are misleading", () => {
  const skill = resolve(import.meta.dir, "..");
  const name = "engram-rule-context-load";
  const hook = join(workspace, "runtime-hooks", name);
  mkdirSync(hook, { recursive: true });
  const result = spawnSync(process.execPath, ["--no-env-file", "build",
    join(skill, "hooks", name, "handler.ts"), "--target=node", "--format=esm"],
    { cwd: skill, maxBuffer: 16 * 1024 * 1024 });
  expect(result.status).toBe(0);
  const handler = join(hook, "handler.js");
  writeFileSync(handler, result.stdout);
  writeFileSync(join(hook, "HOOK.md"), readFileSync(join(skill, "hooks", name, "HOOK.md")));
  utimesSync(handler, new Date("2000-01-01"), new Date("2000-01-01"));
  const run = () => auditWorkspace(workspace, { core: false, qmd: false, hooksDir: join(workspace, "runtime-hooks") })
    .findings.filter(f => f.path === handler);
  expect(run().some(f => f.code === "WD-HOOK-002" || f.code === "WD-HOOK-005")).toBe(false);
  writeFileSync(join(hook, "HOOK.md"), "Outdated metadata");
  const metadata = auditWorkspace(workspace, { core: false, qmd: false, hooksDir: join(workspace, "runtime-hooks") });
  expect(metadata.findings.some(f => f.code === "WD-HOOK-006")).toBe(true);
  writeFileSync(handler, "// stale runtime despite a fresh timestamp");
  expect(run().some(f => f.code === "WD-HOOK-002")).toBe(true);
});

test("missing heartbeat identity is informational only after valid observer handover", () => {
  const configPath = join(workspace, "engram.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  config.cron = {};
  writeFileSync(configPath, JSON.stringify(config));
  const now = new Date("2026-09-01T00:00:00.000Z");
  const path = join(workspace, "memory-state/memory-observation/projection.json");
  mkdirSync(dirname(path), { recursive: true });
  const effectiveAfter = "2026-08-31T20:00:00.000Z";
  const projection = {
    schema: "engram.memory-observation-rollout.v2", workspaceId: "main",
    enabled: true, mode: "canary",
    pluginDigest: "sha256:" + "a".repeat(64),
    bindings: [{ runtimeSessionKey: "agent:main:telegram:direct:100000001",
      scopeClass: "self", scopeId: "telegram:100000001", requireOwner: true, allowedChannels: ["telegram"] }],
    inference: { provider: "openai", model: "openai/example", evaluateAfter: effectiveAfter },
    limits: { evidenceTtlHours: 72, maxJobs: 1000, maxBytes: 67108864,
      maxQueueAgeHours: 168, maxAttempts: 2, claimTtlSeconds: 300, maxInferenceCalls: 1 },
    approvedBy: "operator", approvedAt: effectiveAfter,
    evaluation: { mode: "batch-cron", policyDigest: "sha256:" + "b".repeat(64),
      batch: { sourcePolicyDigest: "sha256:" + "c".repeat(64), inactivityGapSeconds: 300,
        maxTurns: 8, maxEvidenceBytes: 262144, maxAgeSeconds: 900,
        maxInferenceCallsPerRun: 1, schedulerId: "worker-main" } },
    consumers: { dailyNote: { mode: "canary", applyAfter: effectiveAfter, timezone: "Europe/Moscow",
      allowedObservationClasses: ["episodic.event", "episodic.decision"], maxAppliesPerWake: 1 } },
    captureOwnership: { owner: "observer", effectiveAfter, foregroundDailyNoteCapture: "disabled" },
  };
  const audit = (at = now) => auditWorkspace(workspace, { core: false, qmd: false, hooks: false, now: at })
    .findings.find(f => f.code === "WD-CRON-006")?.level;
  expect(audit()).toBe("warn");
  writeFileSync(path, JSON.stringify(projection));
  expect(audit()).toBe("info");
  expect(audit(new Date("2026-08-30T00:00:00.000Z"))).toBe("warn");
  config.cron.expectedSchedule = { kind: "cron", expr: "*/30 * * * *" };
  writeFileSync(configPath, JSON.stringify(config));
  expect(audit()).toBe("warn");
  delete config.cron.expectedSchedule;
  writeFileSync(configPath, JSON.stringify(config));
  writeFileSync(path, JSON.stringify({ ...projection, enabled: false }));
  expect(audit()).toBe("warn");
});
