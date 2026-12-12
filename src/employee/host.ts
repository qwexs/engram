import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { EmployeeBindings, InvalidBinding, type Runtime } from "./bindings.ts";
import { serve, type Turn, type WebConfig } from "./socket.ts";
import type { Request } from "./memory.ts";

type Context = Runtime & { workspaceDir: string; runId: string; trigger?: string; inputProvenance?: { kind?: string } };
type Pending = Turn & Runtime & { timer: NodeJS.Timeout; capture?: Promise<string> };
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

// Only trusted server input can request a write. Ambiguous multi-sentence
// commands need clarification instead of saving reply instructions.
export function explicitNote(text: string) {
  const match = /^(?:запомни|remember):[ \t]*([\s\S]*)$/iu.exec(text.trim());
  if (!match) return;
  const note = match[1]!.trim();
  return note.length <= 2048 && !/^-|[\r\n]|[.!?]\s|<!--|\0/.test(note) ? note : "";
}

export function searchTerms(text: string) {
  // QMD BM25 requires every term. Drop common question words, never pass
  // option tokens or the full prompt to a command line.
  const words = text.slice(0, 512).match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.filter(word => !/^(?:вспомни|найди|покажи|како[ей]|какая|какие|что|как|мо[еёяи]|меня|мой|только|последн(?:яя|ий|ее|ие)|latest|last|сохран[её]нное|назови|напиши|мне|пожалуйста|what|is|my|the|was|remember|find|please|tell)$/iu.test(word)).slice(0, 8).join(" ");
}

export function invoke(config: WebConfig, workspace: string, input: Request): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(config.bun, ["--no-env-file", join(config.root, "src/employee/memory.ts")], {
      cwd: workspace, timeout: 8000, maxBuffer: 32_768, encoding: "utf8",
      env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: workspace, TZ: process.env.TZ, ENGRAM_TZ: process.env.ENGRAM_TZ },
    }, (error, stdout) => {
      try {
        if (error) throw error;
        const value = JSON.parse(stdout);
        if (typeof value !== "string") throw Error();
        resolve(value);
      } catch { reject(Error("Employee memory unavailable")); }
    });
    child.stdin!.on("error", reject).end(JSON.stringify(input));
  });
}

// Some Gateway builds reject an empty tool surface when the installation
// has a global alsoAllow. Permit only the native status entry in that case.
// The prompt restriction and the execution veto still disable every call.
export function isolatedTools(tools?: Record<string, unknown>) {
  if (!tools || Object.keys(tools).some(key => !["profile", "allow", "deny"].includes(key))) return false;
  return (Array.isArray(tools.deny) && tools.deny.includes("*") && tools.allow === undefined) ||
    (Array.isArray(tools.allow) && tools.allow.length === 1 && tools.allow[0] === "session_status" && tools.deny === undefined);
}

export function registerEmployeeHost(api: any, config: WebConfig, execute = invoke) {
  let bindings: EmployeeBindings | undefined;
  let workspace: string;
  let stop: (() => Promise<void>) | undefined;
  const turns = new Map<string, Pending>();
  const check = (ctx: Context) => {
    const item = turns.get(ctx.runId);
    if (!item || !bindings || ctx.agentId !== config.agentId || ctx.sessionKey !== item.sessionKey ||
        ctx.sessionId !== item.sessionId || ctx.workspaceDir !== workspace ||
        (ctx.trigger && ctx.trigger !== "user") ||
        (ctx.inputProvenance && ctx.inputProvenance.kind !== "external_user")) return;
    const domain = bindings.bound(ctx);
    const scope = { kind: "employee" as const, domain, agentId: ctx.agentId, sessionKey: ctx.sessionKey };
    return { item, scope };
  };

  api.registerService({
    id: "engram-employee",
    async start() {
      const current = api.runtime.config.current();
      const entry = current.agents?.entries?.[config.agentId];
      const hooks = current.plugins?.entries?.["engram-context-delivery"]?.hooks;
      if (!entry?.workspace || entry.default || current.agents?.default === config.agentId ||
          hooks?.allowConversationAccess !== true || hooks?.allowPromptInjection !== true ||
          !isAbsolute(config.bun) || !isAbsolute(config.root) || !isolatedTools(entry.tools) ||
          current.bindings?.some((b: any) => b.agentId === config.agentId))
        throw Error("Expected dedicated employee dashboard agent without tools or external routes");
      workspace = realpathSync(entry.workspace);
      const db = new EmployeeBindings(join(config.directory, "private"), config);
      try {
        stop = await serve(config, async (input, turn) => {
          const domain = "request" in input ? db.candidate(input) : db.verify(input);
          const { sessionKey, agentId } = "request" in input ? input.request : input;
          const scope = { kind: "employee" as const, domain, agentId, sessionKey };
          if (await execute(config, workspace, { scope, action: "check" }) !== "ready") throw Error();
          if ("request" in input) {
            db.register(input);
            return;
          }
          if (turn === undefined) return;
          if (!turn || typeof turn.runId !== "string" || !uuid.test(turn.runId) ||
              typeof turn.text !== "string" || !turn.text.trim() || turn.text.length > 65536 ||
              Object.keys(turn).length !== 2) throw new InvalidBinding();
          const prior = turns.get(turn.runId);
          if (prior) {
            if (prior.sessionKey !== sessionKey || prior.sessionId !== input.sessionId || prior.text !== turn.text)
              throw new InvalidBinding();
            return;
          }
          if (turns.size >= 128) throw Error();
          const timer = setTimeout(() => turns.delete(turn.runId), 180_000);
          timer.unref();
          turns.set(turn.runId, { ...turn, sessionKey, agentId, sessionId: input.sessionId, timer });
        });
        bindings = db;
      } catch (e) { db.close(); throw e; }
    },
    async stop() {
      await stop?.();
      for (const turn of turns.values()) clearTimeout(turn.timer);
      turns.clear();
      bindings?.close();
      bindings = undefined;
    },
  });

  api.on("before_tool_call", (_event: unknown, ctx: { agentId?: string; sessionKey?: string }) => {
    if (ctx.agentId === config.agentId || ctx.sessionKey?.startsWith("agent:" + config.agentId + ":")) {
      return { block: true, blockReason: "Tools are disabled for employee chats." };
    }
  });

  // Capture is a separate host phase. Prompt delivery below is read-only.
  api.on("agent_turn_prepare", async (_event: unknown, ctx: Context) => {
    const active = check(ctx);
    if (!active) return;
    const { item, scope } = active;
    const note = explicitNote(item.text);
    if (note) {
      item.capture ??= execute(config, workspace, { scope, action: "capture", runId: item.runId, note })
        .catch(() => "unconfirmed");
      await item.capture;
    }
  });
  api.on("agent_end", (_event: unknown, ctx: Context) => {
    const item = turns.get(ctx.runId);
    if (item && item.agentId === ctx.agentId && item.sessionKey === ctx.sessionKey && item.sessionId === ctx.sessionId) {
      clearTimeout(item.timer);
      turns.delete(ctx.runId);
    }
  });
  return async (ctx: Context) => {
    const unavailable = { toolsAllow: [], prependContext: "Personal memory unavailable. Do not claim a save or recall." };
    try {
      const active = check(ctx);
      if (!active) return unavailable;
      const { item, scope } = active;
      const note = explicitNote(item.text);
      const query = note === undefined ? searchTerms(item.text) : "";
      const result = await execute(config, workspace, { scope, action: "recall", query });
      if (turns.get(ctx.runId) !== item) return unavailable;
      const state = note === undefined ? "no save requested" : !note ? "not saved; ask for one short fact" :
        await item.capture ?? "unconfirmed";
      return { toolsAllow: [], prependContext: "Employee note status: " + state + "\n" + result };
    } catch { return unavailable; }
  };
}
