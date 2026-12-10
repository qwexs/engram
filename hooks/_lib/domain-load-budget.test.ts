import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import topicHandler from "../engram-topic-domain-load/handler.ts";
import peerHandler from "../engram-peer-domain-load/handler.ts";

const roots: string[] = [];
afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });

for (const kind of ["topic-thread", "peer-direct", "group-direct"] as const) {
  for (const oversizedRules of [false, true]) {
    test(`legacy ${kind}: ${oversizedRules ? "explicitly rejects oversized rules" : "delivers all rules despite oversized history"}`, async () => {
      const workspace = mkdtempSync(join(tmpdir(), "engram-domain-budget-"));
      roots.push(workspace);
      const dir = join(workspace, "memory/domains/launch");
      mkdirSync(dir, { recursive: true });
      const location = kind === "topic-thread" ? { topic: { chatId: "-1001", topicId: "42" } }
        : kind === "peer-direct" ? { peer: { chatId: "205" } } : { group: { chatId: "-1001" } };
      writeFileSync(join(workspace, "memory/domains/registry.json"), JSON.stringify({ domains: { launch: { type: kind, ...location } } }));
      const instructions = oversizedRules ? "# Rules\n" + "я".repeat(8000) : "# Rules\n## Scope\nUse this domain only.\n## Last rule\nNo partial ruleset.";
      writeFileSync(join(dir, "agents.md"), instructions);
      writeFileSync(join(dir, "status.md"), "- Small current state.\n\n- Huge quote " + "x".repeat(50000));
      writeFileSync(join(dir, "changelog.md"), "## 2026-01-01\n" + "x".repeat(300000));
      writeFileSync(join(dir, "decisions.md"), "### Accepted\nKeep this decision.");
      const sessionKey = `agent:project:telegram:${kind === "peer-direct" ? "direct:205" : kind === "topic-thread" ? "group:-1001:topic:42" : "group:-1001"}`;
      // Exercise the existing group message surface without changing its resolver.
      const event = { type: kind === "group-direct" ? "message" : "agent", action: kind === "group-direct" ? "received" : "bootstrap", sessionKey, context: { workspaceDir: workspace, chatId: kind === "group-direct" ? "-1001" : undefined }, messages: [] as string[] };
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      const log = spyOn(console, "log").mockImplementation(() => {});
      try {
        await (kind === "topic-thread" ? topicHandler : peerHandler)(event);
        if (oversizedRules) {
          expect(event.messages).toEqual([]);
          expect(warn.mock.calls.flat().join(" ")).toContain("DOMAIN_INSTRUCTIONS_TOO_LARGE");
          expect(log).not.toHaveBeenCalled();
        } else {
          expect(event.messages).toHaveLength(1);
          expect(event.messages[0]).toContain(instructions);
          expect(event.messages[0]).toContain("Small current state.");
          expect(event.messages[0]).toContain("Keep this decision.");
          expect(Buffer.byteLength(event.messages[0]!, "utf8")).toBeLessThanOrEqual(12288);
          expect(warn).not.toHaveBeenCalled();
        }
        expect(readFileSync(join(dir, "agents.md"), "utf8")).toBe(instructions);
        expect(readFileSync(join(dir, "changelog.md"), "utf8").length).toBeGreaterThan(300000);
      } finally { warn.mockRestore(); log.mockRestore(); }
    });
  }
}
