# Domain AGENTS — {{DOMAIN}}

- Назначение: {{DESCRIPTION}}. Workspace: {{WORKSPACE}}. Operator: {{OPERATOR}}.
- Каноническая сессия: `{{SESSION_KEY}}`. Читать только свой домен
  `memory/domains/{{DOMAIN}}/` и разрешённую память этой сессии.
- Группы/топики не читают `MEMORY.md`, `life/`, личные direct-сессии и чужие
  домены. DM не получает права на чужие контуры; полномочия только из текущей
  workspace policy. Привязка KG entity сама по себе не даёт доступа к KG.
- Поиск: `bun {{WORKSPACE_CLI_SHELL}} --workspace {{WORKSPACE_SHELL}} qmd query "<запрос>"
  -c domain-{{DOMAIN}}`, только после проверки регистрации/readable policy.
  Exact-session коллекцию использовать после provisioning/read-back, не
  угадывать имя и не подменять её агрегатом. Не запускать raw `qmd`.
- При Secret Store credential облачный query/vsearch — managed Gateway exec,
  без копирования защищённых секретов.
- С действующей observer-owned binding Events/Decisions сохраняет Memory
  Worker. Не дублировать их в daily/domain notes, не менять Worker-owned
  проекции и не ждать Worker перед ответом. Без binding — foreground fallback
  workspace AGENTS через `daily-note-append.js` с абсолютным workspace и
  доверенной канонической сессией; без координат сообщить блокер, не угадывать.
- Только coordinated: заранее сохранить уникальный `--operation-id` на одну
  запись (не хеш текста); повторять с тем же ID. `pending`/2 — запись сохранена,
  не повторять как новую. При 1 или неясном результате сначала сверить дневник
  и квитанции. Legacy/shadow — без флага.
- Learnings — самостоятельные выводы; threads/next — по необходимости.
  Не писать напрямую в daily notes, `life/`, frozen `MEMORY.md` или чужие правила.
  Групповой KG и автоматическая промоция истории в KG запрещены.
- Scaffold не означает активный Worker/поиск: нужны route, binding, коллекции,
  policy, runtime read-back и natural-source E2E. Не создавать дополнительные
  Worker/QMD/OLL coordinators и не включать retired heartbeat.
