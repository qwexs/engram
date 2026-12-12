import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgv } from "../cli/args.ts";
import { route } from "../cli/router.ts";
import { searchEmployee } from "./employee.ts";

const own = "employee-" + "a".repeat(64);
const other = "employee-" + "b".repeat(64);
const sessionKey = "session-a";
const day = { file: `qmd://${own}/2026-03-04.md`, snippet: "note" };
const scope = { file: `qmd://${own}/scope.md`, snippet: "ready" };
const fixture = join(import.meta.dir, "../../tests/fixtures/fake-qmd.js");
const keys = ["ENGRAM_QMD", "FAKE_QMD_LOG", "FAKE_QMD_RESULTS_BY_QUERY"];
let workspace: string, log: string;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "engram-employee-"));
  log = join(workspace, "argv.log");
  saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.ENGRAM_QMD = process.execPath;
  process.env.FAKE_QMD_LOG = log;
  mkdirSync(join(workspace, ".qmd"));
  writeFileSync(join(workspace, ".qmd/index.yaml"), "");
  writeFileSync(join(workspace, "engram.json"), JSON.stringify({
    qmd: { collections: [own, other], commandArgs: [fixture] },
  }));
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(workspace, { recursive: true, force: true });
});

test("employee search keeps one literal query and returns only scoped fields", async () => {
  const query = "term -c other --help";
  process.env.FAKE_QMD_RESULTS_BY_QUERY = JSON.stringify({ [query]: [{ ...day, score: 1 }, scope] });
  expect(await searchEmployee(workspace, sessionKey, own, query)).toEqual([day, scope]);
  expect(JSON.parse(readFileSync(log, "utf8"))).toEqual(["search", query, "--format", "json", "-c", own, "-n", "4"]);
});

test("caller and workspace must both authorize the collection before spawn", async () => {
  const search = parseArgv(["--workspace", workspace, "qmd", "search", "term", "-c", other]);
  await expect(route(search, {
    kind: "employee", sessionKey, domain: own, allowedCollections: [own], capabilities: ["read"],
  })).rejects.toMatchObject({ code: "POLICY_DENIED" });
  await expect(searchEmployee(workspace, sessionKey, "employee-" + "c".repeat(64), "term"))
    .rejects.toMatchObject({ code: "POLICY_DENIED" });
  expect(existsSync(log)).toBe(false);
  expect(await route(search)).toMatchObject({ data: { operationRecord: { caller: { kind: "operator" } } } });
});

test("rejects flags, missing identity and invalid collection before spawn", async () => {
  for (const query of ["-c", "--workspace=/tmp", " --help", "term\0"]) {
    await expect(searchEmployee(workspace, sessionKey, own, query)).rejects.toThrow();
  }
  await expect(searchEmployee(workspace, "", own, "term")).rejects.toThrow();
  await expect(searchEmployee(workspace, sessionKey, "life", "term")).rejects.toThrow();
  writeFileSync(join(workspace, "engram.json"), JSON.stringify({
    qmd: { collections: [own, other], commandArgs: [fixture, "-c", other] },
  }));
  await expect(searchEmployee(workspace, sessionKey, own, "term")).rejects.toMatchObject({ code: "POLICY_DENIED" });
  expect(existsSync(log)).toBe(false);
});

test("malformed QMD output fails under the employee identity and timeout", async () => {
  process.env.FAKE_QMD_RESULTS_BY_QUERY = JSON.stringify({ term: {} });
  await expect(searchEmployee(workspace, sessionKey, own, "term")).rejects.toMatchObject({
    code: "QMD_OPERATION_FAILED",
    details: { operationRecord: { caller: { kind: "employee" }, invocation: { timeoutMs: 4000 } } },
  });
});

const invalidRows: unknown[] = [
  { file: `qmd://${other}/scope.md`, snippet: "foreign" },
  { file: `qmd://${own}/../scope.md`, snippet: "escape" },
  { file: `qmd://${own}/private.md`, snippet: "invalid" },
  { ...day, snippet: 42 },
  null,
];
test.each(invalidRows)("rejects the entire result set on an unexpected row %#", async bad => {
  process.env.FAKE_QMD_RESULTS_BY_QUERY = JSON.stringify({ term: [day, bad] });
  await expect(searchEmployee(workspace, sessionKey, own, "term")).rejects.toThrow("Invalid employee search result");
});
