# PolyStrata MCP plugin (strata-mcp)

Локальный агент для ZCode на **Qwen4-35B-A3B** (с DFlash2-предсказателем) или **Qwen3.6-35B-A3B** через движок **PolyStrata** (strata-poly) — работает на обычном ПК с видеокартой 8 ГБ. Плюс резервные движки: **swift** (Strata 125B) и любые **OpenAI-совместимые API** (DeepSeek, OpenRouter, локальный llama-server — по вашему конфигу).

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

> Дефолтная модель агента — **qwen4**. Если конфиг Qwen4 (UD-IQ4_XS + DFlash2) ещё не скачан, установите его через PolyStrata (`python polystrata\terminal\setup.py --family qwen4 --model UD-IQ4_XS --yes --no-start`, ~35 ГБ) — либо просто вызывайте агента с `model: "qwen36"`, который ставится из коробки.

---

## Использование

| Вызов | Что делает |
|---|---|
| `agent { task: "..." }` | субагент на Qwen4-35B-A3B + DFlash2 (дефолт, 56–82 т/с на коротких ответах) |
| `agent { model: "qwen36", task: "..." }` | субагент на Qwen3.6-35B-A3B (самый быстрый на длинных ходах, 42–66 т/с) |
| `agent { model: "qwen4", task: "..." }` | то же, что дефолт — Qwen4 через PolyStrata |
| `agent { model: "swift", task: "..." }` | субагент на Strata 125B (нужен установленный Strata; медленный, см. ограничения) |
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
       ├─ qwen4 (дефолт) → PolyStrata serve (:8080) → strata-poly engine → Qwen4-35B-A3B IQ4 + DFlash2-предсказатель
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

- qwen36/qwen4 и swift нельзя запускать одновременно (8 ГБ VRAM): `stop_llama` перед swift.
- Контекст poly-движка: 32k рабочих токенов (компакция расширяет функционально); большие контексты (64k+) замедляют декодирование на 8 ГБ карте в 4–6 раз.
- swift (125B) на 8 ГБ карте декодирует ~5 т/с: ходы с полным бюджетом (~3000 токенов) превышают ~300-секундный лимит HTTP-ноги хост↔движок и падают с 502 — агенту swift полезно задавать меньший бюджет на ход (≈1200 токенов). Для рабочей скорости используйте qwen4/qwen36 (в 10–20 раз быстрее при том же качестве: 29/29 скрытых тестов у всех трёх).
- Порт 8080: PolyStrata и standalone swift-serve конфликтуют — swift лучше запускать через хост Strata (:47831).
- Windows pagefile: рекомендован фиксированный 64 ГБ (PolyStrata issue #60).

---

## Лицензии

- Код плагина: MIT
- PolyStrata: MIT (https://github.com/simplexai-labs/PolyStrata)
- Модели: лицензии их авторов (Qwen, Unsloth, Google)
