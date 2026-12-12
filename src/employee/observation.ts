import type { EmployeeScope } from "../context-delivery/domain-source.ts";
import { MemoryObservationLedger, sha256, type ObservationScope } from "../memory-observation/ledger.ts";
import { memoryObservationBinding, resolveMemoryObservationProjection } from "../memory-observation/projection.ts";
import { RUNTIME_AUTHORITY, RUNTIME_POLICY, RUNTIME_REGISTRY } from "../memory-observation/runtime-authority.ts";

export function admitEmployeeTurn(workspace: string, turn: {
  scope: EmployeeScope; runId: string; text: string; answer: string; completedAt: string;
}) {
  const { agentId: workspaceId, sessionKey: runtimeSessionKey, domain } = turn.scope;
  const current = resolveMemoryObservationProjection({workspace, workspaceId});
  const binding = memoryObservationBinding(current, runtimeSessionKey, workspace);
  if (!current.employeeBindings || !binding || binding.scopeId !== "employee:" + domain ||
      current.evaluation?.batch?.sourcePolicyDigest !== sha256(RUNTIME_POLICY)) throw Error("Unbound employee turn");
  const scope: ObservationScope = { workspaceId, runtimeSessionKey, scopeClass:binding.scopeClass, scopeId:binding.scopeId };
  const ledger = new MemoryObservationLedger({
    workspace, workspaceId, exactSessionKeys:[runtimeSessionKey],
    producerRegistry:RUNTIME_REGISTRY, authorityPolicy:RUNTIME_POLICY,
    limits: {
      evidenceTtlMs:current.limits.evidenceTtlHours * 3600000, maxJobs:current.limits.maxJobs,
      maxBytes:current.limits.maxBytes, maxQueueAgeMs:current.limits.maxQueueAgeHours * 3600000,
      maxAttempts:current.limits.maxAttempts, claimTtlMs:current.limits.claimTtlSeconds * 1000, maxInferenceCalls:1,
    },
    evaluatorEnabled:true, evaluationStartedAt:current.inference.evaluateAfter,
  });
  const sourceTurnId = "channel-user:v1:" + sha256([runtimeSessionKey, turn.runId]).slice(7);
  const evidence = { source:{role:"user", text:turn.text}, outcome:{role:"assistant", text:turn.answer, status:"reported_not_verified"} };
  return ledger.admit({
    scope, sourceTurnId, sourceCompletedAt:turn.completedAt, authority:RUNTIME_AUTHORITY,
    evidenceRefs:[{kind:"source-turn",ref:sourceTurnId,digest:sha256(evidence)}],
    redactedEvidence:evidence,
    trustedInputs:["completed-source-turn","runtime-session-key","workspace-binding","source-completion-time"],
  }).status;
}
