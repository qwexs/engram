import { sha256 } from "./ledger.ts";
import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { memoryBatchIsIdle } from "./idle-preflight.ts";

const roots: string[] = [];
const key = "a".repeat(64) + ".json";
const mo = "memory-state/memory-observation/";
const domain = "memory-state/domain-effects/v1/";
function fixture() {
  const workspace = mkdtempSync(join(tmpdir(), "memory-idle-")); roots.push(workspace);
  const put = (directory: string, value: unknown) => {
    const path = join(workspace, directory, key);
    mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, JSON.stringify(value));
  };
  return { workspace, put, idle: () => memoryBatchIsIdle(workspace, true) };
}
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

test("empty workspace is idle; an arrival on the next tick is not cached away", () => {
  const f = fixture(); expect(f.idle()).toBe(true);
  f.put(mo + "v1/envelopes", { traceId: "sha256:" + key.slice(0, -5) });
  expect(f.idle()).toBe(false);
});

for (const [directory, schema, statuses] of [
  ["v1/queues/evaluator", "engram.memory-observation-ledger-queue.v1", ["queued", "claimed"]],
  ["v1/consumers/daily-note/queue", "engram.memory-observation-consumer-queue.v1", ["queued", "claimed", "qmd_pending"]],
] as const) {
  for (const status of statuses) test(`preserves ${directory} ${status}, including future retries`, () => {
    const f = fixture(); f.put(mo + directory, { schema, status, nextAttemptAt: "2099-01-01T00:00:00Z" });
    expect(f.idle()).toBe(false);
    f.put(mo + directory, { schema, status: "terminal" }); expect(f.idle()).toBe(true);
  });
}

for (const directory of ["v1/observations/batch", "v1/observations/typed"]) {
  test(`preserves interrupted queue publication for ${directory}`, () => {
    const f = fixture(); f.put(mo + directory, {}); expect(f.idle()).toBe(false);
    f.put(mo + "v1/consumers/daily-note/queue", { schema: "engram.memory-observation-consumer-queue.v1", status: "terminal" });
    expect(f.idle()).toBe(true);
  });
}

test("unfinished persisted batch is work even without an evaluator queue", () => {
  const f = fixture(); f.put(mo + "batch-live-store/memory-batch-live/v1/jobs", {});
  expect(f.idle()).toBe(false);
  f.put(mo + "batch-live-store/memory-batch-live/v1/done", {}); expect(f.idle()).toBe(true);
});

test("domain projection and QMD handoff each prevent idle; recovery survives source retention", () => {
  const f = fixture(); f.put(mo + "v1/receipts/by-operation", {}); expect(f.idle()).toBe(false);
  expect(memoryBatchIsIdle(f.workspace, false)).toBe(true);
  f.put(domain + "receipts", {}); expect(f.idle()).toBe(false);
  rmSync(join(f.workspace, mo, "v1/receipts"), { recursive: true }); expect(f.idle()).toBe(false);
  f.put(domain + "dirty", {}); expect(f.idle()).toBe(true);
});

test("malformed JSON, unknown queue schema and unreadable directory use the full path", () => {
  const f = fixture(); f.put(mo + "v1/queues/evaluator", { status: "terminal" }); expect(f.idle()).toBe(false);
  writeFileSync(join(f.workspace, mo, "v1/queues/evaluator", key), "{"); expect(f.idle()).toBe(false);
  rmSync(join(f.workspace, mo, "v1/queues/evaluator"), { recursive: true });
  writeFileSync(join(f.workspace, mo, "v1/queues/evaluator"), "not a directory"); expect(f.idle()).toBe(false);
});

test("active evaluator skips daily scan; terminal evaluator still detects daily work", () => {
  const f = fixture();
  const evaluator = mo + "v1/queues/evaluator";
  const daily = mo + "v1/consumers/daily-note/queue";
  const schema = "engram.memory-observation-ledger-queue.v1";
  f.put(evaluator, { schema, status: "queued" });
  f.put(daily, { schema: "engram.memory-observation-consumer-queue.v1", status: "qmd_pending" });
  const scans = spyOn(fs, "readdirSync");
  try {
    expect(f.idle()).toBe(false);
    expect(scans).toHaveBeenCalledWith(join(f.workspace, evaluator));
    expect(scans).not.toHaveBeenCalledWith(join(f.workspace, daily));
    f.put(evaluator, { schema, status: "terminal" });
    expect(f.idle()).toBe(false);
    expect(scans).toHaveBeenCalledWith(join(f.workspace, daily));
  } finally {
    scans.mockRestore();
  }
});

test("v6 main excludes only attributable self receipts; outstanding dirty recovery still wins", () => {
  const f = fixture();
  const projection = { schema: "engram.memory-observation-rollout.v6", workspaceId: "main" } as const;
  const idle = () => memoryBatchIsIdle(f.workspace, true, projection);
  const ref = sha256("observation"), entry = sha256("engram.daily-note-entry.v1\0" + ref);
  const op = sha256("engram.memory-apply.v1\0daily-note\0" + ref + "\0" + entry);
  const dir = join(f.workspace, mo, "v1/receipts/by-operation");
  mkdirSync(dir, {recursive:true});
  const scope = { workspaceId: "main", scopeClass: "self", scopeId: "workspace:main",
    runtimeSessionKey: "agent:main:telegram:group:-100123:topic:2" };
  const receipt = { schema:"engram.memory-apply-receipt.v1", consumer:"daily-note", status:"applied",
    canonicalMutation:true, sourceObservationRef:ref, destinationEntryId:entry, operationId:op,
    receiptId:sha256("engram.memory-apply-receipt.v1\0" + op), scope };
  const put = (changes: object) => writeFileSync(join(dir, op.slice(7) + ".json"), JSON.stringify({...receipt,...changes}));
  const direct = {...scope, runtimeSessionKey:"agent:main:telegram:direct:42"};
  put({scope:{...direct,scopeId:"telegram:42"}}); expect(idle()).toBe(true);
  put({scope:{...direct,scopeId:"telegram:43"}}); expect(idle()).toBe(false);
  put({});
  expect(idle()).toBe(true);
  expect(f.idle()).toBe(false);
  expect(memoryBatchIsIdle(f.workspace, true, {...projection, workspaceId:"other"})).toBe(false);
  expect(memoryBatchIsIdle(f.workspace, true, {...projection, schema:"engram.memory-observation-rollout.v5"})).toBe(false);
  for (const changes of [{scope:{...scope,scopeId:"domain:main:demo",scopeClass:"project"}},
    {scope:{...scope,workspaceId:"other"}}, {scope:{...scope,runtimeSessionKey:"agent:other:main"}},
    {scope:{...scope,runtimeSessionKey:"agent:main:*"}}, {receiptId:ref}, {sourceObservationRef:entry},
    {operationId:ref}, {canonicalMutation:false}, {schema:"invalid"}]) {
    put(changes); expect(idle()).toBe(false);
  }
  put({});
  f.put(domain + "receipts", {});
  expect(idle()).toBe(false);
});

test("only blocked, unclaimed QMD work may wait; probe again next wake", () => {
  const f = fixture(), observationId = "sha256:" + key.slice(0,-5);
  const row = {schema:"engram.memory-observation-consumer-queue.v1", observationId,
    status:"qmd_pending", phase:"qmd", reasonCode:"qmd_binding_unavailable", claimToken:null, claimedAt:null};
  const put = (change: object) => f.put(mo+"v1/consumers/daily-note/queue",{...row,...change});
  const idle = (blocked=true) => memoryBatchIsIdle(f.workspace,true,undefined,()=>blocked);
  put({}); expect(idle()).toBe(false);
  f.put(mo+"v1/observations/batch",{observationId});
  expect(idle()).toBe(true);
  expect(idle(false)).toBe(false);
  for (const change of [{status:"claimed"},{claimToken:"active"},{reasonCode:"error"},{status:"queued"}]) {
    put(change); expect(idle()).toBe(false);
  }
});
