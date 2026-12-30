import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { absoluteWorkspace, hostWorkspaces, resolveObservationWorkspace as resolveWS } from "./workspace-paths.ts";

test("host resolves inherited and profile paths; no resolution of unconfigured peers", () => {
  const root = realpathSync(tmpdir());
  for (const entries of [{ alpha: {} }, [{ id: "alpha", workspace: "~/custom" }]]) {
    const config = { agents: { entries } };
    let calls = 0;
    const api = { runtime: { agent: { resolveAgentWorkspaceDir(c: unknown, id: string) {
      calls++; return c === config && id === "alpha" ? root : null;
    } } } };
    expect(resolveWS(api, config, "alpha")).toBe(root);
    expect(resolveWS(api, config, "missing")).toBeNull();
    expect(calls).toBe(1);
    expect(resolveWS({}, config, "alpha")).toBeNull();
  }
});
test("no fallback after host errors or symlink redirection", () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "observer-paths-"));
  try {
    const config = { agents: { entries: { main: { workspace: root } } } };
    expect(resolveWS({}, config, "main")).toBe(root);
    const link = join(root, "alias");
    symlinkSync(root, link);
    for (const fn of [() => link, () => { throw Error("offline"); }, () => "relative"]) {
      expect(resolveWS({ runtime: { agent: { resolveAgentWorkspaceDir: fn } } }, config, "main")).toBeNull();
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("only explicit normalized paths and unique host IDs; ignore unrelated host fields", () => {
  for (const path of ["~/alpha", "relative", undefined, "/a/../b"]) expect(() => absoluteWorkspace(path)).toThrow();
  const row = { id: "alpha", workspace: realpathSync(tmpdir()), model: "ignored" };
  expect(hostWorkspaces([row])).toEqual([{ workspaceId: row.id, workspace: row.workspace }]);
  for (const rows of [[], {}, [row, row], [{id:"alpha"}]]) expect(() => hostWorkspaces(rows)).toThrow();
});
