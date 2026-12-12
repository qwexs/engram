import { chmodSync, chownSync, lstatSync, unlinkSync } from "node:fs";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { dirname, isAbsolute, join } from "node:path";
import { InvalidBinding, type Assignment, type Status, type Registration } from "./bindings.ts";

export type WebConfig = Assignment & { directory: string; clientGid: number; bun: string; root: string };
export type Turn = { runId: string; text: string };
export type Admission = (request: Registration | Status, turn?: Turn) => Promise<void>;

async function clearStaleSocket(path: string) {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file) return;
  if (!file.isSocket()) throw Error("Unexpected personal memory socket path");
  await new Promise<void>((resolve, reject) => {
    const client = createConnection(path);
    client.once("connect", () => { client.destroy(); reject(Error("Already serving personal memory")); });
    client.once("error", (e: NodeJS.ErrnoException) => {
      try {
        if (e.code !== "ECONNREFUSED" || lstatSync(path).ino !== file.ino) return reject(e);
        unlinkSync(path);
        resolve();
      } catch (error) { reject(error); }
    });
  });
}

// The parent is provisioned by the operator, owner-only write and group
// traversal. Neither the browser nor the web service can replace the socket.
export async function serve(config: WebConfig, admit: Admission) {
  const path = join(config.directory, "memory.sock");
  const dir = lstatSync(dirname(path));
  if (!isAbsolute(config.directory) || !dir.isDirectory() || (dir.mode & 0o027) ||
      dir.uid !== process.getuid?.() || dir.gid !== config.clientGid || Buffer.byteLength(path) > 107)
    throw Error("Unsafe personal memory directory");
  await clearStaleSocket(path);
  const server = createServer({ requestTimeout: 5000 }, async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Connection", "close");
    const register = req.url === "/v1/register";
    if (req.method !== "POST" || (!register && req.url !== "/v1/status")
        || req.headers["content-type"] !== "application/json") {
      res.writeHead(400).end("{}");
      return;
    }
    let body;
    try {
      const parts: Buffer[] = [];
      let size = 0;
      for await (const part of req) {
        size += part.length;
        if (size > 409600) throw Error();
        parts.push(part);
      }
      body = JSON.parse(Buffer.concat(parts).toString("utf8"));
    } catch { res.writeHead(400).end("{}"); return; }
    try {
      const { turn, ...status } = body;
      if (register && Object.hasOwn(body, "turn")) throw new InvalidBinding();
      if (register !== Object.hasOwn(body, "request")) throw new InvalidBinding();
      await admit(status, turn);
      const sessionKey = register ? body.request.sessionKey : body.sessionKey;
      const sessionId = register ? body.verifiedSession.sessionId : body.sessionId;
      res.end(JSON.stringify({ sessionKey, sessionId, state: "ready", bootstrapAllowed: true, runId: turn?.runId }));
    } catch (e) {
      const sessionKey = register ? body?.request?.sessionKey : body?.sessionKey;
      const sessionId = register ? body?.verifiedSession?.sessionId : body?.sessionId;
      if (e instanceof InvalidBinding && typeof sessionKey === "string" && typeof sessionId === "string") {
        res.end(JSON.stringify({ sessionKey, sessionId, state: "conflict", bootstrapAllowed: false }));
      } else res.writeHead(503).end("{}");
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      try {
        chownSync(path, dir.uid, config.clientGid);
        chmodSync(path, 0o660);
        resolve();
      } catch (e) { server.close(); reject(e); }
    });
  });
  return () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
}
