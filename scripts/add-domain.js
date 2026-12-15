#!/usr/bin/env bun
// engram/scripts/add-domain.js
// Создать новый домен (субагент, cron-задача или Telegram-топик) с persistent memory
// Usage: bun skills/engram/scripts/add-domain.js --domain <name> [options]

import { withDailyNoteLock } from "../src/daily-note-lock.ts";
import { projectSessionKeys, validGatewayProfile, writableRegistryPath, writeDomainRegistry } from "../src/domain-sessions.ts";
import { parseArgs } from 'node:util';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  realpathSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { findLatestDailyNoteWithContent, parseMarkdownSections, buildAutoDerivedStatus } from './_lib/auto-derive-status.js';
import { join, resolve, dirname, basename, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { addQmdCollection } from './_lib/qmd-provision.js';
import { ensureTopicDomainRuntime, hasActiveTopicMemoryWorker } from '../src/topic-domain-runtime.ts';
import { buildDomainPayload } from '../hooks/_lib/domain-inject.ts';

const { values: args } = parseArgs({
  options: {
    'domain': { type: 'string' },
    'gateway-profile': { type: 'string' },
    'session-domain': { type: 'boolean', default: false },
    'session-sender': { type: 'string', multiple: true },
    'session-ref': { type: 'string', multiple: true },
    'session-key': { type: 'string', multiple: true },
    'workspace': { type: 'string' },
    'description': { type: 'string', default: '' },
    'type': { type: 'string', default: 'dev-project' },
    'kg-entity': { type: 'string', default: '' },
    'topic': { type: 'string', default: '' },
    'peer': { type: 'string', default: '' },
    'group': { type: 'string', default: '' },
    'qmd-collections': { type: 'string', default: '' },
    'create-telegram-topic': { type: 'boolean', default: false },
    'telegram-chat-id': { type: 'string', default: '' },
    'telegram-icon-color': { type: 'string', default: '0x6FB9F0' },
    'pending': { type: 'boolean', default: false },
    'approved-by': { type: 'string', default: '' },
    'help': { type: 'boolean', short: 'h', default: false },
  },
  strict: false,
});

// Helpers findLatestDailyNoteWithContent / parseMarkdownSections /
// buildAutoDerivedStatus / hasAutoDerivedMarker импортируются из
// _lib/auto-derive-status.js — shared между add-domain.js (Layer 1,
// cold-start) и heartbeat-runner.js (Layer 2, maintenance).

if (args.help || !args.domain) {
  console.log(`
add-domain — Создать домен для субагента, cron-задачи или Telegram-топика

Usage:
  bun skills/engram/scripts/add-domain.js --domain <name> [options]

Options:
  --domain <name>            Имя домена (латиница, дефисы)
  --workspace <absolute>     Целевой workspace; по умолчанию текущий каталог.
  --session-domain           Подготовить dev-project с одной коллекцией до первой сессии.
  --gateway-profile <id>     Для --session-domain принимать новые сессии личного профиля OpenClaw.
  --session-sender <id>      Для --session-domain с общим профилем OpenClaw. Требует --session-ref.
  --session-ref <hex>        Уникальная метка домена, 16 случайных байтов в нижнем hex.
  --session-key <key>        Полный ключ сессии dev-project. Можно повторять.
  --description <text>       Описание домена
  --type <type>              Тип домена:
                               dev-project    — development project (default)
                               cron-task      — periodic task
                               topic-thread   — Telegram topic as memory contour
                               peer-direct    — Telegram DM chat as memory contour
                               group-direct   — Telegram group (no topics) as memory contour
  --kg-entity <path>         Путь к KG entity (например "projects/engram")
  --topic <chatId:topicId>   Привязка к существующему Telegram-топику (только для type=topic-thread).
                             Формат: "-100XXXXXXXXXX:NN"
  --peer <chatId>            Привязка к DM-чату (для type=peer-direct и meta-domain).
                             Формат: userId (например "100000001")
  --group <chatId>           Привязка к группе без топиков (только для type=group-direct).
                             Формат: "-100XXXXXXXXXX"
  --qmd-collections <list>   Список QMD-коллекций через запятую (только для type=meta-domain).
                             Например: "managers-memory,managers-domains,projectA-memory"
  --create-telegram-topic   Создать новый Telegram-топик через Bot API и привязать к домену
                             (только для type=topic-thread, требует --telegram-chat-id).
                             Токен бота: ~/.openclaw/openclaw.json -> channels.telegram.accounts.default.botToken
                             (или env TELEGRAM_BOT_TOKEN).
  --telegram-chat-id <id>   Chat ID форум-группы для --create-telegram-topic
                             (например "-100XXXXXXXXXX").
  --telegram-icon-color <h> Цвет иконки топика в hex (по умолчанию 0x6FB9F0 - синий).
                             Telegram: 0x6FB9F0 blue, 0xFFD67E yellow, 0xCB86DB purple,
                             0x8EEE98 green, 0xFF93B2 pink, 0xFB6F5F red.
  --pending                  Создать домен в статусе pending (только для type=topic-thread).
                             pending: true в registry.json. Используется
                             bootstrap-from-forum (init.js --bootstrap-from-forum)
                             для one-shot operator-bind темпов, созданных ДО
                             установки engram-session-start. Идемпотентно: если
                             для этого (chatId, topicId) уже есть домен — exit 0
                             no-op. Новые рабочие топики создаются явным вызовом
                             add-domain; hook не расширяет Worker bindings.
  --approved-by <source>     Оператор и ссылка на поручение для additive authority
                             rollout при подключённых execution profiles.
  -h, --help                 Показать справку

Examples:
  # Субагент-домен (как раньше)
  bun skills/engram/scripts/add-domain.js --domain monitoring
  bun skills/engram/scripts/add-domain.js --domain engram --type dev-project --kg-entity projects/engram

  # Telegram-топик как домен (создать новый)
  bun skills/engram/scripts/add-domain.js --domain about \\
    --type topic-thread \\
    --create-telegram-topic \\
    --telegram-chat-id -100XXXXXXXXXX \\
    --kg-entity projects/professional-profile \\
    --description "Professional profile: CV, bio, личный бренд"

  # Telegram-топик как домен (привязать к существующему)
  bun skills/engram/scripts/add-domain.js --domain engram \\
    --type topic-thread \\
    --topic -100XXXXXXXXXX:NN \\
    --kg-entity projects/engram \\
    --description "Engram memory architecture — дизайн, RFC, решения"

  # Pending-режим (после подтверждения пользователя в чате, через хук)
  bun skills/engram/scripts/add-domain.js --domain foo \\
    --type topic-thread \\
    --topic -100XXXXXXXXXX:NN \\
    --pending \\
    --description "Топик создан пользователем, ожидает промоушна"

  # Meta-domain (топик General группы managers)
  bun skills/engram/scripts/add-domain.js --domain managers-general \\
    --type meta-domain \\
    --topic -1009999999:1 \
    --qmd-collections "managers-memory,managers-domains,projectA-memory,projectA-domains" \\
    --description "General: мета-домен руководителей"

  # Meta-domain (DM руководителя)
  bun skills/engram/scripts/add-domain.js --domain alice-general \\
    --type meta-domain \\
    --peer 100000001 \\
    --qmd-collections "alice-memory,managers-memory,managers-domains,projectA-memory,projectA-domains" \\
    --description "General: мета-домен Alice (CEO)"
`);
  process.exit(args.help ? 0 : 1);
}

const domain = args.domain;
const description = args.description || domain;
const domainType = args.type;
const kgEntity = args['kg-entity'];
const topicArg = args.topic;
const createTelegramTopic = args['create-telegram-topic'];
const telegramChatIdArg = args['telegram-chat-id'];
const telegramIconColor = args['telegram-icon-color'];
const pending = args.pending;
const sessionKeys = args['session-key'];
const gatewayProfileId = args['gateway-profile'];
const prepareSessionDomain = args['session-domain'];
const sessionDomain = prepareSessionDomain || Boolean(sessionKeys);
const senders = args['session-sender'];
const refs = args['session-ref'];
let sessionRoute;
if (senders || refs) {
  if (!prepareSessionDomain || gatewayProfileId !== undefined || senders?.length !== 1 || refs?.length !== 1
    || !validGatewayProfile(senders[0]) || typeof refs[0] !== 'string' || !/^[a-f0-9]{32}$/.test(refs[0])) {
    throw new Error("--session-domain requires one --session-sender and --session-ref pair without --gateway-profile for shared routing");
  }
  sessionRoute = { sender: senders[0], ref: refs[0] };
}
if (gatewayProfileId !== undefined && (!prepareSessionDomain || !validGatewayProfile(gatewayProfileId))) {
  throw new Error("--gateway-profile requires a valid personal profile and --session-domain");
}
if (prepareSessionDomain && (domainType !== 'dev-project' || pending || topicArg || args.peer || args.group || sessionKeys)) {
  console.error('❌ --session-domain требует dev-project без привязок и без --pending.');
  process.exit(1);
}
if (args.workspace && !isAbsolute(args.workspace)) {
  console.error('❌ --workspace должен быть абсолютным путём.');
  process.exit(1);
}
const WORKSPACE = args.workspace ? resolve(args.workspace) : process.cwd();
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = process.env.ENGRAM_SKILL_DIR || resolve(SCRIPT_DIR, '..');
const TEMPLATES = join(SKILL_DIR, 'templates', 'domain');

// Конфликт: --topic и --create-telegram-topic взаимоисключающие
if (topicArg && createTelegramTopic) {
  console.error('❌ --topic и --create-telegram-topic взаимоисключающие.');
  console.error('   --topic — привязать к существующему топику.');
  console.error('   --create-telegram-topic — создать новый топик через Bot API.');
  process.exit(1);
}

// --create-telegram-topic требует type=topic-thread
if (createTelegramTopic && domainType !== 'topic-thread') {
  console.error('❌ --create-telegram-topic работает только с --type topic-thread');
  process.exit(1);
}

// Валидация имени домена
if (!/^[a-z][a-z0-9-]*$/.test(domain)) {
  console.error('❌ Имя домена должно начинаться с буквы и содержать только a-z, 0-9, дефис');
  process.exit(1);
}

// Валидация типа домена
if (!['dev-project', 'cron-task', 'topic-thread', 'peer-direct', 'group-direct', 'meta-domain'].includes(domainType)) {
  console.error('❌ Тип домена должен быть dev-project, cron-task, topic-thread, peer-direct, group-direct или meta-domain');
  process.exit(1);
}

// Обычное создание рабочего topic-domain не может завершиться только scaffold'ом:
// в уже подключённом проекте Memory Worker и QMD являются частью одной операции.
// --pending остаётся явным режимом подготовки до первоначального fleet rollout.
if (domainType === 'topic-thread' && !pending && !hasActiveTopicMemoryWorker(WORKSPACE)) {
  console.error('❌ Рабочий topic-domain требует активную topic-проекцию Memory Worker.');
  console.error('   Для первоначального scaffold до fleet rollout используйте --pending.');
  process.exit(1);
}

// Парсинг и валидация --topic для topic-thread и meta-domain
let topicBinding = null;
if (domainType === 'topic-thread' || domainType === 'meta-domain') {
  if (createTelegramTopic) {
    if (!telegramChatIdArg) {
      console.error('❌ Для --create-telegram-topic обязателен --telegram-chat-id <id>');
      console.error('   Пример: --telegram-chat-id -100XXXXXXXXXX');
      process.exit(1);
    }
    if (!/^-?\d+$/.test(telegramChatIdArg)) {
      console.error(`❌ --telegram-chat-id должен быть числовым ID (например -100XXXXXXXXXX)`);
      console.error(`   Получено: "${telegramChatIdArg}"`);
      process.exit(1);
    }

    let botToken = process.env.TELEGRAM_BOT_TOKEN || '';
    if (!botToken) {
      try {
        const oc = JSON.parse(await Bun.file(join(process.env.USERPROFILE || process.env.HOME, '.openclaw', 'openclaw.json')).text());
        botToken = oc?.channels?.telegram?.accounts?.default?.botToken || '';
      } catch (e) {
        console.error('❌ Не удалось прочитать ~/.openclaw/openclaw.json. Установите TELEGRAM_BOT_TOKEN или проверьте config.');
        process.exit(1);
      }
    }
    if (!botToken) {
      console.error('❌ Токен бота не найден ни в TELEGRAM_BOT_TOKEN, ни в openclaw.json:channels.telegram.accounts.default.botToken');
      process.exit(1);
    }

    if (!/^0x[0-9A-Fa-f]{6}$/.test(telegramIconColor)) {
      console.error(`❌ --telegram-icon-color должен быть в формате 0xRRGGBB, например 0x6FB9F0`);
      console.error(`   Получено: "${telegramIconColor}"`);
      process.exit(1);
    }

    console.log(`🤖 Создаю Telegram-топик "${domain}" в chat_id=${telegramChatIdArg} (icon ${telegramIconColor})...`);
    const url = `https://api.telegram.org/bot${botToken}/createForumTopic`;
    // Telegram Bot API ожидает icon_color как Integer (RGB24), не hex-строку.
    // Парсим "0xRRGGBB" (после валидации) в integer.
    const iconColorInt = parseInt(telegramIconColor, 16);
    const formData = new URLSearchParams({
      chat_id: telegramChatIdArg,
      name: domain,
      icon_color: String(iconColorInt),
    });
    let response;
    try {
      response = await fetch(url, { method: 'POST', body: formData });
    } catch (e) {
      console.error(`❌ Не удалось вызвать Telegram Bot API: ${e.message}`);
      console.error('   Проверьте сетевое соединение и токен бота.');
      process.exit(1);
    }
    const result = await response.json();
    if (!result.ok) {
      console.error(`❌ Telegram Bot API вернул ошибку: ${result.error_code} — ${result.description}`);
      console.error('   Частые причины: бот не админ форума (can_manage_topics=false), чат не форум, неверный chat_id.');
      process.exit(1);
    }
    const newTopicId = String(result.result.message_thread_id);
    console.log(`✅ Топик создан: ${telegramChatIdArg}:${newTopicId} (icon_color=0x${result.result.icon_color.toString(16).toUpperCase()})`);
    topicBinding = { chatId: telegramChatIdArg, topicId: newTopicId };
  } else {
    // --topic required for topic-thread; optional for meta-domain (can also use --peer or --group)
    if (domainType === 'topic-thread' && !topicArg) {
      console.error('❌ Для type=topic-thread обязателен --topic <chatId:topicId> или --create-telegram-topic');
      console.error('   Пример: --topic -100XXXXXXXXXX:NN');
      process.exit(1);
    }
    if (topicArg) {
      const m = topicArg.match(/^(-?\d+):(\d+)$/);
      if (!m) {
        console.error(`❌ --topic должен быть в формате <chatId:topicId>, например "-100XXXXXXXXXX:NN"`);
        console.error(`   Получено: "${topicArg}"`);
        process.exit(1);
      }
      topicBinding = { chatId: m[1], topicId: m[2] };
    }
  }
} else if (topicArg) {
  console.warn(`⚠️  --topic указан, но тип домена ${domainType} (не topic-thread). Игнорирую.`);
}

const peerArg = args.peer;
const groupArg = args.group;
const qmdCollectionsArg = args['qmd-collections']; // meta-domain: comma-separated list of QMD collection names

// --- peer-direct / meta-domain binding ---
let peerBinding = null;
if (domainType === 'peer-direct' || domainType === 'meta-domain') {
  if (peerArg) {
    if (!/^\d+$/.test(peerArg)) {
      console.error(`❌ --peer должен быть числовым userId (например 100000001)`);
      console.error(`   Получено: "${peerArg}"`);
      process.exit(1);
    }
    peerBinding = { chatId: peerArg };
  }
} else if (peerArg) {
  console.warn(`⚠️  --peer указан, но тип домена ${domainType} (не peer-direct/meta-domain). Игнорирую.`);
}

// --- group-direct binding ---
let groupBinding = null;
if (domainType === 'group-direct') {
  if (!groupArg) {
    console.error('❌ Для type=group-direct обязателен --group <chatId>');
    console.error('   Пример: --group -100XXXXXXXXXX');
    process.exit(1);
  }
  if (!/^-?\d+$/.test(groupArg)) {
    console.error(`❌ --group должен быть числовым chat ID (например -100XXXXXXXXXX)`);
    console.error(`   Получено: "${groupArg}"`);
    process.exit(1);
  }
  groupBinding = { chatId: groupArg };
} else if (groupArg) {
  console.warn(`⚠️  --group указан, но тип домена ${domainType} (не group-direct). Игнорирую.`);
}

const domainsDir = join(sessionDomain ? realpathSync(WORKSPACE) : WORKSPACE, 'memory', 'domains');
const domainDir = join(domainsDir, domain);

async function ensureTopicRuntimeIfAvailable() {
  if (!topicBinding || pending || !['topic-thread', 'meta-domain'].includes(domainType)) return null;
  if (!hasActiveTopicMemoryWorker(WORKSPACE)) {
    console.warn('⚠️  Активная topic-проекция Memory Worker не найдена; создан только домен.');
    return null;
  }
  return ensureTopicDomainRuntime({
    workspace: WORKSPACE,
    domain,
    chatId: topicBinding.chatId,
    topicId: topicBinding.topicId,
    approvedBy: args['approved-by'] || process.env.ENGRAM_OPERATOR,
    registerCollection: addQmdCollection,
  });
}

// --pending идемпотентность: если для этого (chatId, topicId) уже есть домен —
// no-op. Это сохраняет повторяемость bootstrap/recovery-вызовов. Проверяем
// ДО README.md check, чтобы повторный вызов с тем же именем и тем же
// (chatId, topicId) не падал на name conflict.
if (pending && topicBinding) {
  // registryPath declared further down; reconstruct locally to keep this
  // idempotency check self-contained at the top of the validation pipeline.
  const earlyRegistryPath = join(domainsDir, 'registry.json');
  try {
    const earlyRegistryFile = Bun.file(earlyRegistryPath);
    if (await earlyRegistryFile.exists()) {
      const earlyRegistry = JSON.parse(await earlyRegistryFile.text());
      const existingDomains = earlyRegistry?.domains && typeof earlyRegistry.domains === 'object' && !Array.isArray(earlyRegistry.domains)
        ? earlyRegistry.domains
        : {};
      for (const [name, entry] of Object.entries(existingDomains)) {
        if (entry?.topic &&
            String(entry.topic.chatId).replace(/^-/, '') === String(topicBinding.chatId).replace(/^-/, '') &&
            String(entry.topic.topicId) === String(topicBinding.topicId)) {
          const isPending = entry.pending === true ? ' (pending)' : '';
          console.log(`✅ Домен "${name}" уже привязан к ${topicBinding.chatId}:${topicBinding.topicId}${isPending} — no-op.`);
          process.exit(0);
        }
      }
    }
  } catch { /* best-effort, fall through to normal create */ }
}

// Проверка: домен уже существует
if (await Bun.file(join(domainDir, 'README.md')).exists()) {
  if (topicBinding) {
    try {
      const existingRegistry = JSON.parse(await Bun.file(join(domainsDir, 'registry.json')).text());
      const existing = existingRegistry?.domains?.[domain];
      if (existing?.topic
        && String(existing.topic.chatId) === String(topicBinding.chatId)
        && String(existing.topic.topicId) === String(topicBinding.topicId)) {
        const runtime = await ensureTopicRuntimeIfAvailable();
        console.log(runtime
          ? `✅ Домен "${domain}" и его Memory Worker/QMD уже настроены — ${runtime.status}.`
          : `✅ Домен "${domain}" уже привязан к ${topicBinding.chatId}:${topicBinding.topicId} — no-op.`);
        process.exit(0);
      }
    } catch (error) {
      console.error(`❌ Не удалось завершить настройку существующего домена: ${error.message}`);
      process.exit(1);
    }
  }
  console.error(`❌ Домен уже существует: memory/domains/${domain}/`);
  process.exit(1);
}

// Preflight registry and uniqueness before scaffold writes
const registryPath = writableRegistryPath(domainsDir, sessionDomain);
function readRegistryText() {
  return existsSync(registryPath) ? readFileSync(registryPath, 'utf8') : null;
}
let registryText;
let registry = { domains: {} };
try {
  registryText = readRegistryText();
  if (registryText !== null) registry = JSON.parse(registryText);
} catch (error) {
  console.error(`❌ Invalid domain registry: ${error.message}`);
  process.exit(1);
}

// Only an empty legacy placeholder can be normalized without losing entries.
if (!registry || typeof registry !== 'object' || Array.isArray(registry)
  || (registry.domains !== undefined &&
    (!registry.domains || typeof registry.domains !== 'object'
      || (Array.isArray(registry.domains) && registry.domains.length !== 0)))) {
  console.error('❌ Invalid domain registry shape; existing data preserved.');
  process.exit(1);
}
if (registry.domains === undefined || Array.isArray(registry.domains)) {
  registry.domains = {};
}
if (prepareSessionDomain && Object.hasOwn(registry.domains, domain)) {
  console.error(`❌ Домен "${domain}" уже есть в реестре.`);
  process.exit(1);
}

// Проверка дублей topic-привязки: один топик = один домен
if (topicBinding) {
  for (const [name, entry] of Object.entries(registry.domains || {})) {
    if (entry?.topic
      && String(entry.topic.chatId).replace(/^-/, '') === String(topicBinding.chatId).replace(/^-/, '')
      && String(entry.topic.topicId) === String(topicBinding.topicId)) {
      console.error(`❌ Топик ${topicBinding.chatId}:${topicBinding.topicId} уже привязан к домену "${name}"`);
      process.exit(1);
    }
  }
}
// Проверка дублей peer-привязки: один DM = один домен
if (peerBinding) {
  for (const [name, entry] of Object.entries(registry.domains || {})) {
    if (entry?.peer && String(entry.peer.chatId).replace(/^-/, '') === String(peerBinding.chatId).replace(/^-/, '')) {
      console.error(`❌ DM ${peerBinding.chatId} уже привязан к домену "${name}"`);
      process.exit(1);
    }
  }
}
// Проверка дублей group-привязки: одна группа = один домен
if (groupBinding) {
  for (const [name, entry] of Object.entries(registry.domains || {})) {
    if (entry?.group && String(entry.group.chatId).replace(/^-/, '') === String(groupBinding.chatId).replace(/^-/, '')) {
      console.error(`❌ Группа ${groupBinding.chatId} уже привязан к домену "${name}"`);
      process.exit(1);
    }
  }
}


// Предупреждение при >20 доменах
try {
  const existing = readdirSync(domainsDir, { withFileTypes: true })
    .filter(e => e.isDirectory()).length;
  if (existing >= 20) {
    console.warn(`⚠️  Уже ${existing} доменов. Рекомендуется не более 20.`);
  }
} catch { /* директории ещё нет */ }

// Копирование шаблонов с подстановками
const today = new Date().toISOString().split('T')[0];
// Session key для topic-thread/peer-direct/group-direct/meta-domain:
// topic-thread:  telegram-group--{absChatId}-topic-{topicId}
// peer-direct:   telegram-direct-{chatId}
// group-direct:  telegram-group--{absChatId}
// meta-domain:   inherits from binding (topic/peer/group), or '' if no binding
const sessionKey = topicBinding
  ? `telegram-group--${topicBinding.chatId.replace(/^-/, '')}-topic-${topicBinding.topicId}`
  : peerBinding
    ? `telegram-direct-${peerBinding.chatId}`
    : groupBinding
      ? `telegram-group--${groupBinding.chatId.replace(/^-/, '')}`
      : '';
// Workspace context: read from engram.json if available, else use placeholders.
// Эти substitutions делают agents.md template generic в public repo, а deployed
// копии получают workspace-specific values при backfill/add-domain.
function readEngramConfig() {
  const p = join(WORKSPACE, 'engram.json');
  if (!existsSync(p)) return {};
  try { return JSON.parse(readFileSync(p, 'utf-8')); } catch { return {}; }
}
const engramConfig = readEngramConfig();
// AGENT_ID — суффикс без "agent-" префикса (например "<agent-id>" в нашем workspace).
// engram.json хранит полный "agent-<agent-id>"; template использует литерал
// "agent-" перед {{AGENT_ID}} только для собственного daily-note пути.
const agentIdRaw = engramConfig.agent || engramConfig.agentId || process.env.ENGRAM_AGENT_ID || 'agent-main';
const agentId = agentIdRaw.replace(/^agent-/, '');
if (sessionRoute) {
  const id = engramConfig.workspace?.id;
  if (!id || id === 'main' || id !== agentId
    || Object.values(registry.domains).some(entry =>
      entry?.gatewayProfileId === sessionRoute.sender || entry?.sessionRoute?.ref === sessionRoute.ref)) {
    throw new Error("expected a dedicated project agent, shared sender and unused session reference");
  }
}
if (gatewayProfileId !== undefined) {
  const id = engramConfig.workspace?.id;
  if (!id || id === 'main'
    || Object.values(registry.domains).some(entry =>
      entry?.gatewayProfileId === gatewayProfileId || entry?.sessionRoute?.sender === gatewayProfileId)) {
    throw new Error("--gateway-profile requires a unique personal profile and --session-domain outside main");
  }
}
if (sessionKeys) {
  projectSessionKeys({ type: domainType, sessionKeys }, engramConfig.workspace?.id ?? agentId);
  if (Object.values(registry.domains).some(entry => sessionKeys.some(key => entry?.sessionKeys?.includes(key)))) {
    throw new Error("project session is already bound to another domain");
  }
}
const workspaceName = engramConfig.workspace?.name || process.env.ENGRAM_WORKSPACE_NAME || basename(WORKSPACE);
const operator = engramConfig.operator || process.env.ENGRAM_OPERATOR || 'Operator (см. workspace AGENTS.md)';
const replacements = {
  DOMAIN: domain,
  DESCRIPTION: description,
  DATE: today,
  WORKSPACE: workspaceName,
  WORKSPACE_SHELL: "'" + WORKSPACE.replaceAll("'", "'\\''") + "'",
  WORKSPACE_CLI_SHELL: "'" + join(WORKSPACE, "skills/engram/bin/engram").replaceAll("'", "'\\''") + "'",
  OPERATOR: operator,
  AGENT_ID: agentId,
  SESSION_KEY: sessionKey || 'unbound — trusted session required before capture',
  ...(topicBinding ? { CHAT_ID: topicBinding.chatId, TOPIC_ID: topicBinding.topicId } : {}),
};

// Приоритет у type-specific папки, фолбэк на defaults
const chatFallback = ['peer-direct', 'group-direct'].includes(domainType);
const TYPE_TEMPLATES = join(SKILL_DIR, 'templates', 'domain', chatFallback ? 'topic-thread' : domainType);
const hasTypeTemplates = await Bun.file(join(TYPE_TEMPLATES, 'decisions.md')).exists();
const baseDir = hasTypeTemplates ? TYPE_TEMPLATES : TEMPLATES;
if (hasTypeTemplates) {
  console.log(`  📂 Шаблоны: templates/domain/${chatFallback ? 'topic-thread (shared chat files)' : domainType}/`);
}

const templates = ['decisions.md', 'status.md', 'changelog.md', 'README.md'];
// workflow.md — только для subagent-типов (dev-project, cron-task).
// Chat-based типы (topic-thread, peer-direct, group-direct, meta-domain) не имеют workflow.md.
if (domainType === 'dev-project' || domainType === 'cron-task') {
  templates.push('workflow.md');
}
// agents.md — для topic-thread, peer-direct, group-direct и meta-domain.
// Per-domain operational ruleset, инжектится хуком *-domain-load.
if (domainType === 'topic-thread' || domainType === 'peer-direct' || domainType === 'group-direct' || domainType === 'meta-domain') {
  templates.push('agents.md');
}

// Render/preflight all files before creating the directory or registry entry.
// Chat rules must fit the actual delivery wrapper, not just a character count.
const rendered = new Map();
for (const tmpl of templates) {
  // A legacy domain may already have hand-authored notes. Do not overwrite
  // those on creation or take ownership of them during rollback.
  const existing = join(domainDir, tmpl);
  if (!prepareSessionDomain && tmpl !== 'README.md' && lstatSync(existing, { throwIfNoEntry: false })?.isFile()) {
    continue;
  }
  const src = join(chatFallback && tmpl === 'agents.md' ? TEMPLATES : baseDir, tmpl);
  const srcFile = Bun.file(src);
  if (!await srcFile.exists()) {
    console.error(`❌ Шаблон не найден: ${src}`);
    process.exit(1);
  }
  let content = await srcFile.text();
  for (const [key, value] of Object.entries(replacements)) {
    content = content.replaceAll(`{{${key}}}`, () => value);
  }
  rendered.set(tmpl, content);
}
if (templates.includes('agents.md')) {
  const sessionKind = topicBinding ? 'topic-thread' : peerBinding ? 'peer-direct' : 'group-direct';
  try {
    buildDomainPayload({
      domainName: domain, domainEntry: { type: domainType, kgEntity }, sessionKind,
      sessionLocation: topicBinding ? `${topicBinding.chatId}:${topicBinding.topicId}` : peerBinding?.chatId || groupBinding?.chatId || 'unbound',
      contentHash: '00000000', agents: { body: rendered.get('agents.md') ?? readFileSync(join(domainDir, 'agents.md'), 'utf8'), source: 'file' },
      files: Object.fromEntries(['agents', 'decisions', 'status', 'changelog'].map(name => [`${name}Path`, join(domainDir, `${name}.md`)])),
    });
  } catch (error) {
    console.error(`❌ Instructions preflight failed: ${error.message}`);
    process.exit(1);
  }
}
const domainCollection = { name: `domain-${domain}`, path: domainDir, label: `domain-${domain}` };
// Register first so a QMD failure leaves no README or registry entry blocking a retry.
if (prepareSessionDomain) {
  mkdirSync(domainDir, { recursive: true });
  if (realpathSync(domainDir) !== join(realpathSync(WORKSPACE), 'memory', 'domains', domain) || readdirSync(domainDir).length) {
    console.error(`❌ Для домена "${domain}" нужен пустой каталог без перенаправления.`);
    process.exit(1);
  }
  await registerCollection(domainCollection);
}
// Для topic-thread / peer-direct / group-direct / meta-domain дописываем секцию привязки в README
if ((domainType === 'topic-thread' || domainType === 'peer-direct' || domainType === 'group-direct' || domainType === 'meta-domain') && (topicBinding || peerBinding || groupBinding)) {
  const readme = rendered.get('README.md');
  let bindingBlock = '';
  if (topicBinding) {
    const sessionChatId = topicBinding.chatId.startsWith('-') ? topicBinding.chatId.slice(1) : topicBinding.chatId;
    bindingBlock = `\n## Привязка к топику\n\n- **Chat ID**: \`${topicBinding.chatId}\`\n- **Topic ID**: \`${topicBinding.topicId}\`\n- **Session**: \`telegram-group--${sessionChatId}-topic-${topicBinding.topicId}\`\n`;
  } else if (peerBinding) {
    bindingBlock = `\n## Привязка к DM-чату\n\n- **User ID**: \`${peerBinding.chatId}\`\n- **Session**: \`telegram-direct-${peerBinding.chatId}\`\n`;
  } else if (groupBinding) {
    const sessionChatId = groupBinding.chatId.startsWith('-') ? groupBinding.chatId.slice(1) : groupBinding.chatId;
    bindingBlock = `\n## Привязка к группе\n\n- **Chat ID**: \`${groupBinding.chatId}\`\n- **Session**: \`telegram-group--${sessionChatId}\`\n`;
  }
  const sectionTitle = topicBinding ? '## Привязка к топику' : peerBinding ? '## Привязка к DM-чату' : '## Привязка к группе';
  if (bindingBlock && !readme.includes(sectionTitle)) {
    rendered.set('README.md', readme.trimEnd() + bindingBlock);
  }

  // === Cold-start auto-derive для status.md ===
  // Если в сессии уже есть daily note с контентом (типичный случай для
  // --topic <chatId:topicId>), заполняем status.md реальным
  // handover'ом вместо пустого placeholder'а. Маркер auto-derived даёт
  // heartbeat-runner'у (Layer 2, опционально) право перегенерить.
  const sessionDir = join(WORKSPACE, 'memory', `agent-${agentId}`, sessionKey);
  const latest = findLatestDailyNoteWithContent(sessionDir);
  if (latest && rendered.has('status.md')) {
    try {
      const content = readFileSync(latest.path, 'utf-8');
      const sections = parseMarkdownSections(content);
      const derived = buildAutoDerivedStatus(domain, latest.date, today, sections);
      rendered.set('status.md', derived);
      console.log(`  🔄 status.md auto-derived from ${latest.date}.md (${latest.size} bytes)`);
    } catch (e) {
      console.warn(`  ⚠️  status.md auto-derive failed: ${e.message}`);
    }
  } else if (rendered.has('status.md')) {
    console.log(`  ℹ️  status.md: empty template (нет prior daily notes в ${sessionDir})`);
  }
}

// Per-type defaults: cadenceDays (when hb-domains-write should fire) and
// staleAfterDays (when the domain is flagged as stale and eligible for archive).
// Per-type reasoning:
//   topic-thread: reactive to chat activity; 2d catches work-day gaps without spam.
//     60d archive threshold matches "dormant topic" lifetime.
//   dev-project: longer natural cycles; 3d gap is enough to notice quiet periods.
//   cron-task: schedule-driven; 1d ensures status is fresh; 30d archive (most aggressive).
// ISS-9 A7 (topic-thread-only): cadenceAdaptive defaults ON for topic-thread
// (the only type with a `topic` binding — computeAdaptiveCadence consumes
// event density from the bound-session daily note). dev-project / cron-task
// do NOT get the flag by default: they have no chat session by design, so
// adaptive is a permanent no-op there. Operators can flip it manually in
// registry.json if a non-topic domain ever gains a topic binding.
// Window defaults to 7 days and is overridable per-domain in registry.json.
const DEFAULT_CADENCE_ADAPTIVE_WINDOW_DAYS = 7;
const DEFAULTS_BY_TYPE = {
  "topic-thread": { cadenceDays: 2, staleAfterDays: 60, cadenceAdaptive: true, cadenceAdaptiveWindowDays: DEFAULT_CADENCE_ADAPTIVE_WINDOW_DAYS },
  "dev-project":  { cadenceDays: 3, staleAfterDays: 60 },
  "cron-task":    { cadenceDays: 1, staleAfterDays: 30 },
  "peer-direct":  { cadenceDays: 2, staleAfterDays: 90 },
  "group-direct": { cadenceDays: 2, staleAfterDays: 90 },
  "meta-domain":  { cadenceDays: 2, staleAfterDays: 90, cadenceAdaptive: true, cadenceAdaptiveWindowDays: DEFAULT_CADENCE_ADAPTIVE_WINDOW_DAYS },
};
const typeDefaults = DEFAULTS_BY_TYPE[domainType] ?? {
  cadenceDays: 3,
  staleAfterDays: 60,
};

registry.domains[domain] = {
  type: domainType,
  ...(sessionKeys ? { sessionKeys } : {}),
  ...(gatewayProfileId ? { gatewayProfileId } : {}),
  ...(sessionRoute ? { sessionRoute } : {}),
  cadenceDays: typeDefaults.cadenceDays,
  staleAfterDays: typeDefaults.staleAfterDays,
  ...(typeDefaults.cadenceAdaptive != null ? { cadenceAdaptive: typeDefaults.cadenceAdaptive, cadenceAdaptiveWindowDays: typeDefaults.cadenceAdaptiveWindowDays } : {}),
  ...(kgEntity ? { kgEntity } : {}),
  ...(topicBinding ? { topic: topicBinding } : {}),
  ...(peerBinding ? { peer: peerBinding } : {}),
  ...(groupBinding ? { group: groupBinding } : {}),
  ...(pending ? { pending: true } : {}),
  ...(domainType === 'meta-domain' ? { metaDomain: true } : {}),
  ...(domainType === 'meta-domain' && qmdCollectionsArg ? { qmdCollections: qmdCollectionsArg.split(',').map(s => s.trim()).filter(Boolean) } : {}),
  description,
  created: today,
};

// Commit the new domain and its existing meta-domain grants in one snapshot.
const grants = [domainCollection.name];
if (kgEntity) grants.push(`life-projects-${domain}`);
let propagated = 0;
if (!sessionDomain && domainType !== 'meta-domain') {
  for (const entry of Object.values(registry.domains)) {
    if (entry?.metaDomain !== true || !Array.isArray(entry.qmdCollections)) continue;
    const added = grants.filter(name => !entry.qmdCollections.includes(name));
    if (added.length) {
      entry.qmdCollections.push(...added);
      propagated++;
    }
  }
}

try {
  withDailyNoteLock(registryPath, () => {
    if (writableRegistryPath(domainsDir, sessionDomain) !== registryPath || readRegistryText() !== registryText) {
      throw new Error('Реестр изменился. Повторите команду.');
    }
    const created = [];
    const archives = join(domainDir, 'archives');
    try {
      writeDomainRegistry(registryPath, registry, () => {
        if (mkdirSync(archives, { recursive: true })) created.push(archives);
        for (const [tmpl, content] of rendered) {
          const path = join(domainDir, tmpl);
          const fd = openSync(path, 'wx');
          created.push(path);
          try { writeFileSync(fd, content); } finally { closeSync(fd); }
        }
      });
    } catch (error) {
      // Only remove files created by this invocation, never an existing tree.
      for (const path of created.reverse()) {
        if (path === archives) rmdirSync(path);
        else rmSync(path, { force: true });
      }
      throw error;
    }
  });
} catch (error) {
  console.error(`❌ ${error.message}`);
  if (createTelegramTopic) console.error(`Топик уже создан. При повторе укажите --topic ${topicBinding.chatId}:${topicBinding.topicId} вместо --create-telegram-topic.`);
  process.exit(1);
}
console.log(`📁 Создан: memory/domains/${domain}/`);
if (propagated) console.log(`  ✅ qmdCollections propagated to ${propagated} meta-domain(s)`);

const registryBits = [`тип: ${domainType}`];
if (kgEntity) registryBits.push(`KG: ${kgEntity}`);
if (topicBinding) registryBits.push(`топик: ${topicBinding.chatId}:${topicBinding.topicId}`);
if (peerBinding) registryBits.push(`DM: ${peerBinding.chatId}`);
if (groupBinding) registryBits.push(`группа: ${groupBinding.chatId}`);
if (pending) registryBits.push('pending: true');
if (typeDefaults.cadenceAdaptive) {
  registryBits.push(`cadenceAdaptive=${typeDefaults.cadenceAdaptiveWindowDays}d`);
}
console.log(`  ✅ registry.json (${registryBits.join(', ')})`);

// Register QMD collections through the typed provisioning core. Registration
// never performs qmd update or embed; freshness is a coordinator concern.
const collectionsToRegister = [
  ...(sessionDomain ? [] : [{ name: 'domains', path: domainsDir, label: 'shared domains' }]),
  ...(prepareSessionDomain ? [] : [domainCollection]),
];
if (kgEntity && !sessionDomain) {
  const entityPath = join(WORKSPACE, 'life', kgEntity);
  if (existsSync(entityPath)) {
    collectionsToRegister.push({ name: `life-projects-${domain}`, path: entityPath, label: `life-projects-${domain}` });
  } else {
    console.log(`Note: KG entity '${kgEntity}' does not exist yet — collection skipped. Create life/${kgEntity}/ and re-run add-domain to populate.`);
  }
}
async function registerCollection(entry) {
  try {
    const provision = await addQmdCollection({
      workspace: WORKSPACE,
      collection: entry.name,
      path: entry.path,
      mask: '**/*.md',
    });
    if (!provision.ok) throw new Error(provision.stderr.trim() || `QMD exited ${provision.exitCode}`);
    console.log(`QMD collection registered: ${entry.label}`);
  } catch (error) {
    if (prepareSessionDomain) {
      console.error(`❌ QMD: ${error.message}`);
      process.exit(1);
    }
    console.log(`QMD collection not registered (${entry.label}): ${error.message}`);
  }
}

for (const entry of collectionsToRegister) await registerCollection(entry);

let topicRuntime = null;
try {
  topicRuntime = await ensureTopicRuntimeIfAvailable();
  if (topicRuntime) {
    console.log(`  ✅ Memory Worker: ${topicRuntime.runtimeSessionKey}`);
    console.log(`  ✅ QMD: ${topicRuntime.collections.join(', ')}`);
  }
} catch (error) {
  console.error(`❌ Домен создан, но Memory Worker/QMD не настроены: ${error.message}`);
  console.error('   Повторите ту же команду: add-domain идемпотентно завершит настройку существующего домена.');
  process.exit(1);
}

console.log(`
✅ Домен создан!${pending ? ' (pending — требует promote для активации)' : ''}
   Домен:        ${domain}
   Тип:          ${domainType}${kgEntity ? `\n   KG Entity:    ${kgEntity}` : ''}${topicBinding ? `\n   Топик:        ${topicBinding.chatId}:${topicBinding.topicId}` : ''}${peerBinding ? `\n   DM:           ${peerBinding.chatId}` : ''}${groupBinding ? `\n   Группа:       ${groupBinding.chatId}` : ''}
   Описание:     ${description}
   Путь:         memory/domains/${domain}/
   QMD:          ${prepareSessionDomain ? domainCollection.name : topicRuntime ? topicRuntime.collections.join(', ') : 'scaffold only; verify exact collections and readable policy before search'}

Использование:
${sessionRoute ? `  Проверь права QMD, манифест и список доменов Worker до первого сообщения.
  После первого сообщения проверь автоматическую привязку по references/domain-sessions.md.`
  : gatewayProfileId ? `  После первого сообщения проверь sessionKeys и Worker по references/domain-sessions.md.`
  : prepareSessionDomain ? `  Сессий пока нет. Проверь права поиска в коллекции.
  После первого чата добавь полный ключ в sessionKeys и проверь Worker по references/domain-sessions.md.`
  : sessionKeys ? `  Сессий: ${sessionKeys.length}. Общая коллекция: domain-${domain}.
  Передавай полный ключ в daily-note-append --session.
  Проверь контекст и Worker по references/domain-sessions.md.`
  : ['topic-thread', 'peer-direct', 'group-direct', 'meta-domain'].includes(domainType)
  ? `  1. agents.md — краткие роль/процесс/границы, полная доставка при bootstrap.
  2. Events/Decisions: ownership из workspace AGENTS; не дублировать Worker.
  3. Без активной binding — foreground fallback; без trusted session — блокер.
  4. Поиск только через workspace-aware Engram CLI с явными разрешёнными -c.
  5. Scaffold не равен готовности: проверить routes, exact binding, QMD и runtime.
  6. Natural-source E2E отдельно; не включать legacy heartbeat и KG extraction.`
  : `  1. Настрой правила в decisions.md
  2. Запусти субагент с промптом из templates/spawn-prompt.md
  3. Субагент обновит status.md и changelog.md`}
`);
