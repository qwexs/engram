import { parseArgv } from "../cli/args.ts";
import { policyError, qmdOperationError } from "../cli/errors.ts";
import { route } from "../cli/router.ts";

// The trusted host resolves the workspace and collection from the authenticated session.
export async function searchEmployee(
  workspace: string, sessionKey: string, collection: string, query: string,
): Promise<Array<{ file: string; snippet: string }>> {
  if (!sessionKey.trim() || !/^employee-[a-f0-9]{64}$/.test(collection) || /^\s*-|\0/.test(query)) {
    throw policyError("Invalid employee search request.");
  }
  const result = await route(parseArgv([
    "--workspace", workspace, "--timeout-ms", "4000", "qmd", "--",
    "search", query, "-c", collection, "--limit", "4",
  ]), {
    kind: "employee", sessionKey, domain: collection, allowedCollections: [collection], capabilities: ["read"],
  });
  if (result.kind !== "qmd-read" || result.command !== "qmd.search"
    || result.data.operationRecord.caller.kind !== "employee" || result.data.results.length > 4) {
    throw policyError("Unexpected employee search response.");
  }

  const prefix = `qmd://${collection}/`;
  return result.data.results.map(row => {
    if (!row || typeof row !== "object" || !("file" in row) || typeof row.file !== "string"
      || !row.file.startsWith(prefix) || !/^(?:scope|\d{4}-\d{2}-\d{2})\.md$/.test(row.file.slice(prefix.length))
      || !("snippet" in row) || typeof row.snippet !== "string") {
      throw qmdOperationError("Invalid employee search result.");
    }
    return { file: row.file, snippet: row.snippet };
  });
}
