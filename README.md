# PolyStrata MCP plugin (strata-mcp)

Локальный агент для ZCode на **Qwen3.6-35B-A3B** через движок **PolyStrata** (strata-poly) — работает на обычном ПК с видеокартой 8 ГБ. Плюс резервные движки: **swift** (Strata 125B) и любые **OpenAI-совместимые API** (DeepSeek, OpenRouter, локальный llama-server — по вашему конфигу).

```
Один вызов MCP-инструмента  →  субагент работает автономно  →  отчёт на русском
```

Субагент сам читает файлы, пишет код, запускает команды, исправляет ошибки и проверяет результат — и возвращает структурированный отчёт с диагностикой при любых проблемах.

---

## Установка

### Требования
- Windows, NVIDIA GPU 8 ГБ+ (RTX 20–50) или совместимая AMD
- 31 ГБ RAM для qwen36 (UD-Q3_K_M, ~17 ГБ файл)
- Node.js LTS (https://nodejs.org) и Git (https://git-scm.com)
- Диск: ~20 ГБ под модель и окружение PolyStrata

### Установка (Windows)
1. Клонируйте этот репозиторий:
   ```
   git clone https://github.com/vjipol/coding-agent-mcp.git
   cd coding-agent-mcp
   ```
2. Запустите **SETUP.bat** (двойной клик). Он:
   - проверит Node.js и Git;
   - склонирует PolyStrata в `polystrata\` (если нет);
   - создаст окружение и скачает модель Qwen3.6-35B-A3B (~17 ГБ) в `PolyStrata-data\` — либо использует ваш GGUF из `models\gguf\`;
   - создаст `plugins\strata-mcp\models.json` из шаблона;
   - проверит целостность всего и напечатает отчёт.
3. В ZCode: **Settings → Plugins → Add marketplace from folder** → выберите `plugins\marketplace.json` → установите плагин **strata-mcp** → перезапустите ZCode.

Готово: `agent { "model": "qwen36", "task": "..." }` — движок стартует сам при первом вызове.

---

## Использование

| Вызов | Что делает |
|---|---|
| `agent { model: "qwen36", task: "..." }` | субагент на Qwen3.6 через PolyStrata (основной, 20–66 т/с) |
| `agent { model: "swift", task: "..." }` | субагент на Strata 125B (нужен установленный Strata) |
| `agent { model: "<имя из models.json>", task: "..." }` | субагент через ваш внешний API |
| `list_models` | все доступные модели (без ключей) |
| `seal_models` / `unseal_models` | DPAPI-шифрование ключей в models.json |
| `stop_llama` | остановить локальный движок qwen36 |
| `server_health` | состояние всех стеков |

**Параметры агента:** `reasoning_depth` (off/medium/high, по умолчанию high), `max_turns` (0 = безлимит, по умолчанию 0), `time_budget_s`, `context_files`, `working_dir`.

---

## Архитектура

```
ZCode (агент)
  └─ MCP: strata-mcp (stdio, Node.js)
       ├─ qwen36 → PolyStrata serve (:8080) → strata-poly engine → Qwen3.6-35B-A3B IQ4
       ├─ swift  → Strata host (:47831)    → Strata engine        → swift-iq2_xs 125B
       └─ custom → ваш API (models.json, ключи DPAPI-шифруются)
```

- **PolyStrata** (https://github.com/simplexai-labs/PolyStrata, MIT) — tiered expert memory: горячие эксперты в VRAM, тёплые в RAM. На 8 ГБ карте: генерация 20–66 т/с (растёт с прогревом), префилл до 1131 т/с.
- **Компакция контекста**: при ~18k токенов старые ходы сворачиваются в сводку — функциональный контекст не ограничен, ходы остаются в быстрой зоне.
- **Защита от зависаний**: часовой watchdog на запрос + часовой watchdog на прогресс + восстановление после переполнения контекста + перезапуск движка после компакции.
- **Keep-awake**: машина не уснёт, пока идёт прогон.

## Безопасность ключей

`models.json` хранит ключи ваших API. `seal_models` шифрует его через **Windows DPAPI** (расшифровка только вашей учётной записью) в `models.sealed` и **удаляет plaintext**. `unseal_models` возвращает для редактирования. Ключи никогда не попадают в логи и результаты инструментов.

---

## Структура репозитория

```
SETUP.bat                        — установка и проверка (Windows)
plugins/strata-mcp/              — плагин ZCode (MCP-сервер, скилл, манифест)
  scripts/                       — код MCP-сервера (Node.js, без зависимостей)
  skills/strata-mcp/SKILL.md     — документация для агента
  models.example.json            — шаблон кастомных провайдеров
  marketplace.json               — локальный маркетплейс ZCode
polystrata/                      — клон PolyStrata (создаёт SETUP.bat)
PolyStrata-data/                 — модели, паки, движок (создаёт SETUP.bat, ~20 ГБ)
models/gguf/                     — ваши собственные GGUF (опционально)
```

## Известные ограничения

- qwen36 и swift нельзя запускать одновременно (8 ГБ VRAM): `stop_llama` перед swift.
- Контекст qwen36: 32k рабочих токенов (компакция расширяет функционально); большие контексты (64k+) замедляют декодирование на 8 ГБ карте в 4–6 раз.
- Порт 8080: PolyStrata и standalone swift-serve конфликтуют — swift лучше запускать через хост Strata (:47831).
- Windows pagefile: рекомендован фиксированный 64 ГБ (PolyStrata issue #60).

---

## Лицензии

- Код плагина: MIT
- PolyStrata: MIT (https://github.com/simplexai-labs/PolyStrata)
- Модели: лицензии их авторов (Qwen, Unsloth, Google)
