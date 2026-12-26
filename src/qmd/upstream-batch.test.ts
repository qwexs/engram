import { expect, test } from "bun:test";
import { embedBatch, type UpstreamBatchStore } from "./upstream-batch.ts";

const good = { docsProcessed: 1, chunksEmbedded: 2, chunksCopied: 0, errors: 0, nothingToDo: false };
function fixture(run: UpstreamBatchStore["embed"] = async () => good) {
  const calls: string[] = [];
  const store: UpstreamBatchStore = {
    async listCollections() {
      calls.push("list");
      return ["A","B","C"].map(name => ({ name }));
    },
    async embed(opts) {
      calls.push(opts.collection);
      return run(opts);
    },
  };
  return { calls, store };
}

test("no implicit global embed; reject invalid or unknown scope before writes", async () => {
  const { calls, store } = fixture();
  for (const scope of [[], ["A", ""], [" "], [" A"]]) {
    expect((await embedBatch(store, scope)).status).toBe("partial");
  }
  expect(calls).toEqual([]);
  expect(await embedBatch(store, ["A","Z"])).toMatchObject({ status: "partial", failedCollection: "Z" });
  expect(calls).toEqual(["list"]);
});

test("deduplicate, preserve order and signal; copied vectors count on no-work", async () => {
  const controller = new AbortController();
  const { calls, store } = fixture(async ({ signal, collection }) => {
    expect(signal).toBe(controller.signal);
    return collection === "A" ? good :
      { ...good, docsProcessed: 0, chunksEmbedded: 0, chunksCopied: 2, nothingToDo: true };
  });
  const result = await embedBatch(store, ["A","B","A"], controller.signal);
  expect(calls).toEqual(["list","A","B"]);
  expect(result.status).toBe("processed");
  expect(result.results[1]?.chunksCopied).toBe(2);
  expect(result).not.toHaveProperty("pendingAfter");
});

test("fail closed on malformed counters, failures, or SDK exception; no third call", async () => {
  for (const value of [{ errors: 1 }, { failures: [{}] }, { errors: NaN }, { docsProcessed: -1 }, null]) {
    const { calls, store } = fixture(async ({ collection }) => {
      if (collection === "A") return good;
      if (!value) throw new Error("private path");
      return { ...good, ...value };
    });
    const report = await embedBatch(store, ["A","B","C"]);
    expect(report).toMatchObject({ status: "partial", failedCollection: "B" });
    expect(JSON.stringify(report)).not.toContain("private path");
    expect(calls).toEqual(["list","A","B"]);
  }
});

test("cancellation before work or during an otherwise successful call", async () => {
  const controller = new AbortController();
  const { calls, store } = fixture(async () => { controller.abort(); return good; });
  for (let i = 0; i < 2; i++) {
    expect(await embedBatch(store, ["A","B"], controller.signal))
      .toMatchObject({ status: "partial", reason: "aborted" });
  }
  expect(calls).toEqual(["list","A"]);
});

test("preflight error cannot trigger embedding", async () => {
  const { calls, store } = fixture();
  store.listCollections = async () => { throw new Error(); };
  expect(await embedBatch(store, ["A"])).toMatchObject({ status: "partial", reason: "list-failed" });
  expect(calls).toEqual([]);
});
