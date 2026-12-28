// Offline integration fixture invoked by the main peer rollout test only.
import { createStore } from "@tobilu/qmd";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { resolveQmdContext } from "../src/qmd/context.ts";
import { startBgeTransport } from "../src/qmd/bge-transport.ts";
import { bindUpstream } from "../src/qmd/upstream-binding.ts";
import { runGlobalQmdMaintenance } from "../src/qmd/maintenance-adapter.ts";
import { executeQmdRead } from "../src/qmd/read.ts";

const workspace = process.argv[2]!;
assert.equal(workspace, tmpdir());
assert(basename(workspace).startsWith("engram-rollout-transition-"));
const registry = JSON.parse(readFileSync(join(workspace, "new.json"), "utf8"));
const context = resolveQmdContext({ value: workspace, source: "explicit" });
const dbPath = context.physicalIndex.path;
assert.equal(dbPath, join(workspace, "cache/qmd/lab.sqlite"));
const collections = Object.fromEntries(registry.collections.map((c: any) => [c.name, { path:c.path, pattern:c.mask }]));
const transport = await startBgeTransport("fixture", 40000 + process.pid % 20000, {
  async post(_url, init) {
    const { input, model } = JSON.parse(String(init.body));
    return Response.json({ model, data: input.map((text: string, index: number) => {
      const embedding = Array(1024).fill(0);
      embedding[/Indigocedar/i.test(text) ? 1 : 0] = 1;
      return { index, embedding };
    }) });
  }, wait: async () => {},
});
process.env.TEST_PEER_EMBED = transport.token;
const store = await createStore({ dbPath, config: { collections, models: {
  embed: transport.baseUrl + "#baai/bge-m3", embedOptions: { dimensions: 1024, apiKeyEnv: "TEST_PEER_EMBED" },
} } });
try {
  writeFileSync(dbPath + ".engram-sdk.json", JSON.stringify({ schema: "engram.qmd.sdk.v1", path: dbPath,
    paused: false, name: "lab", dbPath, collections }), { mode: 0o600, flag: "wx" });
  const binding = bindUpstream(context.physicalIndex, store, "fixture");
  const pass = () => runGlobalQmdMaintenance({ workspace, collections: Object.keys(collections),
    expectedIndex: "lab", execute: binding.execute });
  const result = await pass();
  assert.equal(result.status, "ok", JSON.stringify(result.error));
  const calls = transport.metrics.requests;
  assert(calls > 0);
  assert.equal((await pass()).status, "clean");
  assert.equal(transport.metrics.requests, calls);
  for (const [i, word] of ["Amberquartz", "Indigocedar"].entries()) {
    const collection = "notes-" + (i + 2);
    for (const operation of ["search", "vsearch"] as const) {
      const response = await executeQmdRead(context, { operation, query: word, collections: [collection], limit: 2 }, { sdk: binding.sdk });
      const hits = JSON.parse(response.stdout);
      assert.equal(hits.length, 1);
      assert(hits[0].file.startsWith("qmd://" + collection + "/"));
      assert.equal(response.data.operationRecord.indexKey, context.physicalIndex.key);
    }
  }
  console.log(JSON.stringify({ completed: result.observedGeneration }));
} finally {
  await store.close();
  transport.close();
}
