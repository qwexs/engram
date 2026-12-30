// Cold Node process: keep the full runtime config outside the Bun worker.
import { createRequire } from "node:module";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

function mapRecord(value, pick) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("invalid route map");
  return Object.fromEntries(Object.entries(value).map(([k,v]) => [k, pick(v)]));
}

export function routesOnly(config, groups) {
  const agent = ({id, workspace}) => ({id, workspace});
  const entries = config.agents.entries;
  const agents = { entries: Array.isArray(entries) ? entries.map(agent) : mapRecord(entries, agent) };
  const bindings = config.bindings.map(({type, agentId, match, session}) => ({
    type, agentId, session: { dmScope: session?.dmScope },
    // Preserve extra match keys: a conditional route must never become exact.
    match: Object.fromEntries(Object.keys(match).map(k => [k,
      k === "peer" ? {kind: match.peer?.kind, id: match.peer?.id} :
      k === "channel" || k === "accountId" ? match[k] : true])),
  }));
  if (!groups) return {agents, bindings};
  const topics = g => g.topics == null ? undefined :
    mapRecord(g.topics, t => ({ enabled: t.enabled, agentId: t.agentId }));
  return {agents, bindings, channels: {telegram: {groups:
    mapRecord(config.channels.telegram.groups, g => ({enabled: g.enabled, topics: topics(g)}))}}};
}

async function main() {
  const require = createRequire(realpathSync(process.argv[2]));
  let path;
  try { path = require.resolve("openclaw/plugin-sdk/runtime-config-snapshot"); }
  catch (e) {
    if (!["MODULE_NOT_FOUND","ERR_PACKAGE_PATH_NOT_EXPORTED"].includes(e.code)) throw e;
    process.stdout.write("null");
    return;
  }
  const sdk = await import(pathToFileURL(path).href);
  await sdk.captureRuntimeConfigAsyncReader()();
  const routes = routesOnly(sdk.readRuntimeConfig(), process.argv[3] === "group");
  process.stdout.write(JSON.stringify(routes));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(() => { process.exitCode = 1; });
