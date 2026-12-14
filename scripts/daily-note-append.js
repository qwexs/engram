#!/usr/bin/env bun
// Запись записей в секции daily note во время сессии
// Использование: bun skills/engram/scripts/daily-note-append.js
//   --session main --agent-id main --section events --text "текст записи"
//   --retrieval-id heartbeat-lock --retrieval-title "Heartbeat stale-lock repair"

import { resolveSessionDomain } from "../src/domain-sessions.ts";
import { randomUUID } from "node:crypto";
import { beginAnonymousWrite, prepareDaily, publishDailyFile, marker, hasDailyEntry, handoffDaily } from "../src/qmd/daily-handoff.ts";
import { join, dirname, isAbsolute, resolve, relative } from "path";
import { realpathSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { loadEngramConfig } from "./config.js";
import { withDailyNoteLock } from "../src/daily-note-lock.ts";
import { resolveWorkspaceQmdMaintenanceMode } from "../src/qmd/maintenance-adapter.ts";
import { markWorkspaceQmdDirty } from "../src/qmd/maintenance-integration.ts";
import { normalizeSessionSegment, splitCanonicalSessionKey } from "../src/session-key.ts";
import { observerOwnsDailyCapture } from "./_lib/observer-daily-ownership.ts";

// Т.к. скрипт в skills/engram/scripts/, workspace на 3 уровня выше
const WORKSPACE = process.env.ENGRAM_WORKSPACE || process.cwd() || join(import.meta.dir, "..", "..", "..");

const SECTION_MAP = {
  events: "Events",
  decisions: "Decisions",
  learnings: "Learnings",
  threads: "Active Threads",
  next: "Next",
};

// --- Парсинг аргументов ---
function parseArgs(argv) {
  const args = argv.slice(2);
  const opts = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith("--") && i + 1 < args.length && !args[i + 1].startsWith("--")) {
      opts[args[i].slice(2)] = args[i + 1];
      i++;
    } else if (args[i].startsWith("--")) {
      opts[args[i].slice(2)] = true;
    }
  }
  return opts;
}

const opts = parseArgs(process.argv);

// --- Workspace override ---
if (opts.workspace && !isAbsolute(opts.workspace)) {
  console.error(`❌ --workspace должен быть абсолютным путём: "${opts.workspace}"`);
  process.exit(1);
}
const workspace = resolve(opts.workspace || WORKSPACE);

// Explicit historical source repair, not foreground Events/Decisions capture.
// No --text replacement is accepted: the quotation is copied from verified evidence.
if (opts["restore-source-of"]) {
  const allowed = new Set(["workspace", "session", "restore-source-of", "bundle-file", "authorized-by", "authorized-at", "apply"]);
  if (Object.keys(opts).some(key => !allowed.has(key)) || !opts.workspace || !opts.session) {
    throw new Error("source repair requires explicit --workspace and --session; arbitrary text/section options are forbidden");
  }
  const { restoreAppliedSourceQuote } = await import("../src/memory-observation/source-quote-correction.ts");
  const result = await restoreAppliedSourceQuote({ workspace, session: opts.session, observationId: opts["restore-source-of"],
    bundleFile: opts["bundle-file"], authorizedBy: opts["authorized-by"], authorizedAt: opts["authorized-at"], apply: opts.apply === true });
  console.log(JSON.stringify(result, null, 2));
  process.exit(0);
}

// --- Валидация ---
if (!opts.session) {
  console.error("❌ Требуется --session (например: main, telegram-12345)");
  process.exit(1);
}

if (!opts.section) {
  console.error("❌ Требуется --section: events | decisions | learnings | threads | next");
  process.exit(1);
}

if (!opts.text) {
  console.error("❌ Требуется --text — текст для добавления");
  process.exit(1);
}

const sectionKey = opts.section.toLowerCase();
if (!SECTION_MAP[sectionKey]) {
  console.error(`❌ Неверная секция "${opts.section}". Допустимые: ${Object.keys(SECTION_MAP).join(", ")}`);
  process.exit(1);
}

const config = loadEngramConfig(workspace);
const splitSession = splitCanonicalSessionKey(opts.session);
const agentId = opts["agent-id"] || splitSession?.agentId || config.agent.replace(/^agent-/, "") || "main";
const session = splitSession?.sessionKey || normalizeSessionSegment(opts.session);
if (splitSession && splitSession.agentId !== agentId) throw Error("Invalid daily owner for session key");
const domain = splitSession && resolveSessionDomain(workspace, agentId, opts.session);
if (domain && config.workspace?.id !== agentId) throw Error("daily domain workspace mismatch");
const RUNTIME_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
if (!domain && session && RUNTIME_UUID_RE.test(session)) {
  console.error(`❌ --session не может быть runtime/turn UUID: "${opts.session}". Передайте стабильный canonical session key.`);
  process.exit(1);
}
if (!session) {
  console.error(`❌ Небезопасный или пустой --session: "${opts.session}"`);
  process.exit(1);
}
if ((sectionKey === "events" || sectionKey === "decisions") && observerOwnsDailyCapture(workspace, agentId, opts.session)) {
  console.error("Observer owns Events/Decisions in this partition; foreground capture is disabled.");
  process.exit(1);
}
const sectionTitle = SECTION_MAP[sectionKey];
const text = opts.text.trim();
const recordKind = sectionKey === "decisions" ? "decision" : sectionKey === "learnings" ? "learning" : null;

const retrievalId = typeof opts["retrieval-id"] === "string" ? opts["retrieval-id"].trim() : "";
const retrievalTitle = typeof opts["retrieval-title"] === "string" ? opts["retrieval-title"].trim() : "";

if (Boolean(retrievalId) !== Boolean(retrievalTitle)) {
  console.error("❌ Для retrieval-card нужны оба параметра: --retrieval-id и --retrieval-title");
  process.exit(1);
}

if (retrievalId && !/^[a-z0-9][a-z0-9-]{0,79}$/.test(retrievalId)) {
  console.error("❌ --retrieval-id: строчные латинские буквы, цифры и дефисы; максимум 80 символов");
  process.exit(1);
}

// --- Определение пути к daily note ---
const TZ = process.env.ENGRAM_TZ || process.env.TZ || "Europe/Moscow";
const coordinated = existsSync(join(workspace, "engram.json"))
  && resolveWorkspaceQmdMaintenanceMode(workspace) === "coordinated";
if (!coordinated && opts["operation-id"] !== undefined) throw Error("--operation-id requires coordinated maintenance");
const operationId = opts["operation-id"] ?? randomUUID();
const entry = `- ${text}`;
const render = stamp => recordKind ? ["", `### ${stamp} — ${recordKind}`, "", entry].join("\n") : entry;
if (coordinated && (agentId !== (config.workspace?.id ?? config.agent.replace(/^agent-/, ""))
  || text.includes("<!-- engram-daily:"))) {
  throw Error("Invalid daily owner or reserved marker");
}
const day = new Date().toLocaleDateString("sv-SE", { timeZone: TZ });
const op = coordinated ? prepareDaily({
  ...(domain ? { project: { key: opts.session, domain: domain.domainName } } : {}),
  workspace, owner: agentId, session, operationId, day, anonymous: opts["operation-id"] === undefined,
  payload: JSON.stringify([sectionKey, text, retrievalId, retrievalTitle]), render,
}) : null;
const today = op?.day ?? day;
const recordTimestamp = recordKind ? op?.timestamp ?? new Date().toISOString() : null;

const noteDir = domain?.domainDir ?? join(workspace, "memory", `agent-${agentId}`, session);
const notePath = join(noteDir, `${today}.md`);
const retrievalDir = join(noteDir, "retrieval");
const retrievalPath = retrievalId ? join(retrievalDir, `${today}-${retrievalId}.md`) : null;

if (!op && retrievalPath && existsSync(retrievalPath)) {
  console.error(`❌ Retrieval-card уже существует: ${retrievalPath}`);
  process.exit(1);
}

// --- Шаблон для нового файла ---
function buildTemplate(date) {
  return `# ${date}

## Events

## Decisions

## Learnings

## Active Threads

## Next
`;
}

const entryLines = [...(op ? [marker(op)] : []), render(recordTimestamp)];
let replay = false;
withDailyNoteLock(notePath, () => {
  if (!existsSync(noteDir)) mkdirSync(noteDir, { recursive: true });
  if (domain && resolveSessionDomain(workspace, agentId, opts.session)?.domainDir !== noteDir) {
    throw Error("daily domain assignment changed");
  }
  if ((op || domain) && (realpathSync(noteDir) !== noteDir || (existsSync(notePath) && realpathSync(notePath) !== notePath))) {
    throw Error("Unsafe daily path");
  }
  const content = existsSync(notePath) ? readFileSync(notePath, "utf8") : buildTemplate(today);
  replay = op && hasDailyEntry(workspace, op, content);
  if (!replay) {
    if (retrievalPath && existsSync(retrievalPath)) throw Error("Retrieval-card conflict");
    const lines = content.split("\n");
    const sectionHeader = `## ${sectionTitle}`;
    let sectionIdx = -1;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].trim() === sectionHeader) {
        sectionIdx = i;
        break;
      }
    }
    if (sectionIdx === -1) throw new Error(`Секция "${sectionHeader}" не найдена в ${notePath}`);

    let insertIdx = sectionIdx + 1;
    while (insertIdx < lines.length) {
      const line = lines[insertIdx];
      if (/^## /.test(line) && line.trim() !== sectionHeader) break;
      if (/^<!-- extracted:/.test(line)) break;
      insertIdx++;
    }
    let lastContentLine = sectionIdx;
    for (let i = sectionIdx + 1; i < insertIdx; i++) {
      if (lines[i].trim() !== "") lastContentLine = i;
    }
    lines.splice(lastContentLine + 1, 0, ...entryLines);
    if (op) {
      beginAnonymousWrite(workspace, op);
      publishDailyFile(notePath, lines.join("\n"));
    }
    else writeFileSync(notePath, lines.join("\n"), "utf8");
  }

  if (retrievalPath) {
    const sourcePath = relative(workspace, notePath);
    const retrievalCard = `# ${retrievalTitle}

- **Type:** retrieval event card
- **Date:** ${today}
- **Source:** \`${sourcePath}\` — ${sectionTitle}

## Summary

${text}
`;
    if (existsSync(retrievalPath)) {
      if (!replay || realpathSync(retrievalPath) !== retrievalPath || readFileSync(retrievalPath, "utf8") !== retrievalCard) {
        throw Error("Retrieval-card conflict");
      }
    } else publishDailyFile(retrievalPath, retrievalCard);
  }
});
let pending = false;
if (op) {
  try { await handoffDaily(workspace, op); }
  catch (error) {
    pending = true;
    console.error("[daily-note] pending:", error.message);
    process.exitCode = 2;
  }
} else await markWorkspaceQmdDirty({
  workspace,
  ...(domain ? { collections: [`domain-${domain.domainName}`] } : {}),
  reason: `daily-note-append:${sectionKey}`,
});

console.log(JSON.stringify({
  status: pending ? "pending" : "appended",
  ...(op ? { operationId, replay, handoff: pending ? "pending" : "marked" } : {}),
  section: sectionKey,
  sectionTitle,
  file: notePath,
  entry,
  recordTimestamp,
  retrievalCard: retrievalPath,
}));
