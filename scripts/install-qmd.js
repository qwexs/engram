#!/usr/bin/env bun
import { join } from "node:path";
import { readFileSync, existsSync } from "node:fs";

const args = process.argv.slice(2);
const usage = "Usage: bun scripts/install-qmd.js [--check] (local pinned SDK only)";
if (args.length === 1 && ["--help", "-h"].includes(args[0])) {
  console.log(usage);
  process.exit(0);
}
if (args.length && (args.length !== 1 || args[0] !== "--check")) {
  console.error(usage);
  process.exit(2);
}
const root = join(import.meta.dir, "..", "qmd-sdk");
const installed = join(root, "node_modules/@tobilu/qmd/package.json");
const expected = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).dependencies["@tobilu/qmd"];
if (expected !== "2.9.0" || !existsSync(join(root, "bun.lock"))) throw Error("Invalid SDK pin or missing lockfile");
if (!args.length) {
  const result = Bun.spawnSync([process.execPath, "install", "--frozen-lockfile", "--ignore-scripts"], {
    cwd: root, stdout: "inherit", stderr: "inherit",
  });
  if (!result.success) process.exit(result.exitCode || 1);
}
if (!existsSync(installed) || JSON.parse(readFileSync(installed, "utf8")).version !== expected)
  throw Error("Missing or incompatible local SDK. Run bun scripts/install-qmd.js");
const runtime = await import("../qmd-sdk/runtime.ts");
if (["reader", "writer", "registerCollections", "inspect"].some(k => typeof runtime[k] !== "function"))
  throw Error("Missing SDK integration entry point");
console.log("Engram: local @tobilu/qmd " + expected + " ready (package only; index not checked)");
