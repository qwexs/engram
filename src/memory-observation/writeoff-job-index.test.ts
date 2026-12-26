import { expect, test } from "bun:test";
import { jobCandidates } from "./writeoff-job-index.ts";

test("indexed jobs preserve all matches, input order and repeated jobs", () => {
  const jobs = Array.from({length: 120}, (_, i) => ({
    jobId: i % 4,
    bundle: {sourceRefs: [i, i+1, i].map(n => ({traceId: String(n%11), sourceTurnId: String(n%17)}))},
  }));
  jobs.push(jobs[0]!);
  const candidates = jobCandidates(jobs);
  for (let i = 0; i < 32; i++) {
    const traces = new Set(i%3 === 0 ? [] : [String(i%11),String((i+4)%11)]);
    const sources = new Set(i%3 === 1 ? [] : [String(i%17)]);
    const scan = jobs.filter(j => j.bundle.sourceRefs.some(r => traces.has(r.traceId) || sources.has(r.sourceTurnId)));
    expect(candidates(traces, sources)).toEqual(scan);
  }
});
test("incomplete or malformed references keep full fail-closed scan", () => {
  for (const ref of [null, {}, {traceId:"only"}, {sourceTurnId:"only"}]) {
    const jobs = [{bundle:{sourceRefs:[ref]}}];
    expect(jobCandidates(jobs)(new Set(),new Set())).toBe(jobs);
  }
});
