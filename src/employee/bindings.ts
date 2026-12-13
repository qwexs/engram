import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export type Assignment = { spaceId: string; agentId: string };
export type Identity = Assignment & { provider: "oidc"; subject: string; sessionKey: string };
export type Registration = {
  assignedDraftAgentId: string;
  request: Identity;
  verifiedSession: {
    ownerVerified: true; runStarted: false; key: string; agentId: string; sessionId: string;
  };
};
export type Status = Identity & { sessionId: string };
export type Runtime = { sessionKey: string; sessionId: string; agentId: string };

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const digest = (parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const fields = (data: unknown, keys: string[]) => !!data && typeof data === "object" &&
  Object.keys(data).length === keys.length && keys.every(k => Object.hasOwn(data, k));
const identityKeys = ["spaceId", "agentId", "subject", "sessionKey", "provider"];

// Only the dedicated dashboard profile opts in. A stopped Worker must not
// take over maintenance for explicit notes.
export function employeeWorkerEnabled(workspace: string) {
  try {
    const profile = JSON.parse(readFileSync(join(workspace, "memory-state/memory-observation/projection.json"), "utf8"));
    return profile.enabled === true && typeof profile.employeeBindings === "string" && isAbsolute(profile.employeeBindings);
  } catch { return false; }
}

export class InvalidBinding extends Error {}

// Both Node plugins load on ordinary installations with SQLite disabled.
// Resolve the built-in only when a configured employee store is opened.
export function employeeDatabase(path: string, readOnly = false) {
  const sqlite = process.getBuiltinModule("node:sqlite");
  if (!sqlite) throw Error("Employee bindings require node:sqlite");
  return new sqlite.DatabaseSync(path, { readOnly });
}

// The store is private to the Gateway. The HTTP adapter never exposes a note,
// domain identifier, query operation or unverified caller-selected workspace.
export class EmployeeBindings {
  private db: DatabaseSync;
  constructor(directory: string, private readonly assignment: Assignment) {
    if (!isAbsolute(directory) || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(assignment.agentId)
      || assignment.agentId === "main" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(assignment.spaceId))
      throw new InvalidBinding();
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = employeeDatabase(join(directory, "bindings.sqlite"));
    try {
      this.db.exec(`
        PRAGMA busy_timeout=1000;
        PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS sessions (
          key TEXT PRIMARY KEY, runtime TEXT UNIQUE NOT NULL, domain TEXT NOT NULL
        ) STRICT;
      `);
    } catch (e) { this.db.close(); throw e; }
  }

  close() { this.db.close(); }

  private key(r: Runtime) {
    const prefix = `agent:${this.assignment.agentId}:dashboard:`;
    if (r.agentId !== this.assignment.agentId || typeof r.sessionKey !== "string"
      || !r.sessionKey.startsWith(prefix) || !uuid.test(r.sessionKey.slice(prefix.length))
      || typeof r.sessionId !== "string" || !uuid.test(r.sessionId)) throw new InvalidBinding();
    return r.sessionKey;
  }

  private domain(r: Status) {
    this.key(r);
    if (r.spaceId !== this.assignment.spaceId || r.provider !== "oidc" ||
        typeof r.subject !== "string" || !/^oidc:[a-f0-9]{64}$/.test(r.subject)) throw new InvalidBinding();
    return "employee-" + digest([r.spaceId, r.provider, r.subject]);
  }

  bound(r: Runtime) {
    const row = this.db.prepare("SELECT domain FROM sessions WHERE key=? AND runtime=?")
      .get(this.key(r), r.sessionId);
    if (typeof row?.domain !== "string") throw new InvalidBinding();
    return row.domain;
  }

  candidate(input: Registration) {
    const r = input?.request, v = input?.verifiedSession;
    if (!fields(input, ["request", "assignedDraftAgentId", "verifiedSession"]) ||
        !fields(r, identityKeys) || !fields(v, ["ownerVerified","runStarted","key","agentId","sessionId"]) ||
        input.assignedDraftAgentId !== this.assignment.agentId || v.ownerVerified !== true ||
        v.runStarted !== false || v.key !== r.sessionKey || v.agentId !== r.agentId) throw new InvalidBinding();
    return this.domain({ ...r, sessionId: v.sessionId });
  }

  register(input: Registration) {
    const domain = this.candidate(input);
    const { request: r, verifiedSession: v } = input;
    // Both unique constraints are immutable, including across simultaneous
    // registrations. A lost response can only confirm the same exact pair.
    this.db.prepare("INSERT INTO sessions(key,runtime,domain) VALUES (?,?,?) ON CONFLICT DO NOTHING")
      .run(r.sessionKey, v.sessionId, domain);
    return this.verify({ ...r, sessionId: v.sessionId });
  }

  verify(r: Status) {
    if (!fields(r, [...identityKeys, "sessionId"])) throw new InvalidBinding();
    const domain = this.domain(r);
    if (this.bound(r) !== domain) throw new InvalidBinding();
    return domain;
  }
}
