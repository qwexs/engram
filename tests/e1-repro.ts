// Diagnostic for df9614e only: assertions describe defects, not desired behavior.
// Run explicitly with bun tests/e1-repro.ts; not part of the regression suite.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, readdirSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { resolveQmdContext } from "../src/qmd/context.ts";
import { readQmdMaintenanceState } from "../src/qmd/maintenance.ts";
import { preflightCanaryQmdBinding } from "../src/memory-observation/qmd-binding-preflight.ts";
for (const scenario of ["crash", "error", "exact", "retry"]) {
    const root = mkdtempSync(join(tmpdir(), "e1-test-"));
    try {
        const workspace = join(root, "workspace"), state = join(root, "state"), dir = join(workspace, "memory/agent-main/telegram-direct-100000001");
        mkdirSync(dir, { recursive: true });
        const repo = resolve(import.meta.dir, "..");
        const env = { PATH: process.env.PATH, HOME: root, OPENCLAW_STATE_DIR: state, XDG_CACHE_HOME: join(root, "cache"), ENGRAM_TZ: "UTC" };
        const collections = ["primary", "exact"];
        writeFileSync(join(workspace, "engram.json"), JSON.stringify({ agent: "agent-main", qmd: { index: "global", command: join(repo, "tests/fixtures/fake-qmd.js"), collection: "primary", collections, maintenance: { mode: "coordinated" } } }));
        const runtime = { env, homedir: () => root, platform: process.platform };
        const ctx = () => resolveQmdContext({ value: workspace, source: "explicit" }, runtime);
        const db = ctx().physicalIndex.path;
        if (!db.startsWith(root + "/"))
            throw Error("non-fixture path");
        mkdirSync(dirname(db), { recursive: true });
        writeFileSync(db, "");
        const context = ctx();
        const primary = join(workspace, "memory/agent-main/main");
        mkdirSync(primary);
        const manifest: import("../src/qmd/global-registry.ts").QmdGlobalRegistry = { schema: "engram.qmd.global-registry.v1", index: { name: "global" }, collections: [{ name: "primary", owner: "main", path: primary, mask: "*.md" }, { name: "exact", owner: "main", path: dir, mask: "*.md" }], workspaces: [{ id: "main", path: workspace, kind: "technical", parents: [], readableCollections: collections }] };
        const binding = { workspace, context, manifest, runtimeSessionKey: "agent:main:telegram:direct:100000001", qmdCollection: "exact", timezone: "UTC", applyAfter: new Date().toISOString() };
        assert.deepEqual(preflightCanaryQmdBinding(binding).collection, "exact");
        assert.throws(() => preflightCanaryQmdBinding({ ...binding, qmdCollection: "foreign" }), /unowned/);
        const preload = join(root, "fault.ts");
        writeFileSync(preload, 'import {mock} from "bun:test";mock.module(' + JSON.stringify(join(repo, "src/qmd/maintenance-integration.ts")) + ',()=>({markWorkspaceQmdDirty:()=>process.exit(86)}));');
        if (scenario === "error")
            writeFileSync(state, "blocked");
        const run = () => Bun.spawnSync([process.execPath, ...(scenario === "crash" ? ["--preload", preload] : []), join(repo, "scripts/daily-note-append.js"), "--workspace", workspace, "--session", "telegram-direct-100000001", "--section", "learnings", "--text", "E1-marker"], { cwd: workspace, env });
        const result = run();
        if (scenario === "retry")
            run();
        if (scenario === "error")
            rmSync(state);
        const stateRoot = join(state, "engram/qmd-maintenance");
        const dirty = readQmdMaintenanceState(stateRoot, context.physicalIndex.key).dirty;
        const count = readFileSync(join(dir, readdirSync(dir).find(x => x.endsWith(".md"))!), "utf8").split("E1-marker").length - 1;
        const passes: string[] = [];
        const file = join(root, "registry.json");
        writeFileSync(file, JSON.stringify(manifest));
        if (scenario === "crash" || scenario === "error")
            for (let i = 0; i < 2; i++) {
                const pass = Bun.spawnSync([process.execPath, join(repo, "scripts/qmd-maintenance-coordinator.ts"), "--workspace", workspace, "--manifest", file], { cwd: workspace, env });
                if (pass.exitCode !== 0)
                    throw Error(pass.stderr.toString());
                passes.push(JSON.parse(pass.stdout.toString()).status);
            }
        if (scenario === "error") {
            assert.match(result.stderr.toString(), /dirty mark failed open/);
            assert.deepEqual(JSON.parse(result.stdout.toString()).status, "appended");
        }
        console.log(scenario, { exit: result.exitCode, status: result.stdout.length ? JSON.parse(result.stdout.toString()).status : null, warning: result.stderr.toString().includes("dirty mark failed open"), count, collections: dirty.collections, passes });
        assert.deepEqual(count, scenario === "retry" ? 2 : 1);
        assert.deepEqual(result.exitCode, scenario === "crash" ? 86 : 0);
        assert.deepEqual(dirty.collections, passes.length ? [] : ["primary"]);
        if (passes.length)
            assert.deepEqual(passes, ["clean", "clean"]);
    }
    finally {
        rmSync(root, { recursive: true, force: true });
    }
}
