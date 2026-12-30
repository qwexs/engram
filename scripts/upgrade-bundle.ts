// Run from the canonical release root: Bun's generated comments depend on cwd.
export async function observationBundle() {
  const result = await Bun.build({
    entrypoints: ["./integrations/openclaw-memory-observation/index.ts"],
    target: "node", format: "esm", minify: false, sourcemap: "none", write: false,
    external: ["openclaw/plugin-sdk/core", "openclaw/plugin-sdk/session-transcript-runtime"],
  });
  if (!result.success || result.outputs.length !== 1) throw Error("CODE_REBIND_SOURCE_BUILD_FAILED");
  return Buffer.from(await result.outputs[0]!.arrayBuffer());
}

if (import.meta.main) process.stdout.write(await observationBundle());
