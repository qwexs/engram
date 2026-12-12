import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { resolveKgDefaultContext } from "../kg-v3/context.ts";
import { defaultContextArchiveLeakage } from "../kg-v3/benchmark.ts";
import { resolveRuleContext, type RuleContextTargetV1 } from "../oll/rule-context.ts";
import type {
  CanonicalDeliveryScope,
  DeliveryReason,
  DeliverySource,
  DeliverySourceBlock,
  DeliverySourceOutcome,
} from "./contracts.ts";
import { renderedDeliverySourceBytes } from "./contracts.ts";
import { resolveExactDomainBinding, type EmployeeScope } from "./domain-source.ts";
import { buildBoundedDomainContext, DomainInstructionsBudgetError } from "./domain-context.ts";

export class DeliverySourceAdapterError extends Error {
  constructor(readonly reason: DeliveryReason, message: string) {
    super(message);
  }
}

function sha256(value: string): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function readInside(workspace: string, relativePath: string): string {
  const root = realpathSync(resolve(workspace));
  const path = realpathSync(resolve(join(root, relativePath)));
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  if (!path.startsWith(prefix)) throw new DeliverySourceAdapterError("SOURCE_INVALID", "context source path escapes workspace");
  const before = statSync(path);
  if (!before.isFile()) throw new DeliverySourceAdapterError("SOURCE_INVALID", "context source is not a regular file");
  const content = readFileSync(path, "utf8");
  const after = statSync(path);
  if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
    throw new DeliverySourceAdapterError("SNAPSHOT_UNAVAILABLE", "context source changed during snapshot read");
  }
  return content;
}

export function resolveKgContextSource(options: {
  workspace: string;
  workspaceId: string;
  scope: CanonicalDeliveryScope;
  trustedPeer: boolean;
}): DeliverySourceOutcome {
  const allowed = options.scope.kind === "main"
    || (options.scope.kind === "peer-direct" && options.trustedPeer);
  if (!allowed) return { source: "kg", status: "omitted", reason: "SCOPE_DENIED" };
  const context = resolveKgDefaultContext({ workspace: options.workspace, workspaceId: options.workspaceId });
  if (context.mode !== "v3-current" || context.archiveIncludedInDefault || context.sources.length !== 1) {
    return { source: "kg", status: "omitted", reason: "SOURCE_INVALID" };
  }
  const content = readInside(options.workspace, context.sources[0]!).trim();
  if (!content) return { source: "kg", status: "omitted", reason: "SOURCE_MISSING" };
  if (defaultContextArchiveLeakage({ ...context, embeddedBodies: [content] })) {
    return { source: "kg", status: "omitted", reason: "SOURCE_INVALID" };
  }
  return {
    source: "kg",
    status: "selected",
    block: { source: "kg", artifactDigest: sha256(content), content },
  };
}

export function resolveOllContextSource(options: {
  workspace: string;
  stateRoot: string;
  target: RuleContextTargetV1;
  now?: string;
}): DeliverySourceOutcome {
  const config = JSON.parse(readInside(options.workspace, "engram.json"));
  if (config?.oll?.adaptation?.mode !== "active") {
    return { source: "oll", status: "omitted", reason: "SOURCE_MISSING" };
  }
  const request = {
    workspace: options.workspace,
    stateRoot: options.stateRoot,
    target: options.target,
    now: options.now,
  };
  const resolution = resolveRuleContext(request);
  const readBack = resolveRuleContext(request);
  if (resolution.status !== readBack.status || resolution.contextHash !== readBack.contextHash
    || resolution.payload !== readBack.payload || JSON.stringify(resolution.provenance) !== JSON.stringify(readBack.provenance)) {
    return { source: "oll", status: "omitted", reason: "SNAPSHOT_UNAVAILABLE" };
  }
  if (resolution.status === "overflow") return { source: "oll", status: "omitted", reason: "BUDGET_SOURCE_CAP" };
  if (!resolution.payload) {
    return { source: "oll", status: "omitted", reason: resolution.conflicts.length ? "SOURCE_INVALID" : "SOURCE_MISSING" };
  }
  return {
    source: "oll",
    status: "selected",
    block: { source: "oll", artifactDigest: sha256(resolution.payload), content: resolution.payload },
  };
}

export function resolveDomainContextSource(options: {
  workspace: string;
  workspaceId: string;
  scope: CanonicalDeliveryScope | EmployeeScope;
  maxRenderedBytes: number;
}): DeliverySourceOutcome {
  if (!Number.isSafeInteger(options.maxRenderedBytes) || options.maxRenderedBytes < 128) {
    throw new DeliverySourceAdapterError("SOURCE_INVALID", "invalid domain rendered-byte cap");
  }
  if (options.scope.kind === "main") return { source: "domain", status: "omitted", reason: "SCOPE_DENIED" };
  const registryBefore = readInside(options.workspace, "memory/domains/registry.json");
  const binding = resolveExactDomainBinding(options);
  if (!binding) return { source: "domain", status: "omitted", reason: "DOMAIN_UNBOUND" };

  const domainBase = `memory/domains/${binding.domainName}`;
  if (options.scope.kind === "employee") {
    for (const file of ["decisions", "status", "changelog", "agents"]) {
      const expected = join(binding.domainDir, file + ".md");
      if (realpathSync(expected) !== expected) throw new DeliverySourceAdapterError("SOURCE_INVALID", "aliased domain file");
    }
  }
  const decisions = readInside(options.workspace, `${domainBase}/decisions.md`);
  const status = readInside(options.workspace, `${domainBase}/status.md`);
  const changelog = readInside(options.workspace, `${domainBase}/changelog.md`);
  const agents = readInside(options.workspace, `${domainBase}/agents.md`);
  const registryAfter = readInside(options.workspace, "memory/domains/registry.json");
  if (sha256(registryBefore) !== sha256(registryAfter)) {
    return { source: "domain", status: "omitted", reason: "SNAPSHOT_UNAVAILABLE" };
  }
  let content: string;
  try {
    content = buildBoundedDomainContext({
      domainName: binding.domainName,
      domainType: binding.domainType,
      instructions: agents,
      decisions,
      status,
      maxBytes: options.maxRenderedBytes,
      measure: (body) => renderedDeliverySourceBytes({ source: "domain", artifactDigest: sha256(body), content: body }),
    });
  } catch (error) {
    if (error instanceof DomainInstructionsBudgetError) {
      return { source: "domain", status: "omitted", reason: error.code };
    }
    throw error;
  }
  const stableFiles = { decisions, status, changelog, agents };
  for (const [name, value] of Object.entries(stableFiles)) {
    if (sha256(readInside(options.workspace, `${domainBase}/${name}.md`)) !== sha256(value)) {
      return { source: "domain", status: "omitted", reason: "SNAPSHOT_UNAVAILABLE" };
    }
  }
  const artifactDigest = sha256(content);
  return {
    source: "domain",
    status: "selected",
    block: { source: "domain", artifactDigest, content },
  };
}

export function splitSourceOutcomes(outcomes: DeliverySourceOutcome[]): {
  sources: DeliverySourceBlock[];
  omissions: Array<{ source: DeliverySource; reason: DeliveryReason }>;
} {
  return {
    sources: outcomes.flatMap((outcome) => outcome.status === "selected" ? [outcome.block] : []),
    omissions: outcomes.flatMap((outcome) => outcome.status === "omitted" ? [{ source: outcome.source, reason: outcome.reason }] : []),
  };
}
