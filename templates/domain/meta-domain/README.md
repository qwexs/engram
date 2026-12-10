# {{DOMAIN}} — Meta-domain

{{DESCRIPTION}}

- `agents.md` — роль и обязательные ограничения; `decisions.md` — принятые
  решения; `status.md` — проекция; `changelog.md` — история; `archives/` — архив.
- В `registry.json → qmdCollections` перечисляются кандидаты на чтение; доступ
  ограничен effective readable policy. Само добавление имени не даёт права.
- Поиск — workspace-aware Engram с явным `-c` для каждой разрешённой коллекции.
- Worker-owned Events/Decisions не дублировать вручную. Без активной binding
  действует foreground fallback workspace AGENTS; без trusted session — блокер.
- Группы/топики не получают KG или личные DM. История не промотируется в KG.
- Проверить route, binding, коллекции/policy, runtime и natural-source E2E;
  scaffold не доказывает готовность. Не создавать второго coordinator.

Создан: {{DATE}}.
