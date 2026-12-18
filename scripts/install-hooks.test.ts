import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { spawnSync } from "node:child_process";

const skill = join(import.meta.dir, "..");
const installer = join(import.meta.dir, "install-hooks.js");
const roots: string[] = [];

function target(): string {
  const root = mkdtempSync(join(tmpdir(), "engram-install-hooks-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("install-hooks mutation boundary", () => {
  test("fails before runtime mutation when the canonical OLL hook pair is incomplete", () => {
    const fakeSkill = target();
    const source = join(fakeSkill, "hooks", "engram-daily-note");
    const hooks = target();
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "handler.ts"), "export default async () => {};\n");
    writeFileSync(join(source, "HOOK.md"), "---\nname: engram-daily-note\n---\n");

    const result = spawnSync("bun", [installer, "--skill-dir", fakeSkill, "--hooks-dir", hooks, "--force"], { encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("canonical OLL hook set is incomplete");
    expect(readdirSync(hooks)).toHaveLength(0);
  });

  test("existing hook without --force is byte-stable and creates no backup", () => {
    const hooks = target();
    const existing = join(hooks, "engram-daily-note");
    mkdirSync(existing, { recursive: true });
    writeFileSync(join(existing, "handler.js"), "operator-owned-current\n");
    writeFileSync(join(existing, "HOOK.md"), "current metadata\n");
    const beforeHandler = readFileSync(join(existing, "handler.js"), "utf8");
    const beforeMetadata = readFileSync(join(existing, "HOOK.md"), "utf8");

    const result = spawnSync("bun", [installer, "--skill-dir", skill, "--hooks-dir", hooks], { encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("no files were moved or replaced");
    expect(readFileSync(join(existing, "handler.js"), "utf8")).toBe(beforeHandler);
    expect(readFileSync(join(existing, "HOOK.md"), "utf8")).toBe(beforeMetadata);
    expect(readdirSync(hooks).some((name) => name.startsWith("_pre-install-"))).toBe(false);
  });

  test("--force backs up existing bytes and installs the complete eleven-hook set", () => {
    const hooks = target();
    const existing = join(hooks, "engram-daily-note");
    mkdirSync(existing, { recursive: true });
    writeFileSync(join(existing, "handler.js"), "operator-owned-current\n");
    writeFileSync(join(existing, "HOOK.md"), "current metadata\n");

    const result = spawnSync("bun", [installer, "--skill-dir", skill, "--hooks-dir", hooks, "--force"], { encoding: "utf8" });
    expect(result.status, result.stderr || result.stdout).toBe(0);
    const installed = readdirSync(hooks).filter((name) => name.startsWith("engram-")).sort();
    expect(installed).toHaveLength(11);
    expect(installed).toContain("engram-rule-context-load");
    expect(installed).toContain("engram-rule-rollback");
    expect(installed).toContain("engram-kg-context-load");
    expect(existsSync(join(hooks, "engram-rule-context-load", "handler.js"))).toBe(true);
    const backup = readdirSync(hooks).find((name) => name.startsWith("_pre-install-"));
    expect(backup).toBeDefined();
    expect(readFileSync(join(hooks, backup!, "engram-daily-note", "handler.js"), "utf8")).toBe("operator-owned-current\n");
  });

  test("dry-run advertises KG context hook without writing target", () => {
    const hooks = target();
    const result = spawnSync("bun", [installer, "--skill-dir", skill, "--hooks-dir", hooks, "--dry-run"], { encoding: "utf8" });
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(result.stdout).toContain("engram-kg-context-load");
    expect(existsSync(join(hooks, "engram-kg-context-load"))).toBe(false);
  });

  test("--only replaces one selected hook and leaves other runtime entries byte-stable", () => {
    const hooks = target();
    for (const name of ["engram-rule-context-load", "engram-rule-rollback", "engram-daily-note"]) {
      const directory = join(hooks, name);
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "handler.js"), `${name}-current\n`);
      writeFileSync(join(directory, "HOOK.md"), `${name}-metadata\n`);
    }
    const result = spawnSync("bun", [
      installer, "--skill-dir", skill, "--hooks-dir", hooks,
      "--only", "engram-kg-context-load", "--force",
    ], { encoding: "utf8" });
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(existsSync(join(hooks, "engram-kg-context-load", "handler.js"))).toBe(true);
    expect(readFileSync(join(hooks, "engram-daily-note", "handler.js"), "utf8")).toBe("engram-daily-note-current\n");
  });
});

test("hook installer uses the canonical build root regardless of caller cwd", () => {
  const hooks = target();
  const cwd = target();
  const result = spawnSync(process.execPath, [installer, "--skill-dir", relative(cwd, skill),
    "--hooks-dir", hooks, "--force"], { cwd, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  const source = join(skill, "hooks", "engram-rule-context-load", "handler.ts");
  const built = spawnSync(process.execPath, ["--no-env-file", "build", source, "--target=node", "--format=esm"],
    { cwd: skill, maxBuffer: 16 * 1024 * 1024 });
  expect(built.status).toBe(0);
  expect(readFileSync(join(hooks, "engram-rule-context-load", "handler.js"))).toEqual(built.stdout);
});
