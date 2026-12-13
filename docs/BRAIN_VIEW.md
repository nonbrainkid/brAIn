# Brain view

Status: 14 December 2026. Stage A is built behind `BRAIN_VIEW_ENABLED` (default off). It is not deployed and needs no migration. Stage B (the Mini App graph) is not built.

## Goal

The second brain gets a visible structure the owner can browse in the chat: folders, tags and the connections between notes. Stage B will draw the same structure as a graph in a Telegram Mini App. Both stages read one shared model.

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
  - If Telegram refuses one with 400/404, the page goes out as plain text with an inline keyboard instead, and the process stops trying rich messages until it restarts.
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
  - `/brain` is ordinary text, `/help` does not list it, and the capture request carries no folders.
  - A leftover `bw:` button gets the neutral "no longer available" answer, and the answer to a folder prompt gets "not available".
- No migration is needed; folders live in the existing sealed payload.

## Stage B: Mini App graph (not built)

- A Telegram Mini App draws the owner's notes as a graph: folders as clusters, explicit links as edges, and shared tags as weaker edges.
- It reads the same snapshot: `loadBrainSnapshot(store, subject)` from `src/brain-view.ts`, which returns `BrainSnapshot`.
  - The server derives `subject` from Telegram `initData`, verified with the bot token and freshness-checked. It never accepts a subject from the client.
- Stage B adds:
  - an HTTPS endpoint returning the snapshot JSON (no note bodies, only snippets);
  - Mini App auth;
  - a graph renderer;
  - a «🧠 Граф» button on the overview page.

## Files

| File | Role |
| --- | --- |
| `src/second-brain.ts` | `noteFolderSchema`, `groundedNoteFolder`, `parseNoteFolder`, `SecondBrain.setFolder`, `SecondBrain.brainNotes` |
| `src/second-brain-gemini.ts` | Offers existing folders to the note editor and grounds its answer |
| `src/brain-view.ts` | The read model (`buildBrainSnapshot`, `loadBrainSnapshot`, `brainFolderNames`) |
| `src/brain-pages.ts` | Pages, signed buttons, the handler and rich delivery with plain fallback |
| `src/telegram.ts` | `sendRich`, `editRich`, buttons sharing a row, the "message is not modified" signal |
| `src/commands.ts` | `brain` and the prompted `note_folder` command |
| `src/worker.ts` | Routing, the flag, and delivery |

## Open risks

- **The 500-note window.**
  - Folder and tag counts, pages and filing at capture cover only the newest 500 open notes.
  - An older note keeps its folder and still opens by id. A folder holding only older notes is missing from the overview until a newer note joins it.
  - The overview says when it is truncated.
- **Cost per tap.** Every overview, folder, tag and move tap decrypts up to 500 notes. With the flag on, so does every edited note capture. This is fine for the pilot; stage B should add caching.
- **Rich messages are new.** Any 400/404 from a rich call turns rich pages off until the worker restarts, including a 400 for an unrelated reason such as a message too old to edit. Pages then stay plain, which is fully usable.
- **The command list is static.** `note_folder` is in the command registry even while the flag is off. Typing `/note_folder_<id>` by hand still gets a prompt, and its answer gets "not available". The bot never prints that command while the flag is off.
- **8-character refs.** Two folders of one owner whose refs collide (48 bits) would open the first one. This is negligible at pilot scale.
