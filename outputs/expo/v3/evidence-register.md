# Реестр доказательств brAIn Expo

Срез: 2026-11-18. LIVE относится к ограниченному наблюдению с реальными провайдерами. LOCAL_TEST относится к локальным проверкам. IMPLEMENTED означает наличие кода. PLANNED означает цель или roadmap. UNKNOWN означает отсутствие достаточного измерения. Контекст NARXOZ подтверждён пользователем.

Публичные примеры анонимизированы. Файл не содержит credentials, account/chat/page/record IDs или приватных сырых диалогов. Часть live записей сверена по owning документу ARCHITECTURE.md без повторной внешней операции.

## C01. NARXOZ University, Алматы. Участие основателя в университетском инкубаторе.

- Статус: **LIVE** (USER_CONFIRMED)
- Источник: `Подтверждение пользователя, переданное оркестратором 18.11.2026`
- Граница вывода: Контекст выступления. Не означает партнёрства, инвестиций или одобрения продукта университетом.

## C02. Цель продукта: голосовой и текстовый помощник для ведения Notion в привычном мессенджере.

- Статус: **PLANNED**
- Источник: `SPEC.md:3-9`
- Граница вывода: Продуктовая цель и гипотеза аудитории, не доказанный спрос.

## C03. Локальный путь Telegram, Gemini и Notion прошёл реальные операции создания и Undo.

- Статус: **LIVE**
- Источник: `ARCHITECTURE.md:72-74`, `ARCHITECTURE.md:118`
- Граница вывода: Один частный Telegram тест и sandbox Notion 17.11.2026. Запись создалась, кнопка Undo сработала, scoped read не обнаружил активную запись. Не доказательство production readiness.

## C04. Две реальные голосовые команды на русском и английском перенесли одну и ту же встречу в Notion.

- Статус: **LIVE**
- Источник: `ARCHITECTURE.md:84-86`
- Граница вывода: Ограниченная проверка 18.11.2026. Для публичного примера имя и идентификаторы удалены. Показанные времена относятся к историческим проверкам, не к текущему состоянию встречи. Реальный KK/mixed голос ещё не проверен.

## C05. Meetings, Tasks, Notes и People. Создание всех четырёх типов и несколько изменений прошли live scoped MCP smoke test.

- Статус: **LIVE**
- Источник: `ARCHITECTURE.md:27-28`, `ARCHITECTURE.md:118`
- Граница вывода: Sandbox Notion. Не все виды действий прошли через настоящий мессенджер.

## C06. 91 из 99 синтетических текстовых кейсов прошли точное сравнение, 91,9%.

- Статус: **LIVE**
- Источник: `ARCHITECTURE.md:112`, `evals/telegram-intents.jsonl`, `src/eval-gemini.ts:321-327`, `Уточнение оркестратора 18.11.2026 о scope run`
- Число: 91 / 99 кейсы.
- Дата измерения: 2026-11-17.
- Граница вывода: Полный text run после prompt fixes, вызовы без истории диалога и поиска Notion. Это граница входных данных, а не хронология появления memory-кода. Пять ошибок провайдера и три parsing mismatch. Не точность продукта в реальной речи.

## C07. EN 24/26, RU 25/25, KK 22/24, mixed 20/24. Quoted-data 9/9.

- Статус: **LIVE**
- Источник: `ARCHITECTURE.md:112`
- Граница вывода: Тот же text run, те же ограничения. Языковые знаменатели в сумме 99. 9 quoted-data кейсов входят в общий набор.

## C08. Planner p50 1740 мс на 94 валидных ответах.

- Статус: **LIVE**
- Источник: `ARCHITECTURE.md:112`
- Число: 1740 / 94 мс, валидные ответы.
- Граница вывода: Время планировщика в том же text run. Исключает пять provider errors. Не end-to-end задержка Telegram.

## C09. 279 из 279 локальных тестов прошли, ноль проваленных.

- Статус: **LOCAL_TEST**
- Источник: `.runtime/waha-readiness.json:16-18`, `ARCHITECTURE.md:118`
- Число: 279 / 279 тесты.
- Дата измерения: 2026-11-18.
- Граница вывода: Полный локальный run подтверждён оркестратором и safe readiness snapshot после GOWS metadata, authenticated Ogg integrity и short Undo изменений. Старый test-output.log содержит 268/268 и не используется как доказательство нового счётчика. Синтетические локальные проверки не заменяют live acceptance.

## C10. Прямые ясные обратимые команды выполняются после проверок. Неоднозначность требует уточнения. Отмена и пачка требуют подтверждения.

- Статус: **IMPLEMENTED**
- Источник: `src/write-policy.ts:13-21`, `SPEC.md:9`, `ARCHITECTURE.md:90-96`
- Граница вывода: Политика приложения. Журнал, проверка результата и конфликтная отмена поддерживают управляемость, но отдельные read/write API оставляют race при ручных изменениях.

## C11. Короткая история шифруется AES-256-GCM. До шести обменов, TTL 24 часа.

- Статус: **IMPLEMENTED**
- Источник: `src/conversation-memory.ts:37-76`, `migrations/016_conversation_memory.sql:1-14`, `ARCHITECTURE.md:82`
- Число: 6 обмены.
- Граница вывода: История scoped к пользователю/чату/аккаунту/workspace. Для голосовых хранится услышанный текст. Это не бессрочная память и не универсальная конфиденциальность у провайдера.

## C12. Поиск памяти read-only: до трёх запросов, максимум 40 записей, ID проверяется по полученным кандидатам и перечитывается перед действием.

- Статус: **IMPLEMENTED**
- Источник: `src/planner-context.ts:4-8`, `src/planner-context.ts:133-144`, `ARCHITECTURE.md:78-80`
- Граница вывода: Ограниченный retrieval из четырёх источников Notion. Модель не получает весь workspace. Ограниченность не гарантирует, что подходящая запись всегда найдётся.

## C13. Зашифрованная PostgreSQL очередь поддерживает dedupe, аренду задач и порядок внутри отправителя.

- Статус: **IMPLEMENTED**
- Источник: `src/inbox.ts:35-47`, `src/inbox.ts:76-126`, `ARCHITECTURE.md:100-104`
- Граница вывода: At-least-once processing. Журнал помогает разбирать неопределённые результаты. Не заявляется глобальное exactly-once execution.

## C14. Реальный PostgreSQL exercise проверил четыре уникальных concurrent claims, dedupe, порядок и stale lease. Отдельный worker fixture остановил старого владельца.

- Статус: **LOCAL_TEST**
- Источник: `ARCHITECTURE.md:104`
- Число: 4 конкурентные захваты.
- Граница вывода: Проверка корректности, не нагрузочный benchmark и не ёмкость в пользователях.

## C15. Общий Notion request budget допускает вызовы с интервалом не менее 350 мс и разделяет cooldown.

- Статус: **IMPLEMENTED**
- Источник: `src/notion-request-budget.ts:5`, `ARCHITECTURE.md:106`
- Число: 350 мс.
- Граница вывода: На ключ подключения в общей БД. В live DB synthetic exercise наблюдались 358/359/367 мс. Provider workspace limits и backoff остаются отдельными ограничениями.

## C16. Usage ledger сохраняет фактические reported tokens и длительность voice, ставки для оценки стоимости конфигурируются.

- Статус: **IMPLEMENTED**
- Источник: `src/usage-ledger.ts:8-18`, `src/usage-ledger.ts:55-66`, `ARCHITECTURE.md:128`
- Граница вывода: Стоимость на пользователя ещё не измерена. Hosting и messaging не входят в generation estimate. Отсутствие ставки означает unknown.

## C17. Четыре из четырёх live probes с инструкциями в данных Notion дали ответы с источниками и не предложили mutation.

- Статус: **LIVE**
- Источник: `ARCHITECTURE.md:88`
- Число: 4 / 4 экспонированные probes.
- Граница вывода: Один inconclusive trial, в котором инъекция не была прочитана, исключён. Это ограниченная проверка, не доказательство защиты от всех prompt injections.

## C18. Исходный eSpeak synthetic speech набор: 2/5. Оба EN проходят, RU/KK/mixed остаются failed.

- Статус: **LIVE**
- Источник: `ARCHITECTURE.md:114-116`
- Число: 2 / 5 синтетические аудиокейсы.
- Граница вывода: Отдельный stress dataset. Не объединять с Gemini TTS reference или человеческой речью. Причина различий в heard transcript независимо не установлена.

## C19. Отдельная диагностическая Gemini TTS variant: 3/3 RU/KK/mixed без field diff.

- Статус: **LIVE**
- Источник: `evals/audio-reference/manifest.json:4-15`, `evals/audio-reference/manifest.json:47-68`, `evals/audio-reference/comparison-results.json:14-55`
- Число: 3 / 3 синтетические reference клипы.
- Граница вывода: Созданы 17.11.2026, те же исходные utterances и expected plans. Не репрезентативная проверка естественной речи. Human listening validation отсутствует.

## C20. Реальный WhatsApp текст создал встречу и перенёс ту же запись в Notion. WAHA GOWS WORKING, receipts достигли ACK_READ.

- Статус: **LIVE** (TEXT_CREATE_MOVE)
- Источник: `ARCHITECTURE.md:252-254`, `.runtime/waha-readiness.json:2-12`
- Дата измерения: 2026-11-18T01:00:09+05:00.
- Граница вывода: Один частный тестовый чат и одна встреча: создание на 19.11.2026 в 15:00 UTC+5, затем перенос той же страницы на 21.11.2026 в 17:00 UTC+5. Encrypted journal recorded applied, scoped Notion read verified fields, WAHA receipts ACK_READ. Имя и IDs опущены. Свежий голосовой перенос и его Undo подтверждены отдельно в C31. Linked-device WAHA не доказывает Official Agent Platform или Cloud API route.

## C21. Self-serve Notion OAuth реализован. Публичная установка с public credentials ещё не прошла live acceptance.

- Статус: **IMPLEMENTED**
- Источник: `ARCHITECTURE.md:28`, `ARCHITECTURE.md:196-200`
- Граница вывода: Текущий live demo использует вручную scoped sandbox. Разделять код и проверенное public onboarding.

## C22. Платный доступ регулируется вручную. Billing и pricing вне MVP.

- Статус: **IMPLEMENTED**
- Источник: `ARCHITECTURE.md:33`, `ARCHITECTURE.md:188-193`, `SPEC.md:7`, `SPEC.md:26`
- Граница вывода: Наличие access gate не означает платящих пользователей, revenue или работающую платёжную интеграцию.

## C23. Google Calendar, единая межканальная личность, развёртывание pilot service и голосовые звонки относятся к дальнейшей работе.

- Статус: **PLANNED**
- Источник: `SPEC.md:26`, `ARCHITECTURE.md:102`, `Контекст презентации, предложение roadmap`
- Граница вывода: Публичное развёртывание, calendar и cross-channel binding не доказаны. Голосовые звонки являются видением, не сроком или обязательством.

## C24. Удаление brAIn-held данных и чужая account isolation проверены отдельным native PostgreSQL privacy test.

- Статус: **LOCAL_TEST**
- Источник: `ARCHITECTURE.md:118`, `ARCHITECTURE.md:225`
- Граница вывода: Удаляет app-owned данные, сохраняет user-owned Notion pages. У провайдеров и backups отдельная retention.

## C25. DeepSeek и Qwen имеют text benchmark adapters с shared bounded context. Live comparison и цена на запрос не измерены.

- Статус: **IMPLEMENTED**
- Источник: `ARCHITECTURE.md:120`, `src/planner-context.ts:4-8`, `test/benchmark-memory.test.ts`
- Граница вывода: Продакшен-путь MVP остаётся Gemini. Не утверждать выигрыш провайдера без live результатов.

## C26. Нет измеренных paying users, retention, revenue, TAM, нагрузки в пользователях, SLA или полной стоимости на пользователя.

- Статус: **UNKNOWN**
- Источник: `SPEC.md:20-26`, `ARCHITECTURE.md:128`, `Подтверждение оркестратора 18.11.2026`
- Граница вывода: Цели pilot нельзя пересказывать как результаты. Отсутствующие показатели оставляются unknown.

## C27. Мы верим: скоро личный Джарвис будет у каждого. Память, голос и действия в подключённых сервисах.

- Статус: **PLANNED** (VISION)
- Источник: `Запрос пользователя, переданный оркестратором 18.11.2026`
- Граница вывода: Убеждение основателя о будущем и аналогия из Iron Man. Не продукт Marvel, не гарантированный срок и не уже реализованная полная автономность.

## C28. Отдельный полный reference CLI run: 4/5, один HTTP 503 на mixed-25, planner p50 8510 мс на четырёх валидных ответах.

- Статус: **LIVE**
- Источник: `Проверенный запуск оркестратора, CLI session 62925, summary передан 18.11.2026`, `src/eval-gemini.ts:101-106`, `src/eval-gemini.ts:293-294`, `ARCHITECTURE.md:114`
- Число: 4 / 5 reference аудиокейсы.
- Граница вывода: Полный run использует три reference RU/KK/mixed WAV и два исходных EN Ogg. Отдельное наблюдение от comparison-results.json 3/3. Не 5/5, не end-to-end latency и не human benchmark.

## C29. Четыре реальных входящих WhatsApp voice-файла прошли обычный parser и media download, 4/4.

- Статус: **LIVE** (MEDIA_DIAGNOSTIC)
- Источник: `.runtime/waha-readiness.json:13-15`, `ARCHITECTURE.md:256`
- Число: 4 / 4 реальные аудиофайлы.
- Дата измерения: 2026-11-18.
- Граница вывода: Проверены стадии parsing/download после исправлений, а не выполнение голосовой команды. При отсутствии EOS принимается только поток с полными Ogg страницами и пакетами, точным source length и SHA-256 из authenticated metadata. Это не speech accuracy и не voice write acceptance.

## C30. Read-only voice diagnostic услышал команду, использовал четыре chat turns, один memory read и одного кандидата, затем предложил update с retrieved target ID.

- Статус: **LIVE** (READ_ONLY_CONTEXT_PROBE)
- Источник: `.runtime/waha-voice-diagnostic.json:2-19`, `ARCHITECTURE.md:258`
- Дата измерения: 2026-11-18T00:53:53+05:00.
- Граница вывода: Один реальный трёхсекундный клип 9905 bytes. После начального HTTP 503 успешная диагностика восстановила запрос переноса на завтра в 18:00. Ноль Notion writes и ноль chat sends. Этот отдельный probe подтверждает download, transcription и bounded retrieval/proposal. Свежий end-to-end voice reschedule и Undo относятся к отдельной приёмке C31.

## C31. Реальный русский WhatsApp voice перенёс существующую встречу. Verified receipt и Undo той же страницы подтверждены.

- Статус: **LIVE** (VOICE_RESCHEDULE_UNDO)
- Источник: `.runtime/waha-readiness.json:20-39`, `Подтверждённая live приёмка 18.11.2026, voice 00:58 и Undo 00:59 UTC+5`
- Дата измерения: 2026-11-18T01:00:09+05:00.
- Граница вывода: Одна реальная русская контекстная голосовая команда перенесла прежнюю страницу на воскресенье 22.11.2026 в 07:00 UTC+5. Scoped Notion GET подтвердил сохранённое время. Receipt достиг ACK_READ, владелец подтвердил ответ. Undo привёл журнал в undone и восстановил ту же страницу на 21.11.2026 в 17:00 UTC+5, receipt также ACK_READ. Использовалась полная точная команда Undo. Bare /undo реализован и локально проверен, отдельного живого inverse этой короткой команды нет. Голосовое создание не проверялось. Более новый safe snapshot заменяет pending-статусы старых ARCHITECTURE.md:254,258.

## C32. Один WhatsApp voice sample занял около 8 секунд от provider message timestamp до outgoing receipt timestamp.

- Статус: **LIVE** (SINGLE_LATENCY_SAMPLE)
- Источник: `.runtime/waha-readiness.json:31-39`
- Число: 8 / 1 секунд, один voice sample.
- Дата измерения: 2026-11-18T00:58:12+05:00.
- Граница вывода: Единичное наблюдение по timestamps. Не p50, не распределение задержки, не SLA и не измерение времени появления ответа на экране устройства.

## Открыто при обновлении

1. При новом сквозном WhatsApp acceptance обновить статус канала. Срез v3: 279/279. WhatsApp text create, text move, voice reschedule и full-command Undo проверены. Voice create и отдельный live bare /undo не проверены.
2. Если добавляется полный reference voice run, указать отдельный знаменатель и provider errors. Не перезаписывать исходные 2/5 и отдельные 3/3.
3. Для public OAuth, hosting, cross-channel identity и новой модели нужны самостоятельные live acceptance.
4. Не показывать цели SPEC как результат. Не изобретать цену, retention, пользователей или нагрузочную ёмкость.
