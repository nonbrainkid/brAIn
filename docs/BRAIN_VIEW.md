# Brain view

Status: 14 December 2026. Stage A is built behind `BRAIN_VIEW_ENABLED` (default off). Stage B, the brain map Mini App, is built behind `BRAIN_WEBAPP_ENABLED` (default off, needs stage A on). Neither is deployed, and neither needs a migration.

## Goal

The second brain gets a visible structure the owner can browse in the chat: folders, tags and the connections between notes. Stage B draws the same structure as a graph in a Telegram Mini App. Both stages read one shared model.

## Stage A: what it does

- **Folders.** A note can be in one folder (optional, absent means «Без папки» / "No folder").
  - A folder name follows the tag rules: letters, digits, single spaces or hyphens between them. It can be up to 60 characters.
  - The owner creates folders. Use «📁 Папка» on a note page, then pick a folder, «Без папки» or «➕ Новая папка». «➕ Новая папка» asks for the name with a ForceReply prompt.
  - A folder exists while at least one note is in it.
  - Names are compared case-insensitively, and `ё` and `е` count as the same letter. «учеба» joins an existing «Учёба».
- **Filing at capture.** With the flag on, the note editor (the existing Gemini call in `src/second-brain-gemini.ts`) sees the owner's existing folder names next to the note.
  - It may return one of them. `groundedNoteFolder` keeps the answer only when it matches an existing folder, in the owner's spelling.
  - The editor can never create a folder.
  - Verbatim notes and owners without folders send exactly the request they sent before.
- **Read model** (`src/brain-view.ts`). For one owner, the snapshot holds:
  - folders and tags with counts, and the number of notes in no folder;
  - the newest 500 open notes (id, title, folder, tags, date, a one-line snippet);
  - explicit links (`/note_link`) between those notes;
  - "shared tag" relations.
  - `truncated` says the owner has more open notes than the snapshot holds. `relationsTruncated` says the shared-tag pairs were capped.
- **In-chat pages** (`src/brain-pages.ts`). `/brain` opens an overview in the private chat. Every button edits that message in place.
  - **Overview:** totals, folders (one button each, with count), top tags and the 5 newest notes.
  - **Folder and tag pages:** 8 notes per page, with ◀ / ▶ and a way back to the overview. "All folders" and "All tags" pages appear when the overview cannot show them all.
  - **Note page:** title, folder, tags and a body snippet. Below that:
    - outgoing and incoming links, plus up to 3 notes that share its tags;
    - buttons to open linked notes, «📄 Открыть целиком» (the existing full note card), «📁 Папка», back to its folder, and the overview.
    - Related notes come from shared tags only. A semantic match would cost an embedding call on every tap, so stage A leaves it out.
  - **Move menu:** the owner's folders (the current one marked ✓), «Без папки» and «➕ Новая папка».
- **Rendering.**
  - Pages go out as Bot API rich messages (`sendRichMessage`, and `editMessageText` with `rich_message`).
  - If Telegram refuses to edit a page with 400/404 (the message is too old, deleted, or not the bot's), the page goes out as a new rich message. Rich pages stay on.
  - Rich pages turn off for the rest of the process only when `sendRichMessage` itself is refused with 400/404, or when an edit's error says rich messages are not supported. The page then goes out as plain text with an inline keyboard.
  - The plain page is complete on its own.
  - Copy is in Russian and English, following the reply language of the profile. Kazakh readers get the Russian page, like most note screens.

## Design decisions

### Folders live in the sealed note payload

- The folder is a field of the AES-256-GCM sealed payload. It is not a column, a table or a search key.
  - A database dump, a backup or a curious operator sees no folder names, just as with titles, bodies and tags.
  - A plaintext `folders` table would leak the structure of someone's private life: «Терапия», «Долги», «Развод».
- There is no folder table, so a folder exists while a note is in it. The cost is that an empty folder disappears. That matches how tags already work, and it keeps `/delete_my_data` and note forgetting complete without new tables to scrub.
- Filing is not a content edit. `setFolder` keeps `lastEditedAt`, so the search index, semantic vector, Google Docs copy, Notion copy and export version stay valid. A move never triggers a resync.
  - It still uses the same owner lock, the open-note check and the optimistic `expectedEditedAt` check as `setTags`. A note whose text changed while the menu was open is not moved.
  - Two moves at the same time: the last one wins, which is harmless for filing.
- Export, Notion and Google Docs are unchanged: they copy only their own fields.

### Callback buttons carry an HMAC

Every button is `bw:<action>:<ref>:<mac>`, at most 63 bytes (Telegram allows 64).

- The MAC is a 12-byte HMAC-SHA256 under a key derived from the inbox key (HKDF, `brAIn brain view button v1`). It covers `[accountId, senderId, action, ref]`, the same pattern as the study planner buttons.
- A ref is a lowercase note id without hyphens, a page number, or a folder or tag ref. A folder or tag ref is 8 characters of a separate keyed hash of the owner and the name's comparison key.
  - The server maps a ref back to a name through the owner's own snapshot.
  - Names and note text never travel in callback data.
- A button that fails any check gets one short neutral answer: «Эта кнопка больше не действует.» This covers a bad shape, a bad MAC, another owner, a forwarded message, a group chat, a WhatsApp or voice channel, and a note that is gone.
  - Nothing is read before the MAC is verified.

### Which attack each check stops

| Check | Attack it stops |
| --- | --- |
| HMAC over `[account, sender, action, ref]` | **Forged `callback_data`.** A Telegram client can send any callback data with any button. Without the MAC, a user could type `bw:n:<someone's note id>` and try to open another user's note. They could also change `bw:n:` (open) into `bw:s:` (move) on a button they legitimately got. |
| The MAC includes the sender | **A shared or replayed button.** User B presses a button that user A forwarded or screenshotted: B's sender id gives a different MAC. |
| Every read and write uses the sender's own privacy subject | **A MAC bug or a leaked key.** The store looks only at the pressing user's notes. Another user's note id simply does not exist for them. This is defence in depth. |
| `bw` is in the ingress list of callbacks refused from forwarded messages | **A button inside a forwarded copy.** Pressing a button on a forwarded bot message never reaches the handler. |
| Private chat only (`chatId === senderId`, direct, Telegram) | **Note titles shown in a group.** A page with note titles can only be shown in the owner's private chat. |
| Folder and tag names are 8-character keyed refs; note text is never in a button | **Leaks through Telegram's servers, client logs or a screenshot of the raw button data.** Callback data is not encrypted for the bot. A plain hash of a name could be brute-forced from a word list. A keyed hash cannot. |
| Optimistic `expectedEditedAt` on a move | **A stale menu.** A move from a menu opened before the note was rewritten does not silently file the wrong version. |
| The model's folder must equal an existing folder (`groundedNoteFolder`) | **Prompt injection through the note text.** A note saying "put me in a folder named `/delete_my_data`" cannot create folders, rename them or choose a name outside the owner's own list. |
| Folder names: tag character rules, 60 characters, whitespace collapsed | **Hidden or misleading names.** Control characters, zero-width characters, emoji and command-like names (`/delete_my_data`) are refused. Line breaks and bidi tricks are refused too. |
| The «Новая папка» prompt is signed (HMAC over owner, chat, command, note) | **A forged prompt.** Text sent as a reply to a fake prompt is not turned into a folder change. |
| Pages are plain text, and the rich form uses plain-string blocks only (no `html`/`markdown`, `skip_entity_detection`) | **Markup injection.** A note titled `<a href=…>` or `[x](…)` stays text. It cannot become a link or formatting. |
| Lengths are bounded (500 notes, snippets, 4 000 characters per page, 8 notes per page, 1 000 relations) | **Resource exhaustion.** An owner with thousands of notes or one tag on every note gets a capped page and a capped relation list, never a quadratic blow-up. |
| Warnings never contain note content | **Leaks through logs.** A rich-page fallback logs one fixed sentence. |

## Flag

- `BRAIN_VIEW_ENABLED=true` (exactly `true`) turns it on. Anything else, including unset, means off.
- Off, brAIn behaves as before:
  - `/brain` and `/note_folder_<id>` are ordinary text, `/help` does not list them, and the capture request carries no folders.
  - A leftover `bw:` button gets the neutral "no longer available" answer, and the answer to a folder prompt gets "not available".
- No migration is needed; folders live in the existing sealed payload.

## Stage B: the brain map Mini App

### What it does

- The `/brain` overview gets a «🧠 Карта мозга» / "🧠 Brain map" button. It comes first, in plain and rich pages, and also for an empty brain. It is a `web_app` inline button, so Telegram opens the page inside the app with the owner's signed launch data.
- The page draws the owner's notes as a force graph on a canvas:
  - notes are nodes, coloured by folder (with a legend); the radius grows with the number of connections;
  - explicit links are solid accent lines; shared tags are faint dashed lines, with a toggle;
  - pan, pinch-zoom, wheel zoom and node drag; the layout cools down and stops when it settles.
- The top bar has search, folder chips and tag chips (filters), and a «Список» tab with a folders → notes tree.
- Tapping a note opens a bottom sheet: title, folder, tags (tap one to filter), the snippet, then the full body (loaded only now), then linked notes (tap one to focus it). Telegram's back button closes the sheet.
- Theme from Telegram's `themeParams`, with the brand colours as fallback (`#140C12` background, `#FF7AB6` accent). Safe areas are respected. Russian for `ru` and `kk` users, English otherwise.
- States: loading; empty («Пока нет заметок — отправь голосовое в чат»); expired or refused launch data («Открой карту заново из бота»); network error with a retry button.

### Architecture

```
Telegram app ── web_app button ──▶ GET  /app/brain            page (HTML), strict CSP, no inline code
                                    GET  /app/brain/app.js     the client (src/brain-webapp/client.ts, compiled)
                                    GET  /app/brain/app.css    the stylesheet
   Authorization: tma <initData> ─▶ POST /app/brain/api/snapshot   {} → summaries of up to 500 notes, links, shared tags
   Authorization: tma <initData> ─▶ POST /app/brain/api/note       {"id": "<uuid>"} → that note's full body
```

- The HTTP service (`src/http.ts`) registers the routes through `makeHttp({ brainWebApp })`. Without that option, none of the routes exist (404).
- The API is read-only. It reads through the same `SecondBrain` store and `loadBrainSnapshot` as stage A.
- The snapshot carries, per note, only the id, title, folder key, tag keys, date, a photo marker and a snippet of at most 160 characters. It also carries explicit links, shared-tag pairs, and folder and tag names with counts. It never carries a body.
- The full body comes only from the note endpoint: the requested id, looked up in the verified owner's own notes, open notes only.
- The client is vanilla TypeScript with no dependencies. The only external script is Telegram's `https://telegram.org/js/telegram-web-app.js`. Without it, the client reads `tgWebAppData` and `tgWebAppThemeParams` from `location.hash`.

### Auth flow

1. Telegram opens `https://<host>/app/brain` and hands the page `initData`: the launch parameters, signed by Telegram with the bot's token.
2. The client sends it on every API call in the header `Authorization: tma <initData>`. It is never put into a URL, a cookie or storage.
3. The server checks it exactly as [Telegram documents](https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app) (`src/brain-webapp-auth.ts`):
   - parse the query string and refuse any repeated field, and anything over 4 096 characters;
   - the data-check-string is every field except `hash`, as `key=value`, sorted by key, joined with `\n`;
   - `secret_key = HMAC_SHA256(key "WebAppData", message bot_token)`; the expected hash is `hex(HMAC_SHA256(key secret_key, message data_check_string))`;
   - compare it with `hash` (exactly 64 lowercase hex digits) using `timingSafeEqual`;
   - then `auth_date` must be at most 1 hour old and at most 5 minutes in the future;
   - `chat_type` must be absent, `sender` or `private`, and there must be no `chat` object (no group or channel launches);
   - `user.id` must be a positive integer, and the user must not be a bot.
4. The owner is `{ accountId: TELEGRAM_ACCOUNT_ID, senderId: String(user.id) }`. It maps to the same privacy subject the worker uses, and passes the same access check as the bot (subscription, `TELEGRAM_ACTIVE_USERS` or the Demo Day window). No access: 403 and no data.
5. Only then does the store read anything, and only that subject's notes.

### Which attack each check stops

| Check | Attack it stops |
| --- | --- |
| HMAC over the sorted launch data with a key derived from the bot token | **A forged user id.** Someone edits `user` in their own initData to another person's Telegram id, or builds initData from scratch. Without the bot token they cannot produce a matching hash, so the request gets 401. |
| `auth_date` at most 1 hour old, at most 5 minutes ahead | **Stolen or replayed initData.** A copy taken from a log, a screenshot or a shared device stops working within an hour. |
| Repeated fields refused | **Parser confusion.** `user=…&user=…` could be checked against one value and used with the other. |
| `chat_type` private/sender only, no `chat` | **A group launch.** A Mini App link opened inside a group never shows the notes. |
| initData only in the `Authorization` header | **Leaks through URLs.** Query strings end up in proxy logs, browser history and `Referer` headers; headers do not. |
| No cookies; a custom `Authorization` header; JSON bodies only (other types get 415); no CORS headers | **CSRF from another origin.** A hostile page cannot attach the owner's credentials (there are none to attach), cannot send the custom header without a preflight, and the preflight finds no route. |
| CSP `default-src 'none'; script-src 'self' https://telegram.org; … frame-ancestors https://web.telegram.org`; no inline scripts or styles | **XSS and clickjacking.** Even if markup slipped into the page, an injected inline script or style would not run, and nothing could be sent to another host (`connect-src 'self'`). Only Telegram Web may frame the page. |
| Titles, folders, tags and bodies are written with `textContent`, never `innerHTML` | **XSS via note titles.** A note titled `<img src=x onerror=…>` shows as text. A test checks the compiled client for `innerHTML` and similar sinks. |
| The note endpoint looks the id up in the verified owner's notes only | **Reading another owner's note by id.** Another person's id is simply not found (404), the same answer as a made-up id. |
| The snapshot has snippets only | **Over-sharing.** Full bodies leave the server only one at a time, on request. |
| Body at most 8 KB (Caddy: 16 KB), per-user 30 requests a minute, 600 a minute for everyone together (checked before the HMAC) | **Resource exhaustion.** Floods are refused before any decryption. |
| `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` on every answer, errors included | **Leaks through caches and sniffing.** No proxy or webview cache keeps a note. |
| Nothing logged but one fixed sentence on a server error | **Leaks through logs.** initData, titles and bodies never reach a log. |

### Flags

- `BRAIN_WEBAPP_ENABLED=true` (exactly `true`) together with `BRAIN_VIEW_ENABLED=true` turns the Mini App on. Anything else means off.
- `BRAIN_WEBAPP_URL` must then be `https://<host>/app/brain`: HTTPS, no credentials, no query, no fragment, at most 512 characters. Otherwise the HTTP service and the worker refuse to start.
- The HTTP service then needs `TELEGRAM_BOT_TOKEN` to verify launch data.
- Off: no `/app/brain` route (404) and no map button.

### Caddy

`deploy/Caddyfile` (pilot) and `deploy/Caddyfile.prod` route `/app/brain` and `/app/brain/*`, GET and POST only, with request bodies up to 16 KB, to `http:3000`. Every other path still gets 404. The production route does not import `api_csp`: the app sets the page's own CSP.

### BotFather

- The inline `web_app` button needs no BotFather setting: Telegram opens any HTTPS URL a bot puts in a `web_app` button.
- Optional, to open the map from the chat's menu button as well: BotFather → the bot → Bot Settings → Menu Button, URL `https://<host>/app/brain`, title «Карта мозга». The same auth applies.
- Optional, for a `t.me/<bot>/<app>` link: `/newapp`, the same URL. Launches from a group are refused by the `chat_type` check.

### Deploy (not executed)

1. Make sure `BRAIN_VIEW_ENABLED=true` is set and working.
2. Set `BRAIN_WEBAPP_ENABLED=true` and `BRAIN_WEBAPP_URL=https://<public host>/app/brain` for both the HTTP service and the worker (the same settings file).
3. Build and ship a release that contains `dist/src/brain-webapp/client.js` (the Dockerfile copies `dist/src`) and the updated Caddyfile.
4. Restart the HTTP service, the worker and Caddy.
5. Check: `GET https://<host>/app/brain` answers 200 with the CSP above; `POST /app/brain/api/snapshot` without a header answers 401.
6. In the private chat, send `/brain` and tap «🧠 Карта мозга».
7. To turn it off: set `BRAIN_WEBAPP_ENABLED=false` and restart both services.

### Local preview

`npm run build && node scripts/preview-brain-webapp.mjs` serves the page at `http://127.0.0.1:5178/app/brain` with 60 fictitious notes in 5 folders, and prints the URL to open.

- It has no authentication, so it refuses any address other than 127.0.0.1, and it throws if imported.
- `--lang en` switches the launch language, `--empty` shows the empty state, and `--port` picks the port.

## Files

| File | Role |
| --- | --- |
| `src/second-brain.ts` | `noteFolderSchema`, `groundedNoteFolder`, `parseNoteFolder`, `SecondBrain.setFolder`, `SecondBrain.brainNotes` |
| `src/second-brain-gemini.ts` | Offers existing folders to the note editor and grounds its answer |
| `src/brain-view.ts` | The read model (`buildBrainSnapshot`, `loadBrainSnapshot`, `brainFolderNames`) |
| `src/brain-pages.ts` | Pages, signed buttons, the map button, the handler and rich delivery with plain fallback |
| `src/telegram.ts` | `sendRich`, `editRich`, buttons sharing a row, `web_app` buttons, the "message is not modified" and "rich unsupported" signals |
| `src/commands.ts` | `brain` and the prompted `note_folder` command, both only while the flag is on |
| `src/worker.ts` | Routing, the flags, and delivery |
| `src/brain-webapp-auth.ts` | initData verification |
| `src/brain-webapp.ts` | The Mini App routes, headers, limits and the web snapshot |
| `src/brain-webapp-page.ts` | The page HTML, the stylesheet and the CSP |
| `src/brain-webapp/client.ts` | The graph client (compiled to `dist/src/brain-webapp/client.js`) |
| `src/config.ts` | `brainViewEnabled`, `brainWebAppSettings` |
| `scripts/preview-brain-webapp.mjs` | Local preview with fictitious data (127.0.0.1 only) |

## Open risks

- **The 500-note window.**
  - Folder and tag counts, pages and filing at capture cover only the newest 500 open notes.
  - An older note keeps its folder and still opens by id. A folder holding only older notes is missing from the overview until a newer note joins it.
  - The overview says when it is truncated.
- **Cost per tap.** Every overview, folder, tag and move tap decrypts up to 500 notes. With the flag on, so does every edited note capture. So does every map open. This is fine for the pilot; there is no caching yet.
- **Rich messages are new.** A refused `sendRichMessage` (400/404, for any reason) turns rich pages off until the worker restarts. Pages then stay plain, which is fully usable.
- **initData replay within the hour.** A leaked copy of the launch data works for up to an hour. Lowering the window makes long sessions reopen the map more often.
- **Rate limits are in memory.** The per-user and global limits count per HTTP process and reset on restart. That is enough for one pilot process; several processes would need a shared counter.
- **The layout is O(n²).** Repulsion compares every pair of nodes, bounded by the 500-note snapshot, a per-frame time budget and a tick cap. It has been tried only in a desktop browser with a phone-sized viewport, not on a real low-end phone; beyond 500 notes it would need a quadtree.
- **Telegram's script.** The page loads `telegram-web-app.js` from telegram.org (allowed by the CSP). A compromise of that host would run in the page. Without it, the page still works from `location.hash`.
- **8-character refs.** Two folders of one owner whose refs collide (48 bits) would open the first one. This is negligible at pilot scale.
