import { expect, test } from "bun:test";
import type { UpstreamBatchStore } from "./upstream-batch.ts";
import { verifyBatch } from "./upstream-completion.ts";

const idle = { docsProcessed: 0, chunksEmbedded: 0, chunksCopied: 0, errors: 0, nothingToDo: true };
const work = { ...idle, docsProcessed: 1, chunksEmbedded: 2, nothingToDo: false };
const names = ["A", "B"];
function fixture(steps: Array<Partial<typeof idle> & { failures?: unknown[] }>) {
  const calls: string[] = [];
  const store: UpstreamBatchStore = {
    async listCollections() {
      calls.push("list");
      return names.map(name => ({ name }));
    },
    async embed({ collection }) {
      calls.push(collection);
      const step = steps.shift();
      if (!step) throw new Error("unexpected call");
      return { ...idle, ...step };
    },
  };
  return { store, calls };
}

test("authorize the entire scope before SDK access", async () => {
  const { store, calls } = fixture([]);
  for (const scope of [[], ["A", "B"], [" A"], [""]]) {
    expect((await verifyBatch(store, scope, ["A"])).status).toBe("partial");
  }
  expect(calls).toEqual([]);
});

test("verify every collection once more after a successful pass", async () => {
  const { store, calls } = fixture([work, work, idle, idle]);
  expect((await verifyBatch(store, ["A", "B", "A"], names)).status).toBe("verified");
  expect(calls).toEqual(["list", "A", "B", "list", "A", "B"]);
});

test("partial first pass stops verification; a retry may converge", async () => {
  const { store, calls } = fixture([work, { errors: 1 }, idle, work, idle, idle]);
  expect((await verifyBatch(store, names, names)).status).toBe("partial");
  expect(calls).toEqual(["list", "A", "B"]);
  expect((await verifyBatch(store, names, names)).status).toBe("verified");
});

test("copy-only, updates, failures, malformed counts or thrown error cannot verify", async () => {
  for (const step of [{ chunksCopied: 1 }, { docsProcessed: 1 }, { chunksEmbedded: 1 },
    { nothingToDo: false }, { failures: [{}] }, { errors: 1 }, { errors: NaN }, null]) {
    const { store } = fixture([idle, idle, idle, ...(step ? [step] : [])]);
    expect((await verifyBatch(store, names, names)).status).toBe("partial");
  }
});

test("abort or changed registration between passes fails closed", async () => {
  const { store, calls } = fixture([idle, idle]);
  expect((await verifyBatch(store, names, names, AbortSignal.abort())).status).toBe("partial");
  expect(calls).toEqual([]);
  const list = store.listCollections;
  store.listCollections = async () => calls.length ? [{ name: "A" }] : list();
  expect((await verifyBatch(store, names, names)).status).toBe("partial");
  expect(calls).toEqual(["list", "A", "B"]);
});
