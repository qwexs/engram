import { sourceDebtSnapshot } from "./source-debt.ts";
import { isAdmissionGapRecovered } from "./admission-gap-recovery.ts";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { sha256 } from "./ledger.ts";
import { ADMISSION_CHECKPOINT_SCHEMA, ADMISSION_CHECKPOINT_STAGES } from "./admission-store.ts";
import { completionAccountingSnapshot } from "./completion-accounting.ts";

export type WorkerStateRow = { path: string; value: Record<string, any> };
export type WorkerReadError = { path: string; error: string };
/** Metadata scan only; a corrupt row is evidence of incomplete accounting, never an empty queue. */
export function readWorkerRows(path: string, errors: WorkerReadError[]): WorkerStateRow[] {
  let names: string[];
  try { names = readdirSync(path); }
  catch (error: any) {
    if (error.code !== "ENOENT") errors.push({ path, error: "directory_unreadable" });
    return [];
  }
  return names.filter(name => name.endsWith(".json")).sort().flatMap(name => {
    const file = join(path, name);
    try {
      const value = JSON.parse(readFileSync(file, "utf8"));
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid_record");
      return [{ path: file, value }];
    } catch { errors.push({ path: file, error: "record_unreadable_or_invalid" }); return []; }
  });
}
export const WORKER_STALE_AFTER_SECONDS = 3600;
export function memoryWorkerSnapshot(workspace: string) {
  const root = join(workspace, "memory-state/memory-observation");
  const errors: WorkerReadError[] = [];
  const read = (path: string) => readWorkerRows(join(root, path), errors);
  return { root, observed: existsSync(root), captureObserved: existsSync(join(root, "v1")) || existsSync(join(root, "batch-live-store/memory-batch-live/v1")), errors,
    evaluator: read("v1/queues/evaluator"), daily: read("v1/consumers/daily-note/queue"),
    admission: read("v1/pre-admission/checkpoints"), envelopes: read("v1/envelopes"), completionFeeds: read("v1/completion-mirrors"),
    jobs: read("batch-live-store/memory-batch-live/v1/jobs"), done: read("batch-live-store/memory-batch-live/v1/done") };
}
/** Completed operator recovery replaces the old job, not its historical failure evidence. */
function recoveredBatchJob(job: WorkerStateRow): boolean {
  if (!/^sha256:[a-f0-9]{64}$/.test(job.value.jobId)) return false;
  const root = join(dirname(dirname(job.path)), "recoveries", job.value.jobId.slice(7));
  if (!existsSync(root)) return false;
  try {
    return readdirSync(root).filter(name => /^[a-f0-9]{64}$/.test(name)).some(name => {
      try {
        const read = (file: string) => JSON.parse(readFileSync(join(root, name, file), "utf8"));
        const completed = read("completed.json"), authorization = read("authorization.json"), failure = read("failure.json"), done = read("done.json");
        const expectedId = sha256({ schema: "engram.memory-batch-terminal-recovery.v1", jobId: job.value.jobId,
          authorizedBy: completed.authorizedBy, authorizedAt: completed.authorizedAt, reason: completed.reason });
        return completed.schema === "engram.memory-batch-terminal-recovery.v1" && completed.status === "requeued"
          && completed.jobId === job.value.jobId && completed.bundleId === job.value.bundle?.bundleId
          && completed.recoveryId === expectedId && name === expectedId.slice(7)
          && authorization.recoveryId === expectedId && authorization.jobId === job.value.jobId
          && authorization.doneDigest === sha256(done) && authorization.failureDigest === sha256(failure)
          && done.jobId === job.value.jobId && sha256(done) === sha256(failure)
          && Array.isArray(authorization.queues) && authorization.queues.length > 0
          && sha256(completed.traceIds) === sha256(authorization.traceIds)
          && authorization.queues.every((queue: any) => queue.originalDigest === sha256(queue.original) && queue.requeuedDigest === sha256(queue.requeued)
            && queue.original.traceId === queue.traceId && queue.requeued.traceId === queue.traceId && queue.requeued.status === "queued");
      } catch { return false; }
    });
  } catch { return false; }
}

/** A filename in done/ is not completion evidence by itself. Verify the
 * schema-bound identity against the immutable job before excluding it from
 * batch backlog. */
export function verifiedDoneJobId(done: WorkerStateRow, jobs: WorkerStateRow[] | ReadonlyMap<string,WorkerStateRow>, errors: WorkerReadError[]): string | null {
  const value = done.value;
  const job = (Array.isArray(jobs) ? jobs.find(row => row.value.jobId === value.jobId) : jobs.get(value.jobId))?.value;
  if (!job || !/^sha256:[a-f0-9]{64}$/.test(value.jobId) || value.bundleId !== job.bundle?.bundleId) {
    errors.push({ path: done.path, error: "invalid_done_record" });
    return null;
  }
  const identity = (() => {
    if (["engram.memory-batch-live-terminal.v1", "engram.memory-batch-live-terminal.v2"].includes(value.schema)) {
      const { terminalId, ...base } = value;
      return terminalId === sha256(base);
    }
    if (value.schema === "engram.memory-batch-live-failure.v1") {
      const { failureId, ...base } = value;
      return failureId === sha256(base);
    }
    if (value.schema === "engram.memory-batch-live-reconciliation.v1") {
      const { reconciliationId, ...base } = value;
      return reconciliationId === sha256(base) && value.evaluationPolicyDigest === job.evaluationPolicyDigest
        && sha256(value.sources?.map((source: any) => source.traceId)) === sha256(job.bundle?.sourceRefs?.map((source: any) => source.traceId));
    }
    if (value.schema === "engram.memory-batch-accounting-reconciliation.v1") {
      const { reconciliationId, ...base } = value;
      return reconciliationId === sha256(base) && value.jobDigest === sha256(job)
        && value.evaluationPolicyDigest === job.evaluationPolicyDigest
        && ["terminal_failure_accounted", "superseded_by_completed_job", "expired_without_evaluation"].includes(value.outcome)
        && sha256(value.sourceStates?.map((source: any) => source.traceId)) === sha256(job.bundle?.sourceRefs?.map((source: any) => source.traceId));
    }
    if(value.schema === "engram.memory-expired-orphan-accounting.v1"){
      const {accountingId,...base}=value;
      if(accountingId!==sha256(base)||value.jobDigest!==sha256(job)||value.evaluationPolicyDigest!==job.evaluationPolicyDigest
        ||value.outcome!=="historical_orphan_quarantined"||value.closedSources!==0||value.canonicalWrites!==0
        ||sha256(value.traceIds)!==sha256(job.bundle.sourceRefs.map((s:any)=>s.traceId))
        ||!Array.isArray(value.debtRecordIds)||value.debtRecordIds.length!==value.traceIds.length
        ||!Array.isArray(value.debtIds)||value.debtIds.length!==value.traceIds.length)return false;
      return value.debtRecordIds.every((id:string,index:number)=>{
        if(!/^sha256:[a-f0-9]{64}$/.test(id))return false;
        const path=join(dirname(done.path),'../../../../source-debt/v1/failures',id.slice(7)+'.json');
        if(!existsSync(path))return false;
        const r=JSON.parse(readFileSync(path,'utf8')),{recordId,...body}=r;
        return recordId===id&&recordId===sha256(body)&&r.traceId===value.traceIds[index]&&r.debtId===value.debtIds[index]
          &&r.reasonCode==='expired_orphan_batch_source'&&r.batchParents?.some((p:any)=>p.jobId===job.jobId&&p.jobDigest===sha256(job));
      });
    }
    return false;
  })();
  if (!identity) {
    errors.push({ path: done.path, error: "invalid_done_record" });
    return null;
  }
  return value.jobId;
}
/** Accounting only: never mutates queues or changes the process-success contract. */
export function memoryWorkerHealth(workspace: string, now = new Date(), options: { staleAfterSeconds?: number; claimTtlSeconds?: number } = {}) {
  const snapshot = memoryWorkerSnapshot(workspace);
  const completeness = sourceDebtSnapshot(workspace, now);
  const { evaluator, daily, admission, envelopes, jobs, done, errors } = snapshot;
  const stopped = new Set(completeness.corrupt ? [] : completeness.writtenOffIds ?? []);
  const stoppedTraces = new Set<string>(), stoppedCandidates = new Set<string>();
  if (stopped.size) {
    for (const { value: r } of readWorkerRows(join(snapshot.root, 'source-debt/v1/failures'), errors)) if (stopped.has(r.debtId)) {
      if (r.traceId) stoppedTraces.add(r.traceId);
      if (r.candidateId) stoppedCandidates.add(r.candidateId);
    }
    for (const { value: l } of readWorkerRows(join(snapshot.root, 'source-debt/v1/links'), errors)) if (stopped.has(l.debtId) && l.traceId) stoppedTraces.add(l.traceId);
    for (const cp of admission) if (stoppedCandidates.has(cp.value.candidateId) && cp.value.sourceTurnId)
      for (const e of envelopes) if (e.value.sourceTurnId === cp.value.sourceTurnId) stoppedTraces.add(e.value.traceId);
  }
  for(const row of snapshot.completionFeeds) if(!["engram.completion-mirror-feed.v1","engram.completion-unresolved.v1"].includes(row.value.schema))
    errors.push({path:row.path,error:"invalid_completion_record_schema"});
  const unresolvedCompletionRows = snapshot.completionFeeds.filter(row => row.value.schema === "engram.completion-unresolved.v1");
  const feeds = snapshot.completionFeeds.filter(row => row.value.schema === "engram.completion-mirror-feed.v1");
  for (const row of feeds) {
    const {digest,...base}=row.value;
    if (digest !== sha256(base) || !Array.isArray(row.value.pending)) errors.push({path:row.path,error:"invalid_completion_feed"});
  }
  const completionBlocked = feeds.filter(row=>row.value.blocked && row.value.pending?.length).length;
  const completionPending = feeds.reduce((sum,row)=>sum+(Array.isArray(row.value.pending)?row.value.pending.length:0),0);
  const staleAfterSeconds = options.staleAfterSeconds ?? WORKER_STALE_AFTER_SECONDS;
  const claimTtlSeconds = options.claimTtlSeconds ?? 300;
  const terminalOk = new Set(["semantic_contextual_asserted", "semantic_contextual_supports", "semantic_contextual_duplicate", "semantic_contextual_skip", "semantic_batch_write", "semantic_batch_skip", "semantic_batch_grouped_no_assertion", "semantic_write", "semantic_skip", "semantic_skip_noise", "semantic_skip_already_captured", "semantic_skip_incomplete", "pre_activation_not_evaluated"]);
  const dailyOk = new Set(["canonical_applied", "duplicate_receipt", "policy_superseded_before_apply"]);
  const completionAccounting = completionAccountingSnapshot(workspace, now);
  errors.push(...completionAccounting.errors);
  // Keep deadline receipts as immutable history, but do not report active debt
  // after the same exact source was admitted, evaluated and canonically applied.
  const accountedCompletionRows = unresolvedCompletionRows.filter(row => {
    if (completionAccounting.effects.has(sha256(row.value))) return true;
    const request = row.value.request;
    if (!request || !/^sha256:[a-f0-9]{64}$/.test(request.candidateId ?? "")
      || !/^channel-user:v1:[a-f0-9]{64}$/.test(request.sourceTurnId ?? "")) return false;
    const checkpoint = admission.find(item => item.value.candidateId === request.candidateId
      && item.value.sourceTurnId === request.sourceTurnId && item.value.stage === "ledger_admitted");
    const envelope = envelopes.find(item => item.value.schema === "engram.memory-observation-job.v1"
      && item.value.sourceTurnId === request.sourceTurnId && /^sha256:[a-f0-9]{64}$/.test(item.value.traceId ?? ""));
    return !!checkpoint && !!envelope
      && evaluator.some(item => item.value.traceId === envelope.value.traceId && item.value.status === "terminal" && terminalOk.has(item.value.reasonCode))
      && daily.some(item => item.value.traceId === envelope.value.traceId && item.value.status === "terminal" && dailyOk.has(item.value.reasonCode));
  });
  const historicalCompletionUnresolved = unresolvedCompletionRows.length;
  const accountedCompletionUnresolved = accountedCompletionRows.length;
  const accountedCompletionRowsSet = new Set(accountedCompletionRows);
  const stoppedCompletionUnresolved = unresolvedCompletionRows.filter(row => !accountedCompletionRowsSet.has(row)
    && (stoppedCandidates.has(row.value.request?.candidateId) || completionAccounting.stopped.has(sha256(row.value)))).length;
  const completionUnresolved = historicalCompletionUnresolved - accountedCompletionUnresolved - stoppedCompletionUnresolved;
  for (const [rows, statuses] of [[evaluator, ["queued", "claimed", "terminal"]], [daily, ["queued", "claimed", "qmd_pending", "terminal"]]] as const) {
    for (const row of rows) if (!statuses.includes(row.value.status)) errors.push({ path: row.path, error: "invalid_queue_status" });
  }
  for (const [rows, schema] of [[evaluator, "engram.memory-observation-ledger-queue.v1"], [daily, "engram.memory-observation-consumer-queue.v1"], [admission, ADMISSION_CHECKPOINT_SCHEMA]] as const) {
    for (const row of rows) if (row.value.schema !== schema) errors.push({ path: row.path, error: "invalid_record_schema" });
  }
  for (const row of [...evaluator, ...daily]) if (row.value.status === "claimed" && !Number.isFinite(Date.parse(row.value.claimedAt))) errors.push({ path: row.path, error: "invalid_claim_timestamp" });
  for (const row of admission) if (!(ADMISSION_CHECKPOINT_STAGES as readonly string[]).includes(row.value.stage)) errors.push({ path: row.path, error: "invalid_admission_stage" });
  const pending = evaluator.filter(row => row.value.status !== "terminal");
  const dailyPending = daily.filter(row => row.value.status !== "terminal");
  const admissionPending = admission.filter(row => !["terminal_gap", "ledger_admitted"].includes(row.value.stage));
  // Match Array.find semantics even for duplicate job ids.
  const byJobId = new Map<string, WorkerStateRow>();
  for (const row of jobs) if (!byJobId.has(row.value.jobId)) byJobId.set(row.value.jobId, row);
  const doneIds = new Set(done.map(row => verifiedDoneJobId(row, byJobId, errors)).filter((value): value is string => value !== null));
  const unfinishedJobs = jobs.filter(row => !row.value.jobId || !doneIds.has(row.value.jobId));
  const recoveredJobs = unfinishedJobs.filter(recoveredBatchJob);
  const recoveredJobsSet = new Set(recoveredJobs);
  const batchPending = unfinishedJobs.filter(row => !recoveredJobsSet.has(row));
  const historicalFailures = evaluator.filter(row => row.value.status === "terminal" && !terminalOk.has(row.value.reasonCode));
  const failures = historicalFailures.filter(row => !stoppedTraces.has(row.value.traceId));
  const dailyFailures = daily.filter(row => row.value.status === "terminal" && !dailyOk.has(row.value.reasonCode));
  const waiting = pending.filter(row => row.value.reasonCode === "semantic_batch_defer");
  const waitingExpiry = new Map<WorkerStateRow, number>();
  for (const row of waiting) {
    const traceId = String(row.value.traceId ?? "");
    const evidencePath = /^sha256:[a-f0-9]{64}$/.test(traceId) ? join(snapshot.root, "v1/evidence", `${traceId.slice(7)}.json`) : "";
    try {
      const evidence = JSON.parse(readFileSync(evidencePath, "utf8"));
      const expiresAt = Date.parse(evidence.expiresAt);
      if (evidence.traceId !== traceId || !Number.isFinite(expiresAt)) throw new Error("invalid waiting evidence");
      waitingExpiry.set(row, expiresAt);
    } catch { errors.push({ path: evidencePath || row.path, error: "waiting_evidence_unavailable_or_invalid" }); }
  }
  const expiredWaitingContext = waiting.filter(row => (waitingExpiry.get(row) ?? 0) <= now.getTime()).length;
  const historicalGaps = admission.filter(row => row.value.stage === "terminal_gap");
  // Native command sessions never promise a conversational completion pair
  // (captureMessageReceived ignores them). Preserve, but classify, old gaps.
  const nativeCommandGaps = historicalGaps.filter(row => /^agent:[^:]+:telegram:slash:[^:]+$/.test(row.value.scope?.runtimeSessionKey ?? ""));
  const nativeCommandGapsSet = new Set(nativeCommandGaps);
  const conversationalGaps = historicalGaps.filter(row => !nativeCommandGapsSet.has(row));
  const recovered = conversationalGaps.filter(row => isAdmissionGapRecovered(workspace, row.value as any));
  const recoveredSet = new Set(recovered);
  const gaps = conversationalGaps.filter(row => !recoveredSet.has(row) && !stoppedCandidates.has(row.value.candidateId));
  const age = (row: WorkerStateRow) => {
    const created = Date.parse(row.value.createdAt);
    if (!Number.isFinite(created)) { errors.push({ path: row.path, error: "invalid_pending_timestamp" }); return 0; }
    return Math.max(0, Math.round((now.getTime() - created) / 1000));
  };
  const stages = Object.fromEntries(Object.entries({ evaluator: pending, daily: dailyPending, admission: admissionPending, batch: batchPending })
    .map(([stage, rows]) => {
      const ages = rows.map(age);
      const overdue = rows.filter(row => {
        if (stage === "evaluator" && row.value.reasonCode === "semantic_batch_defer") return (waitingExpiry.get(row) ?? 0) <= now.getTime();
        const due = Date.parse(row.value.nextAttemptAt ?? row.value.expiresAt ?? row.value.createdAt);
        return Number.isFinite(due) && (now.getTime() - due) / 1000 > staleAfterSeconds;
      });
      const stale = rows.filter((row, index) => ages[index]! > staleAfterSeconds
        && !(stage === "evaluator" && row.value.reasonCode === "semantic_batch_defer" && (waitingExpiry.get(row) ?? 0) > now.getTime()));
      return [stage, { pending: rows.length, oldestPendingAgeSeconds: Math.max(0, ...ages), stale: stale.length, overdue: overdue.length }];
    }));
  const expiredClaims = [...pending, ...dailyPending].filter(row => row.value.status === "claimed"
    && Number.isFinite(Date.parse(row.value.claimedAt)) && now.getTime() - Date.parse(row.value.claimedAt) > claimTtlSeconds * 1000).length;
  const stalledAdmission = admissionPending.filter(row => age(row)>staleAfterSeconds);
  const admissionByStage = Object.fromEntries(ADMISSION_CHECKPOINT_STAGES.map(stage =>
    [stage, stalledAdmission.filter(row => row.value.stage === stage).length]));
  const stalled = Object.values(stages).some(stage => stage.stale || stage.overdue);
  const totalPending = pending.length + dailyPending.length + admissionPending.length + batchPending.length + completionPending;
  return { completeness, sourceDebtOpen: completeness.openIds.length, sourceDebtClosed: completeness.closedIds.length, sourceDebtWrittenOff: completeness.writtenOffIds?.length ?? 0,
    sourceDebtAutomaticallyStopped: completeness.automaticallyStoppedIds?.length ?? 0,
    status: completeness.corrupt || completeness.openIds.length || failures.length || gaps.length || dailyFailures.length || errors.length || stalled || expiredClaims || completionUnresolved || completionBlocked ? "degraded" : !snapshot.captureObserved ? "not_observed" : waiting.length ? "waiting_context" : totalPending || completionPending ? "pending" : stopped.size ? "accounted_incomplete" : "ok",
    completionPending, completionBlocked, completionUnresolved, historicalCompletionUnresolved, accountedCompletionUnresolved, stoppedCompletionUnresolved,
    pending: pending.length, totalPending, waitingContext: waiting.length, expiredWaitingContext, terminalFailures: failures.length, historicalTerminalFailures: historicalFailures.length, admissionGaps: gaps.length,
    recoveredAdmissionGaps: recovered.length, historicalAdmissionGaps: historicalGaps.length, nativeCommandGaps: nativeCommandGaps.length,
    dailyPending: dailyPending.length, qmdPending: dailyPending.filter(row => row.value.status === "qmd_pending" || row.value.phase === "qmd").length,
    admissionByStage, admissionPending: admissionPending.length, batchPending: batchPending.length, recoveredBatchJobs: recoveredJobs.length, expiredClaims,
    dailyFailures: dailyFailures.length, oldestPendingAgeSeconds: Math.max(0, ...Object.values(stages).map(stage => stage.oldestPendingAgeSeconds)),
    stages, corruptRecords: errors.length, errors,
    reasons: [...new Set([...failures, ...dailyFailures].map(row => String(row.value.reasonCode))
      .concat([...new Set(stalledAdmission.map(row => "stalled_admission_"+row.value.stage))])
      .concat(expiredWaitingContext ? ["semantic_batch_defer_expired"] : []))].sort() };
}
