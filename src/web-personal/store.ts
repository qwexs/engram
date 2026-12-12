import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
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

export class InvalidBinding extends Error {}

// The store is private to the Gateway. The HTTP adapter never exposes a note,
// domain identifier, query operation or unverified caller-selected workspace.
export class PersonalStore {
  private db: DatabaseSync;
  constructor(directory: string, private readonly assignment: Assignment) {
    if (!isAbsolute(directory) || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(assignment.agentId)
      || assignment.agentId === "main" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(assignment.spaceId))
      throw new InvalidBinding();
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(directory, "personal.sqlite"));
    try {
      this.db.exec(`
        PRAGMA busy_timeout=1000;
        PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS sessions (
          key TEXT PRIMARY KEY, runtime TEXT UNIQUE NOT NULL, domain TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS notes (
          id INTEGER PRIMARY KEY, origin TEXT NOT NULL REFERENCES sessions(key),
          message TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(origin, message)
        ) STRICT;
        CREATE VIRTUAL TABLE IF NOT EXISTS terms USING fts5(body, content='notes', content_rowid='id');
        CREATE TRIGGER IF NOT EXISTS index_note AFTER INSERT ON notes BEGIN
          INSERT INTO terms(rowid,body) VALUES(new.id,new.body);
        END;
      `);
      this.db.prepare("INSERT INTO terms(terms,rank) VALUES('integrity-check',1)").run();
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

  private bound(r: Runtime) {
    const row = this.db.prepare("SELECT domain FROM sessions WHERE key=? AND runtime=?")
      .get(this.key(r), r.sessionId);
    if (typeof row?.domain !== "string") throw new InvalidBinding();
    return row.domain;
  }

  register(input: Registration) {
    const r = input?.request, v = input?.verifiedSession;
    if (!fields(input, ["request", "assignedDraftAgentId", "verifiedSession"]) ||
        !fields(r, identityKeys) || !fields(v, ["ownerVerified","runStarted","key","agentId","sessionId"]) ||
        input.assignedDraftAgentId !== this.assignment.agentId || v.ownerVerified !== true ||
        v.runStarted !== false || v.key !== r.sessionKey || v.agentId !== r.agentId) throw new InvalidBinding();
    const status = { ...r, sessionId: v.sessionId };
    const domain = this.domain(status);
    // Both unique constraints are immutable, including across simultaneous
    // registrations. A lost response can only confirm the same exact pair.
    this.db.prepare("INSERT INTO sessions(key,runtime,domain) VALUES (?,?,?) ON CONFLICT DO NOTHING")
      .run(r.sessionKey, v.sessionId, domain);
    return this.status(status);
  }

  status(r: Status) {
    if (!fields(r, [...identityKeys, "sessionId"]) || this.bound(r) !== this.domain(r)) throw new InvalidBinding();
    this.search(r, "readiness");
    return { sessionKey: r.sessionKey, sessionId: r.sessionId, state: "ready", bootstrapAllowed: true };
  }

  remember(r: Runtime, messageId: string, body: string) {
    this.bound(r);
    if (!messageId || messageId.length > 512 || !body.trim() || body.length > 2048 || body.includes("\0"))
      throw new InvalidBinding();
    const saved = this.db.prepare(`INSERT INTO notes(origin,message,body) VALUES(?,?,?)
      ON CONFLICT(origin,message) DO NOTHING`).run(r.sessionKey, messageId, body);
    if (!saved.changes && this.db.prepare("SELECT body FROM notes WHERE origin=? AND message=?")
      .get(r.sessionKey, messageId)?.body !== body) throw new InvalidBinding();
  }

  search(r: Runtime, question: string, includeRecent = true) {
    const domain = this.bound(r);
    const words = question.slice(0, 2048).match(/[\p{L}\p{N}]{3,48}/gu)?.slice(0, 16);
    const select = "SELECT n.id,n.body FROM notes n JOIN sessions s ON n.origin=s.key ";
    const matches = words ? this.db.prepare(select + `JOIN terms t ON t.rowid=n.id
      WHERE s.domain=? AND terms MATCH ? ORDER BY n.id DESC LIMIT 4`)
      .all(domain, words.map(w => '"' + w + '"').join(" OR ")) : [];
    if (!includeRecent) return matches.map(row => String(row.body));
    const recent = this.db.prepare(select + "WHERE s.domain=? ORDER BY n.id DESC LIMIT 3").all(domain);
    // Keep lexical hits even when older than the recent window, but never
    // imply that a match is newer than a more recently committed note.
    const selected = [...new Set([...matches, ...recent].map(row => String(row.body)))].slice(0, 5);
    const ordered = [...matches, ...recent].sort((a, b) => Number(b.id) - Number(a.id));
    return [...new Set(ordered.map(row => String(row.body)))].filter(body => selected.includes(body));
  }
}
