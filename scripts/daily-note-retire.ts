#!/usr/bin/env bun
import { isAbsolute } from "node:path";
import { retireAnonymousDaily } from "../src/qmd/daily-handoff.ts";

try {
  const args = process.argv.slice(2);
  const [w, workspace, o, owner, k, key, mode, token] = args;
  if (w !== "--workspace" || !workspace || !isAbsolute(workspace) || o !== "--owner" || !owner
    || k !== "--key" || !key || !(mode === "--dry-run" && args.length === 7
      || mode === "--apply" && args.length === 8 && /^[a-f0-9]{64}$/.test(token!))) {
    throw Error("expected --workspace ABS --owner ID --key SHA256 (--dry-run | --apply TOKEN)");
  }
  console.log(JSON.stringify(retireAnonymousDaily(workspace, owner, key, token)));
} catch (error) {
  console.error(error instanceof Error ? error.message : "retirement failed");
  process.exitCode = 1;
}
