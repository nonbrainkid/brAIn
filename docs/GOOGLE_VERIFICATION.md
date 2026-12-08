# Проверка Google-приложения brAIn (OAuth verification)

> ЧЕРНОВИК для владельца. Страницы `public/legal/*.html` тоже черновики и не прошли юридическую проверку. Это не юридическая консультация.

Зачем: пока приложение в режиме **Testing**, подключить Google могут только до 100 вручную добавленных тестовых пользователей, а доступ и refresh-токены **живут 7 дней** (поэтому в [TODO](TODO.md) стоит «переподключить Google 13 декабря»). После публикации и проверки (**In production + Verified**) подключиться может любой, токены не истекают через 7 дней, исчезает предупреждение «приложение не проверено».

Источники (проверены 2026-12-07):
- Testing vs Production: https://support.google.com/cloud/answer/15549945
- Требования к проверке чувствительных областей: https://developers.google.com/identity/protocols/oauth2/production-readiness/sensitive-scope-verification
- Ограниченные (restricted) области и оценка безопасности CASA: https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification
- Каталог областей: https://developers.google.com/identity/protocols/oauth2/scopes
- Политика данных (Limited Use): https://developers.google.com/terms/api-services-user-data-policy
- Drive-области и их категории: https://developers.google.com/workspace/drive/api/guides/api-specific-auth

## 1. Какие области запрашивает код

Из `src/google-oauth.ts` (`GOOGLE_SCOPES` + необязательная `GOOGLE_OPTIONAL_SCOPES`), других нет:

| Область | Что даёт | Класс | Основание |
|---|---|---|---|
| `.../auth/calendar.events.owned` | создание/изменение/удаление событий в календарях, которыми владеет пользователь | **Sensitive** (ожидаемо) | Google не печатает класс в таблицах Calendar; подтвердите в Cloud Console (Data Access, значок рядом с областью). Узкая область, не `calendar` |
| `.../auth/tasks` | создание/изменение/удаление задач | **Sensitive** (ожидаемо) | то же: класс видно в консоли при добавлении области |
| `.../auth/drive.file` | только файлы, созданные приложением (Docs для заметок) | **Non-sensitive (recommended)** | Google явно: drive.file non-sensitive |
| `.../auth/calendar.freebusy` (необязательная, с 051) | только «занят/свободен» по календарям других людей (freebusy.query), без названий и участников событий | **Sensitive** (ожидаемо) | Google не печатает класс в таблице; подтвердите значок в Cloud Console. Самая узкая область, которой разрешён freebusy.query (допустимы также `calendar.readonly`, `calendar`, `calendar.events.freebusy`; нужна не больше этой) |
| `.../auth/gmail.send` (необязательная, с 052, `GMAIL_SEND_ENABLED`) | только отправка письма от имени пользователя (messages.send); читать почту нельзя | **Sensitive** (таблица Google Gmail scopes, «Sensitive») | Самая узкая область для отправки. Не входит в обычный запрос: просится отдельно, инкрементально (`include_granted_scopes`), когда пользователь первый раз просит отправить письмо (`/google-gmail`) |
| `.../auth/userinfo.email` (с 052, вместе с `gmail.send`) | собственный адрес пользователя для Reply-To и превью письма | **Non-sensitive** | Без неё письмо всё равно уходит, просто без явного Reply-To |
| `.../auth/gmail.readonly` (только при `GMAIL_READ_REPLIES_ENABLED=true`, **по умолчанию выключено**) | чтение ветки отправленного письма, чтобы подтянуть ответ исполнителя | **Restricted** (таблица Google: «Restricted») | Требует проверки + CASA. Для MVP не нужна: ответ пользователь пересылает в чат сам. Не добавляйте её на страницу Data Access, пока не решили проходить CASA |

Область `calendar.freebusy` запрашивается вместе с остальными (`include_granted_scopes=true`), но **не обязательна**: старые подключения без неё работают, а функция «свободное время коллег» просит переподключить Google (`/google-reconnect`) с объяснением причины. Добавление этой области = дополнительная область в той же проверке: добавьте её на странице Data Access до подачи и вставьте обоснование ниже.

Честная оговорка: страницы документации Google для Calendar и Tasks в таблицах областей **не показывают класс**; по практике и по тому, что они дают запись в данные пользователя, они считаются sensitive. Окончательный ответ даёт Cloud Console, когда вы добавите области на странице Data Access / «Доступ к данным». Проверьте это на шаге 5.

Что это значит:
- **Sensitive**: нужна проверка (бренд + домен + политика + видео + обоснование), срок до ~10 дней по документации Google. **Оценка безопасности CASA не нужна.**
- **Restricted** (например, чтение Gmail `gmail.readonly`/`gmail.modify`, полный `drive`): проверка + **независимая оценка безопасности CASA у утверждённого Google оценщика**, повторяется минимум раз в 12 месяцев (платно, недели работы). Это важно для будущей функции «переписка с подрядчиками по email» из [TODO](TODO.md) §3: она потребует restricted-области, поэтому **добавляйте Gmail отдельным этапом и не запрашивайте её сейчас**. Иначе вся текущая проверка станет проверкой restricted-приложения. Поэтому реализовано так (миграция 052, `GMAIL_SEND_ENABLED=false` по умолчанию): отправка идёт через `gmail.send` (sensitive, без чтения), ответы исполнителей пользователь пересылает в чат сам. Чтение ответов из Gmail (`gmail.readonly`, restricted) спрятано за `GMAIL_READ_REPLIES_ENABLED=false` и **требует CASA**: включать только после неё. Классы областей по таблице https://developers.google.com/workspace/gmail/api/auth/scopes (проверено 2026-12-08): gmail.send Sensitive; gmail.readonly, gmail.metadata, gmail.modify, gmail.compose, mail.google.com Restricted. Метод отправки: https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/send (годится любая из mail.google.com, gmail.modify, gmail.compose, gmail.send), ветки: https://developers.google.com/workspace/gmail/api/guides/threads.

Важно: если вы включите `gmail.send` в проверку, добавьте его на странице Data Access и в видео покажите «отправка письма после нажатия кнопки». Если подаёте заявку без Gmail, оставьте `GMAIL_SEND_ENABLED=false` и не добавляйте область в консоль: код её тогда не запрашивает. Обновите `public/legal/privacy.html`: письма исполнителям отправляются только после нажатия «Отправить», текст писем и адреса хранятся зашифрованными до 30 дней, ответы исполнителей обрабатываются как данные.
- Добавление новой области позже = новая проверка, поэтому не просите «на вырост».

## 2. Чеклист (по порядку)

1. [ ] **Свой домен** (не `*.github.io`, не бесплатный поддомен чужого сервиса), напр. `brain-app.example`. Тот же, что в [DEPLOY.md](DEPLOY.md).
2. [ ] **Search Console**: https://search.google.com/search-console, добавьте домен, подтвердите владение DNS TXT-записью. Подтверждать должен **Owner/Editor проекта Cloud**, тем же Google-аккаунтом.
3. [ ] **Сервер запущен** по [DEPLOY.md](DEPLOY.md), HTTPS работает.
4. [ ] **Публичные страницы** на вашем домене (не за логином):
   - Главная `https://ДОМЕН/` (файл `public/legal/index.html`): что такое brAIn.
   - `https://ДОМЕН/privacy` (`public/legal/privacy.html`) и `https://ДОМЕН/terms` (`public/legal/terms.html`).
   - Замените все `{{...}}` (см. ниже), уберите метки DRAFT только после проверки юристом. Политика должна соответствовать реальному поведению: Google сверяет.
   - Сейчас Caddy (`deploy/Caddyfile.prod`) раздаёт эти файлы статикой из `/srv/legal`. Если другой агент добавит маршруты `/privacy`, `/terms` в приложение, оставьте что-то одно.
   Подстановка плейсхолдеров на сервере, например: `sed -i 's/{{CONTACT_EMAIL}}/me@example.com/g; s/{{OPERATOR_NAME}}/Имя/g; s/{{DOMAIN}}/example.com/g' public/legal/*.html` (остальные плейсхолдеры: `grep -o '{{[A-Z_]*}}' public/legal/*.html | sort -u`).
5. [ ] **Google Auth Platform** (console.cloud.google.com → APIs & Services → OAuth consent screen / Google Auth Platform):
   - Branding: App name `brAIn`, User support email, логотип 120x120 (по желанию, но тогда проверка бренда), App home page `https://ДОМЕН/`, Privacy policy `https://ДОМЕН/privacy`, Terms `https://ДОМЕН/terms`, **Authorized domains**: `ДОМЕН`, Developer contact email.
   - Audience: User type External.
   - Data Access: добавьте ровно три области из таблицы выше и **посмотрите их класс** в консоли (запишите здесь: calendar.events.owned = ___, tasks = ___, drive.file = ___).
   - Включены API: Calendar, Tasks, Drive, Docs.
   - Client (Web): redirect URI `https://ДОМЕН/oauth/google/callback`.
6. [ ] **Видео** (раздел 4) загрузить на YouTube как **Unlisted**.
7. [ ] **Verification Center** → Submit for verification: ссылка на видео, текст обоснования по каждой области (раздел 3), пояснение, как протестировать (если просят: тестовый аккаунт и бот).
8. [ ] **Publish app** (перевести в In production). До одобрения неподтверждённое приложение с sensitive-областями ограничено 100 новыми пользователями за всё время проекта (лимит не сбрасывается), поэтому не публикуйте, пока не готовы к проверке, и не раздавайте ссылку широко.
9. [ ] Отвечайте на письма Trust & Safety в течение нескольких дней, следите за почтой developer contact.

## 3. Обоснование областей (готовый текст, English)

**calendar.events.owned**
> brAIn is a Telegram assistant. When the user dictates or types a meeting or deadline, brAIn creates the event in the user's own Google Calendar, and later moves, renames or cancels it when the user asks. We need to create, update and delete events, so a read-only scope is insufficient. We use `calendar.events.owned` instead of `calendar` or `calendar.events` because brAIn never needs access to calendars the user does not own, calendar settings, or sharing (ACLs). Events are only changed in response to an explicit user request in the chat, and the user is shown what was changed.

**calendar.freebusy**
> When the user plans a meeting with colleagues and gives their Google e-mail addresses, brAIn asks the Google Calendar FreeBusy API (`freebusy.query`) whether those colleagues are busy or free in the requested time window, and proposes only times that are free for everyone. We need only "busy/free" intervals: we use `calendar.freebusy` instead of `calendar.readonly` or `calendar` because brAIn never needs event titles, descriptions, attendees, or calendar settings of other people. The returned intervals are used in memory to build one proposal and are not stored. People whose free/busy is not shared simply stay on the existing link-based flow. The scope is optional: users who do not grant it keep every other feature, and brAIn explains why it asks them to reconnect. The lookup runs only on an explicit user request in the chat and is rate limited per user.

**gmail.send** (optional; only when the user asks to email a supplier)
> brAIn helps users organise events. When the user asks brAIn to request a quote from a supplier, brAIn prepares an email draft and shows the full recipient, subject and body in Telegram. Only after the user taps "Send" does brAIn call Gmail `users.messages.send` to send that one message from the user's own account. We need `gmail.send` because it is the narrowest scope that can send mail: it cannot read, list, modify or delete any message, so no broader scope (`gmail.compose`, `gmail.modify`, `gmail.readonly`) is requested. The recipient address is always typed by the user, never taken from incoming mail. The scope is requested incrementally, only at the moment the user first asks to send an email; users who never use this feature are never asked for it. Sending is limited to 20 messages per user per day. brAIn does not read the user's mailbox: supplier replies reach brAIn only when the user forwards or pastes them into the chat.

**userinfo.email**
> Used together with gmail.send only to learn the user's own email address, so that the Reply-To header and the draft preview show the right address. Nothing else from the user's profile is read.

**tasks**
> brAIn lets the user turn notes and voice messages into to-do items. It creates tasks in the user's Google Tasks, lists them when asked, edits due dates and titles, and marks them complete or deletes them on request. Write access is required; there is no narrower Tasks scope that permits creating and completing tasks. Tasks are changed only on explicit user commands.

**drive.file**
> brAIn can save a user's note as a Google Doc. It creates the document itself and afterwards updates only documents it created. `drive.file` limits access to files created by (or explicitly opened with) the app, so brAIn cannot see any other file in the user's Drive. No broader Drive scope is requested.

**Limited Use statement (one paragraph for the form)**
> brAIn's use and transfer to any other app of information received from Google APIs adheres to the Google API Services User Data Policy, including the Limited Use requirements. Google user data is used only to provide user-facing features. It is not sold, not used for advertising, not used to train generalized AI models, and is read by humans only with user consent, for security, or as required by law. OAuth tokens are stored encrypted. Users can disconnect Google at any time and request deletion.

Внимание про ИИ: в коде есть `GOOGLE_WORKSPACE_AI_GROUNDING` (по умолчанию false). Данные Google отправляются в Gemini только если это нужно функции; убедитесь, что политика конфиденциальности и этот текст правдиво описывают, что именно уходит в модель, и что Gemini API используется по условиям без обучения на ваших данных (проверьте условия платного/Cloud API).

## 4. Сценарий демо-видео (~2 минуты, на английском: титры или голос)

Требования Google: на видео виден процесс согласия, название приложения на экране согласия, **client ID в адресной строке**, и работа каждой области.
1. (0:00) Браузер на `https://ДОМЕН/`: «This is brAIn, a Telegram assistant.» Покажите ссылку на privacy.
2. (0:15) В Telegram бот: команда подключения Google. Откройте ссылку, покажите адресную строку `accounts.google.com/...client_id=...` (увеличьте/остановите кадр).
3. (0:30) Экран согласия: название brAIn, список из трёх разрешений. Нажмите Allow. Возврат в бот: «Google connected».
4. (0:50) **Calendar**: напишите «Meeting with Anna tomorrow at 15:00». Откройте Google Calendar, событие появилось. Затем «Move it to 16:00»: обновилось.
5. (1:10) **Tasks**: «Add a task: send the report by Friday». Откройте Google Tasks: задача есть. «Mark it done»: выполнена.
6. (1:30) **drive.file**: «Save this note to a Doc» (если функция включена). Откройте Google Docs: документ создан приложением. Скажите, что остальные файлы Drive недоступны.
7. (1:45) Отключение: команда отключить Google в боте и показ `myaccount.google.com/permissions`, где brAIn исчез. Закрытие кадром политики конфиденциальности.
Советы: запись экрана 1080p, без личных данных на экране (тестовый аккаунт), интерфейс Google на английском.

## 5. Сроки (ориентир)

| Этап | Время |
|---|---|
| Домен + DNS + сервер | 1-2 дня (если уже есть, часы) |
| Search Console + брендинг | минуты-часы, проверка бренда обычно автоматическая |
| Проверка sensitive-областей | по документации Google до ~10 дней, на практике с вопросами 1-4 недели |
| Если добавить restricted (чтение Gmail, `GMAIL_READ_REPLIES_ENABLED`) | + CASA: недели и платный оценщик, повтор раз в год |

Не успеваете к Demo Day (14 декабря): оставайтесь в Testing, добавьте демонстрантов в тестовые пользователи, **переподключите Google 13 декабря**.

## 6. Что остаётся в режиме Testing до одобрения
- До 100 тестовых пользователей (вручную в консоли), предупреждение «Google hasn't verified this app» на экране согласия.
- Токены истекают через 7 дней: нужен повторный Connect Google в боте.
- Любое изменение списка областей после подачи = новая проверка.

## 7. Что нужно подставить в страницах

`{{OPERATOR_NAME}}`, `{{CONTACT_EMAIL}}`, `{{DOMAIN}}`, `{{EFFECTIVE_DATE}}`, `{{HOSTING_PROVIDER}}`, `{{HOSTING_COUNTRY}}`, `{{CALL_PROVIDER}}`, `{{BACKUP_RETENTION_DAYS}}`, `{{INACTIVITY_MONTHS}}`, `{{DELETION_DAYS}}`, `{{MIN_AGE}}`, `{{REFUND_TERMS}}`, `{{LIABILITY_CAP}}`, `{{GOVERNING_LAW}}`. Не выдумывайте реквизиты: если не знаете, удалите пункт. Если какой-то функции нет (звонки, оплата), удалите соответствующие строки: политика должна описывать только то, что реально есть.
