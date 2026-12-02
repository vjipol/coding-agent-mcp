---
name: strata-mcp
description: "Use when you need to delegate a coding task to the Strata agent (local 125B swift-iq2_xs model) as a subagent, with controllable reasoning depth. The agent runs autonomously with file/bash/search tools, verifies its work, and reports in Russian. Main agent only."
---

# Strata Agent — встроенный Agent на локальной 125B модели

Аналог встроенного инструмента Agent, работающий на Strata Engine (swift-iq2_xs, 125B, IQ2_XS).
Основной агент передаёт задачу — Strata-агент автономно выполняет её инструментами,
проверяет результат и возвращает отчёт на русском.

## Надёжность длительных вызовов

Сервер отправляет MCP-уведомления прогресса во время долгих вызовов (agent,
server_start…) — клиент ZCode продлевает таймаут вызова на каждом уведомлении,
поэтому запуск модели (~40–90 с) и многоходовые прогоны агента не обрываются.
В .mcp.json задан timeoutMs: 7200000 (2 ч) как страховка. Остановка задачи
(Stop) корректно прерывает прогон через notifications/cancelled; пока агент
работает, сервер продолжает отвечать на ping и другие вызовы.

## Статусы движков (2026-11-28)

- **swift** — стабилен, reasoning high (по умолчанию, бюджет мышления 8к). ЗАПРЕЩЕНЫ: max (зацикливается) и low. Шаги агента не ограничены.
- **qwen36** — Qwen3.6-35B-A3B IQ4 через llama-server (:47833). НАДЁЖНЫЙ агентный движок: нативные tool-calls, thinking ВСЕГДА включён на полную (без thinking — фатальные баги), 131k контекст (KV q8_0), префилл до 533 т/с, ген 20-23 т/с. Шаги не ограничены. Idle >1 ч — стек останавливается сам (`STRATA_LLAMA_IDLE_MS`), инструмент `stop_llama` — ручная остановка. Не запускать одновременно со swift (VRAM).
- **inkling** — ЗАПРЕЩЁН для agent-запусков (модель mini+2Q не держит цикл: останавливается после 1-2 вызовов, повторяется). Вызовы мгновенно отклоняются с объяснением. chat_completion остаётся доступен.

## Авто-запуск сервера

Любой вызов инструмента сам поднимает стек, если он не запущен:
host-сервер (`G:\Strata\host\server\index.mjs`, порт 47831) → Control (`G:\Strata\control`)
→ движок (`strata.exe`). Загрузка модели занимает ~40–90 с — первый вызов после
остановки сервера ждёт её завершения. Повторные вызовы мгновенны.

- `server_start` — запустить стек явно (можно с `wait_seconds`)
- `server_health` — статус: API, модель, инстансы, операции
- `server_stop` — остановить только то, что запущено этим MCP-сервером

## Инструменты

### `agent` — основной инструмент

```javascript
await mcp__plugin_strata-mcp_strata-mcp__agent({
  task: "Исправить баг в utils/date.js: parseDate теряет часовой пояс",
  reasoning_depth: "high",           // off | low | medium | high | max
  model: "swift",                    // swift (125B) | inkling | inkling-nv
  max_turns: 40,                     // лимит ходов модели (по умолчанию 20; число ИЛИ строка "40")
  context_files: ["utils/date.js"],  // файлы для первого прочтения
  working_dir: "I:/path/to/project"  // рабочая папка агента
});
```

Возвращает: `report` (русский), `summary`, `completed`, `turns`, `files_touched`,
`tool_calls`, `usage`, `quality_check`, `elapsed_s`.

Возможности агента: read/write/edit файлов, bash, glob, grep, list_dir, todo.
Сам запускает тесты и чинит ошибки; не сообщает успех без проверки.

### Два движка

| `model` | Пресет | Контекст | Эксперты VRAM | Роль |
|---------|--------|----------|---------------|------|
| `swift` | — (host 47831) | 131k | ~5 GiB | **125B, стабилен** — reasoning off/low/medium/high/max |
| `inkling` / `inkling-128k` | Inkling 128k | 128k → авто ~72k | 1185 (auto) | **рабочий** Inkling, no vision |
| `inkling-64k` | Inkling 64k | 64k → авто | 1185 (auto) | **самый быстрый** Inkling |
| `inkling-256k` | sq-10-256k | 256k → авто ~72k | 1185 (auto) | личные задачи, vision вкл |

Все Inkling-пресеты: kv=fp16, parallel 1, gpu 0, порт 47832, **InkCUDA single-GPU
рантайм** — эксперты и контекст размещаются автоматически (1185 в VRAM / 1887
в RAM; контекст ужмается под свободную VRAM). Запуск/останов: `server_start
{ model: "inkling-128k" }`, `server_stop { model: "inkling" }`. Переключение
пресетов на лету — ~25–30 с.

✅ **Стабильность восстановлена (проверено 8/8 на каждом контексте + 12/12)**.
Причина прошлой нестабильности найдена: tuning-флаги (`--kv k8v4`,
`--vram-experts-gb>0`, `--gpus`, `--ep-split`) переключают движок со
стабильного InkCUDA single-GPU рантайма на сломанный inkling2-ep dual-GPU
путь, который считает AMD 780M iGPU фиктивной второй картой (`GPU1`) и падает
(`CUDA error 1 at ep_dual_gpu.cu:1744`) на префилле >40 токенов. Пресеты чистые —
tuning-флаги в запуск не передаются.

### Остальные инструменты

- `chat_completion` — один диалог с моделью, reasoning-контроль, параметр `model`
- `set_reasoning_depth` / `get_reasoning_depth` — глобальная глубина рассуждений

## Глубина рассуждений

| Уровень | Когда использовать |
|---------|-------------------|
| `off`/`low` | простые правки, переименования |
| `medium` | типовые задачи, новые функции |
| `high` | рефакторинг, отладка, архитектура (по умолчанию) |
| `max` | сложные многофайловые задачи (бюджет 8k токенов) |

## Рабочий цикл

1. Главный агент планирует и декомпозирует.
2. Вызывает `agent` с самодостаточной задачей (агент не задаёт вопросов).
3. Проверяет `report` и файлы — Q2-модель требует контроля (`quality_check.risk_level`).
4. При риске `medium`/`high` — перепроверяет результат вручную.

## Конфигурация (`.mcp.json`)

- `STRATA_API_URL` — http://127.0.0.1:47831
- `STRATA_MODEL_ID` — swift-iq2_xs
- `STRATA_NODE_EXE`, `STRATA_HOST_INDEX` — путь к host-серверу
- `STRATA_AUTO_START=0` — выключить авто-запуск
- `STRATA_KILL_ORPHANS=0` — не убивать осиротевший движок перед стартом
