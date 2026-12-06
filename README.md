# dsh-local-delegate

Плагин-бандл DeepSeek Harness: отдаёт **small text-only** задачи локальной модели
в Ollama, чтобы облачный агент не тратил контекст и токены на рутину —
сжатие логов, перевод, извлечение полей.

Два инструмента: `local_status` (проверка доступности endpoint'ов) и
`delegate_to_local` (одна задача → один HTTP-запрос → текст результата).

Чистый Node.js >= 22: **zero dependencies**, только встроенные модули и
глобальный `fetch`.

## Что это

- `local_status` — параллельно опрашивает `GET <base>/models` каждого
  endpoint'а (таймаут 3 s) и возвращает по строке на endpoint:
  `<name> <up|down> <modelCount> <latencyMs>ms`. Никогда не бросает исключение.
- `delegate_to_local` — проверяет policy, размер, выбирает endpoint, рендерит
  промпт по шаблону и делает **ровно один** `POST <base>/chat/completions`.
  Без retry, без backoff, без streaming.
- Ответ возвращается строкой: `OK <model> <endpoint> <durationMs>ms`, затем
  пустая строка и текст модели. Ошибки и отказы — префиксы `ERROR:`,
  `REFUSED:`, `DRIFT:`.

## Установка в DSH

1. Положить каталог плагина в проект: `plugins/dsh-local-delegate/`
   (файлы `index.js`, `package.json`, `cordis.patch.yml`, `test/`).
2. Положить `local-models.json` в корень проекта (см. ниже). Плагин ищет его
   вверх от своего каталога и от текущего рабочего каталога; альтернатива —
   переменная окружения `DSH_LOCAL_MODELS_CONFIG` с абсолютным путём к конфигу.
3. Установить бандл в профиль DSH: **Plugins → Add plugin** и указать каталог
   `plugins/dsh-local-delegate`, либо `plugin_manager` →
   `install_bundle` с абсолютным путём. Патч `cordis.patch.yml` вставляет
   строку `dsh-local-delegate` в композицию профиля.
4. Перезагрузка: изменения `index.js` подхватываются при переустановке бандла
   (или перезапуске DSH). Конфиг `local-models.json` перечитывается на каждом
   вызове инструмента — правку лимитов перезагружать не нужно.
5. Проверка: в новом чате вызвать `local_status`. Ожидаемая строка:
   `local-ru up 5 32ms`.

## Пример local-models.json

```json
{
  "endpoints": [
    {
      "name": "local-ru",
      "baseUrl": "http://127.0.0.1:11434/v1",
      "model": "vikhr-gemma-2b-instruct-8k",
      "limits": { "maxInputChars": 15000, "maxOutputTokens": 300 }
    },
    {
      "name": "local-code",
      "baseUrl": "http://127.0.0.1:11434/v1",
      "model": "qwen2.5-coder-3b-8k",
      "limits": { "maxInputChars": 20000, "maxOutputTokens": 120 }
    }
  ],
  "default": "local-ru",
  "limits": { "maxInputChars": 12000, "maxOutputTokens": 300, "timeoutMs": 60000 },
  "promptTemplate": "Do exactly one task: {{task}}. Answer with the result only, no preamble, no explanations. At most {{maxTokens}} tokens.",
  "policy": {
    "allowed": ["summarize","rewrite","extract","translate","classify","shorten","proofread"],
    "forbidden": ["write code to disk","run commands","read local files","plan architecture","generate full files"]
  }
}
```

## Аргументы инструментов

### `local_status`

| Аргумент | Тип | Обязателен | Описание |
|---|---|---|---|
| — | — | — | Аргументов нет. |

### `delegate_to_local`

| Аргумент | Тип | Обязателен | Описание |
|---|---|---|---|
| `task` | string | да | Сама задача + исходный текст. Пустая строка → `ERROR: empty task`. |
| `system` | string | нет | System-сообщение локальной модели; пустое — не отправляется. |
| `endpoint` | string | нет | Имя endpoint'а из `local-models.json`. Неизвестное имя → `ERROR: unknown endpoint "…"`. |
| `model` | string | нет | Переопределение `model` для запроса; по умолчанию — `model` endpoint'а. |
| `maxOutputTokens` | integer | нет | Обрезается до `maxOutputTokens` выбранного endpoint. |

Лимиты задаются глобально в `limits` и переопределяются у любого endpoint полем
`limits` (`maxInputChars`, `maxOutputTokens`, `timeoutMs`). Незаданные поля
наследуются из глобального блока. Проверка размера входа выполняется после
выбора endpoint, поэтому у каждой модели свой порог.

Порядок выбора endpoint: `endpoint` по имени → `config.default` → первый
endpoint, ответивший на `GET /models` (этот зонд выполняется, только если в
конфиге нет рабочего `default`; при заданном `default` запрос ровно один).

## Рецепты

### 1. Сжатие лога

```
delegate_to_local({
  task: "Сожми в 3 пункта самое важное из лога:\n<вставить лог>"
})
```

Длина входа ограничена лимитом выбранного endpoint (`maxInputChars`: 15000 для
`local-ru` и 20000 для `local-code` в примере выше). Слишком длинная задача
отклоняется до запроса: `ERROR: task too large (N > LIMIT). Split it.`

### 2. Перевод README

```
delegate_to_local({
  task: "Переведи на английский, сохрани Markdown-разметку:\n<фрагмент README>"
})
```

Если модель начнёт с «Вот перевод…» или «Here is…», инструмент вернёт `DRIFT:`
вместо текста — это сигнал переформулировать задачу или сделать самому.

### 3. Извлечение title / #тег / @дата

```
delegate_to_local({
  task: "Извлеки title, первый #тег и первую @дату из текста. Ответь строкой 'title | #tag | @date':\n<текст>"
})
```

## Ограничения

- Проверенные модели — **2–3B** в Q4_K_M: `vikhr-gemma-2b-instruct` (русский
  текст) и `qwen2.5-coder:3b` (код и структурированное извлечение). Более
  крупные на этой машине не измерялись.
- **Контекст**: Ollama по умолчанию режет вход по **4096 токенов** и игнорирует
  `num_ctx` в запросе. Поэтому в конфиге стоят алиасы, собранные с
  `PARAMETER num_ctx 8192` (`vikhr-gemma-2b-instruct-8k`,
  `qwen2.5-coder-3b-8k`). С исходными именами текст длиннее ~4000 токенов
  обрезается молча, и модель отвечает по началу документа.
- **Text-only**: никаких изображений, tool calls, structured output.
- **Без streaming**: ответ приходит целиком после генерации.
- **Без retry**: один HTTP-запрос на вызов; при 5xx/таймауте повторять
  запрещено — `ERROR: … Do not retry.`
- Замеры на этой машине (Ollama, temp 0.2):
  - обработка промпта — около **700 tok/s**, 15000 символов ≈ 4 s;
  - генерация — **17–20 tok/s** у обеих моделей;
  - 300 токенов вывода ≈ **17 s**;
  - `qwen2.5-coder` останавливается сам на ~65 токенах даже при cap 400.
- Шаблон промпта английский: та же инструкция стоит **73 токена против 85** на
  русском — около 14% служебной части вызова.
- `llama-3.2-3b-instruct` и `phi-3.5-mini-instruct` отбракованы: ломают
  кириллицу и игнорируют инструкции.

## Правило разделения труда

Локально — только преобразование уже готового текста. **Архитектура,
планирование и генерация целых файлов остаются в облаке.** Инструмент сам
отказывает (`REFUSED:`) на просьбах писать код на диск, запускать команды,
читать локальные файлы, проектировать архитектуру или сгенерировать файл
целиком.

## Тесты

Из каталога плагина:

```bash
node --test
```

или явный глоб:

```bash
node --test "test/*.test.js"
```

> Node.js 24 больше не принимает каталог позиционным аргументом
> (`node --test test/` падает с `MODULE_NOT_FOUND`), поэтому в `npm test`
> стоит авто-обнаружение.

7 тестов, HTTP-заглушка на эфемерном порту, реальная модель не требуется.
Конфиг подменяется через `DSH_LOCAL_MODELS_CONFIG`.
