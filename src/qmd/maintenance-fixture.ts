import { beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveQmdContext } from "./context.ts";

export const fixtureKey = (value: string) => resolveQmdContext({ value, source: "explicit" }).physicalIndex.key;

export function useTestQueue() {
  let previous: string | undefined;
  let state: string;
  beforeEach(() => {
    previous = process.env.OPENCLAW_STATE_DIR;
    state = mkdtempSync(join(tmpdir(), "engram-test-state-"));
    process.env.OPENCLAW_STATE_DIR = state;
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.OPENCLAW_STATE_DIR;
    else process.env.OPENCLAW_STATE_DIR = previous;
    rmSync(state, { recursive: true, force: true });
  });
}
