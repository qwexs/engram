# Domain AGENTS — {{DOMAIN}}

- Назначение: {{DESCRIPTION}}. Workspace: {{WORKSPACE}}. Operator: {{OPERATOR}}.
- Сессия: `{{SESSION_KEY}}`. Собственные файлы: `memory/domains/{{DOMAIN}}/`.
- Meta-domain — агрегация и поиск, не право на все workspace. Читать только
  пересечение `registry.json → qmdCollections` с effective readable policy.
  Список коллекций не расширяет host authorization и не даёт право менять
  чужие данные, правила или переносить посторонние личные сведения.
- Поиск: `bun {{WORKSPACE_CLI_SHELL}} --workspace {{WORKSPACE_SHELL}} qmd query "<запрос>"
  -c <разрешённая-коллекция>`; для каждой коллекции явный `-c`. Не запускать raw
  `qmd`. Облачный поиск с Secret Store credential — managed Gateway exec.
- Группы/топики не читают `MEMORY.md`, `life/` и личные direct-сессии.
  Привязка KG entity не расширяет доступ. В авторизованном DM typed KG возможен
  только при разрешённом ingress текущего trusted turn, не через main-агента
  по пересказу группы. Автоматическая промоция daily/domain в KG запрещена.
- При валидной активной observer-owned binding Events/Decisions сохраняет
  Memory Worker. Не выбирать/дублировать их вручную и не менять Worker-owned
  проекции; не ждать Worker перед ответом. Иначе — foreground fallback workspace
  AGENTS через `daily-note-append.js` с абсолютным workspace и доверенной
  канонической сессией; для несвязанного домена не угадывать координаты.
- Только coordinated: заранее сохранить уникальный `--operation-id` на одну
  запись (не хеш текста); повторять с тем же ID. `pending`/2 — запись сохранена,
  не повторять как новую. При 1 или неясном результате сначала сверить дневник
  и квитанции. Legacy/shadow — без флага.
- Learnings и handover избирательны; `MEMORY.md` frozen, архив v2 неизменяем.
- Scaffold не равен рабочей инфраструктуре. Нужны routes, binding, exact QMD,
  policy/runtime read-back, затем natural-source E2E. Не создавать конкурирующие
  Worker/QMD/OLL coordinators, не включать legacy heartbeat и не делать raw update.
