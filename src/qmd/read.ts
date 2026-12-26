import { qmdOperationError, timeoutError, usageError } from "../cli/errors.ts";
import { buildQmdInvocation } from "./invocation.ts";
import { authorizeQmdInvocation } from "./policy.ts";
import { qmdRunDetails, requireSuccessfulQmdRun } from "./result.ts";
import { hybridSearch, type SearchStore } from "./upstream-search.ts";
import { assertCurrentDecision, operationRecord, runQmdInvocation, type QmdProcessOptions } from "./runner.ts";
import type { QmdCallerContext, QmdContext, QmdOperationRecord } from "./types.ts";

export type QmdReadOperation = "search" | "query" | "vsearch";
export type QmdReadRequest = {
  operation: QmdReadOperation;
  query: string;
  collections: string[];
  limit?: number;
  timeoutMs?: number;
  focus?: string;
};
export type QmdReadData = {
  schema: `engram.qmd.${QmdReadOperation}.v1`;
  query: string;
  collections: string[];
  limit?: number;
  results: unknown[];
  focus?: { hybridCollections: string[]; lexicalMs: number; lexicalHits: number };
  operationRecord: QmdOperationRecord;
};
export type QmdReadResult = { data: QmdReadData; stdout: string };
// Trusted host injection only; never deserialize a binding from CLI arguments.
export type SdkReader = {
  store: SearchStore & { readonly dbPath: string };
  indexKey: string;
  jinaKey: string;
  request?: Parameters<typeof hybridSearch>[5];
};
export type QmdReadOptions = QmdProcessOptions & { caller?: QmdCallerContext; sdk?: SdkReader };

export async function executeQmdRead(
  context: QmdContext,
  request: QmdReadRequest,
  runner: QmdReadOptions = {},
): Promise<QmdReadResult> {
  const invocation = buildQmdInvocation(context, { ...request, ...(runner.timeoutMs === undefined ? {} : { timeoutMs: runner.timeoutMs }) });
  const caller: QmdCallerContext = runner.caller ?? {
    kind: "operator",
    allowedCollections: [...context.policy.readableCollections],
    capabilities: ["diagnostics", "read"],
  };
  const decision = authorizeQmdInvocation(context, invocation, caller);
  if (context.upstream && !runner.sdk) {
    assertCurrentDecision(context, invocation, caller, decision);
    const host = await (await import("../../qmd-bge-lab/runtime.ts")).reader(context);
    try { return await executeQmdRead(context, request, { ...runner, sdk: host.sdk }); }
    finally { await host.close(); }
  }
  if (runner.sdk) {
    const { store, indexKey, jinaKey, request: post } = runner.sdk;
    assertCurrentDecision(context, invocation, caller, decision);
    if (!indexKey || indexKey !== invocation.indexKey || store.dbPath !== context.physicalIndex.path) {
      throw qmdOperationError("SDK read binding mismatch.");
    }
    if (request.focus !== undefined) throw usageError("--focus is not supported by the SDK.");
    const { operation, query, limit } = request;
    const collections = [...invocation.collections];
    const start = Date.now();
    const signal = AbortSignal.timeout(invocation.timeoutMs);
    const expired = () => signal.aborted || Date.now() - start >= invocation.timeoutMs;
    try {
      const hits = await hybridSearch(store, query, collections, caller.allowedCollections, jinaKey, post,
        { mode: operation, limit: Math.max(10, limit ?? 5), signal });
      if (expired()) throw timeoutError("SDK search timed out.");
      const results = hits.slice(0, limit ?? 5).map(({ filepath, line, title, score, text }) =>
        ({ file: filepath, line, title, score, snippet: text }));
      const end = Date.now();
      return { stdout: JSON.stringify(results), data: {
        schema: `engram.qmd.${operation}.v1`, query, collections, results,
        ...(limit === undefined ? {} : { limit }),
        operationRecord: operationRecord(context, invocation, new Date(start).toISOString(),
          new Date(end).toISOString(), end - start, 0, null, false, caller, decision),
      }};
    } catch {
      if (expired()) throw timeoutError("SDK search timed out.");
      throw qmdOperationError("SDK search failed.");
    }
  }
  if (request.focus !== undefined) {
    if (request.operation !== "query" || !invocation.collections.includes(request.focus)) {
      throw usageError("--focus requires query and an explicitly requested collection.");
    }
    if (invocation.collections.length > 8) {
      // Authorize the whole request above and both narrower invocations independently.
      const start = performance.now();
      const lexical = await executeQmdRead(context, {
        operation: "search", collections: invocation.collections,
        query: request.query, timeoutMs: invocation.timeoutMs, limit: 32,
      }, runner);
      const lexicalMs = Math.ceil(performance.now() - start);
      const remaining = invocation.timeoutMs - lexicalMs;
      if (remaining <= 0) throw timeoutError("QMD focus budget exhausted.");
      const selected = new Set([request.focus]);
      for (const row of lexical.data.results) {
        const name = source(row, invocation.collections);
        if (selected.size < 8) selected.add(name);
      }
      const hybrid = await executeQmdRead(context, {
        operation: "query", query: request.query, collections: [...selected],
        limit: request.limit, timeoutMs: remaining,
      }, { ...runner, timeoutMs: remaining });
      for (const row of hybrid.data.results) source(row, hybrid.data.collections);
      return { stdout: hybrid.stdout, data: {
        ...hybrid.data, collections: invocation.collections,
        focus: { hybridCollections: hybrid.data.collections, lexicalMs, lexicalHits: lexical.data.results.length },
      }};
    }
  }
  const result = await runQmdInvocation(context, invocation, { ...runner, caller, decision });
  requireSuccessfulQmdRun(result);
  if (result.parseError || !Array.isArray(result.structuredData)) {
    throw qmdOperationError(`QMD ${request.operation} returned malformed JSON results.`, {
      ...qmdRunDetails(result),
      parseError: result.parseError?.message,
    });
  }
  return {
    stdout: result.stdout,
    data: {
      schema: `engram.qmd.${request.operation}.v1`,
      query: request.query,
      collections: [...invocation.collections],
      ...(request.limit === undefined ? {} : { limit: request.limit }),
      results: result.structuredData,
      operationRecord: result.operationRecord,
    },
  };
}

function source(row: unknown, allowed: string[]): string {
  const file = (row as { file?: unknown } | null)?.file;
  const name = typeof file === "string" && /^qmd:\/\/([^/]+)\//.exec(file)?.[1];
  if (!name || !allowed.includes(name)) throw qmdOperationError("Unexpected QMD focus source.");
  return name;
}
