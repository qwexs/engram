// Index positions, not job IDs: duplicates must be checked in original order.
// Malformed refs fall back to the original scan so short-circuit and error
// semantics are unchanged. Keep index growth bounded on oversized inputs.
export function jobCandidates<T extends {bundle?: {sourceRefs?: any[]}}>(jobs: T[]) {
  const byTrace = new Map<string, number[]>(), bySource = new Map<string, number[]>();
  let count = 0;
  function add(index: Map<string, number[]>, key: string, position: number) {
    const group = index.get(key);
    if (group) group.push(position);
    else index.set(key, [position]);
  }
  for (const [i, job] of jobs.entries()) {
    const refs = job.bundle?.sourceRefs;
    if (refs == null) continue;
    if (!Array.isArray(refs)) return () => jobs;
    for (const ref of refs) {
      if (++count > 100_000 || typeof ref?.traceId !== "string" || typeof ref.sourceTurnId !== "string")
        return () => jobs;
      add(byTrace, ref.traceId, i);
      add(bySource, ref.sourceTurnId, i);
    }
  }
  return (traces: Set<string>, sources: Set<string>) => {
    const hits = new Set<number>();
    for (const key of traces) for (const i of byTrace.get(key) ?? []) hits.add(i);
    for (const key of sources) for (const i of bySource.get(key) ?? []) hits.add(i);
    return [...hits].sort((a,b) => a-b).map(i => jobs[i]);
  };
}
