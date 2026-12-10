import { completeMarkdownRecords, h3MarkdownRecords, neutralizeDeliveryMarkers } from "./markdown-records.ts";

/** Legacy loaders have no owner policy; use the standard domain source cap. */
export const DEFAULT_DOMAIN_CONTEXT_BYTES = 12 * 1024;
export const DOMAIN_INSTRUCTIONS_TOO_LARGE = "DOMAIN_INSTRUCTIONS_TOO_LARGE";
const MAX_OPTIONAL_RECORD_BYTES = 2 * 1024;

export class DomainInstructionsBudgetError extends Error {
  readonly code = DOMAIN_INSTRUCTIONS_TOO_LARGE;
  constructor(readonly requiredBytes: number, readonly maxBytes: number) {
    super(`${DOMAIN_INSTRUCTIONS_TOO_LARGE}: complete instructions and framing require ${requiredBytes} bytes; cap ${maxBytes}`);
  }
}

/**
 * Read-only selection shared by both delivery paths. `measure` counts the final
 * wrapper too: optional history must never displace any part of the ruleset.
 * Raw changelog is deliberately not an input; status is the curated projection.
 */
export function buildBoundedDomainContext(options: {
  domainName: string;
  domainType: string;
  instructions: string;
  decisions: string;
  status: string;
  maxBytes: number;
  measure: (content: string) => number;
}): string {
  if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 128) throw new Error("invalid domain byte cap");
  const decisions = h3MarkdownRecords(options.decisions).reverse();
  const status = completeMarkdownRecords(options.status).reverse();
  const selectedDecisions: string[] = [];
  const selectedStatus: string[] = [];
  const instructions = neutralizeDeliveryMarkers(options.instructions.trim()) || "_empty_";
  const render = () => [
    "# Engram Domain Context",
    `Domain: ${neutralizeDeliveryMarkers(options.domainName)}`,
    `Type: ${neutralizeDeliveryMarkers(options.domainType)}`,
    `Accepted decisions: ${decisions.length}`,
    "",
    "## Domain instructions",
    instructions,
    "",
    "## Recent accepted decisions",
    selectedDecisions.join("\n\n") || "_empty_",
    "",
    "## Status",
    selectedStatus.join("\n\n") || "_empty_",
    "",
    `Optional records omitted: decisions=${decisions.length - selectedDecisions.length}; status=${status.length - selectedStatus.length}.`,
  ].join("\n");

  const requiredBytes = options.measure(render());
  if (requiredBytes > options.maxBytes) throw new DomainInstructionsBudgetError(requiredBytes, options.maxBytes);
  let decisionBytes = 0;
  for (const record of decisions) {
    const bytes = Buffer.byteLength(record, "utf8");
    if (selectedDecisions.length >= 3 || bytes > MAX_OPTIONAL_RECORD_BYTES || decisionBytes + bytes > 4 * 1024) continue;
    selectedDecisions.push(record);
    if (options.measure(render()) > options.maxBytes) selectedDecisions.pop();
    else decisionBytes += bytes;
  }
  for (const record of status) {
    // Avoid rendering known oversized optional records; keep looking for small ones.
    if (Buffer.byteLength(record, "utf8") > MAX_OPTIONAL_RECORD_BYTES) continue;
    selectedStatus.push(record);
    if (options.measure(render()) > options.maxBytes) selectedStatus.pop();
  }
  return render();
}
