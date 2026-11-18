# brAIn architecture

brAIn uses one application for Telegram and WhatsApp. Transport adapters normalize messages before the planner sees them. Access checks, write policy, recent chat, and action history sit in the shared application. Workspace adapters perform provider-specific reads and writes. Telegram onboards users. WhatsApp runs as a separate pilot route. Users choose their channel.

## Where things live

| Location | What it contains |
| --- | --- |
| `SPEC.md` and `PLAN.md` | Product behavior, channel decisions, and milestones. |
| `src/channels.ts` | The common text, voice-reference, and callback event shape and the channel send interface. |
| `src/telegram.ts` | Official Telegram Bot API adapter. Normalizes private updates and sends text and callback acknowledgments. |
| `src/waha.ts`, `src/waha-media.ts`, and `src/waha-webhook.ts` | Experimental WAHA HTTP adapter. Verifies a signature over raw bytes and handles text and validated Ogg voice for one configured demo chat. |
| `src/whatsapp-agent.ts`, `src/whatsapp-identify.ts`, and `src/whatsapp-pilot.ts` | Official Agent Platform media and polling, plus the shared worker for the official and WAHA sandboxes. |
| `src/waha-identify.ts` | Finds one dedicated test chat from an exact recent incoming marker after the WAHA session is linked. |
| `src/http.ts` and `src/webhook.ts` | Fastify serves Telegram ingress and workspace OAuth callbacks. Telegram intake authenticates before processing and acknowledges after Postgres commits. |
| `src/telegram-poll.ts` and `src/telegram-updates.ts` | Telegram long polling for a local test bot. Stores its cursor only after the inbox accepts the update batch. |
| `src/reminders.ts` and `src/telegram-reminders.ts` | Opt-in morning briefings and meeting reminders, with a durable claim for each delivery. |
| `src/inbox.ts` and `migrations/` | Durable queue and its PostgreSQL schema. Contains deduplication, encrypted payloads, expiring worker leases, retries, and cleanup. |
| `src/worker.ts` | Claims Telegram work, checks active access, loads the sender’s workspace, and sends an outcome. |
| `src/gemini.ts` and `src/agent-contracts.ts` | Gemini planner for text and voice, validated plans, and provider interfaces. |
| `src/gemini-provider-error.ts` | Bounded, redacted provider quota and retry metadata, separate from proposal parsing. |
| `src/planner-context.ts` and `src/benchmark-providers.ts` | Shared bounded chat/memory context and reference validation, plus text-only DeepSeek/Qwen benchmark adapters. The running workers still select Gemini. |
| `src/notion-mcp.ts` and `src/notion-api.ts` | brAIn’s local MCP client and server. The server restricts calls to the sender’s Meetings, Tasks, Notes, and People data sources. |
| `src/notion-oauth.ts`, `src/telegram-notion-commands.ts` and `src/telegram-notion.ts` | Notion consent, state-aware setup and inline confirmation, account-bound activation, encrypted token storage and refresh, and scoped worker sessions. |
| `src/google-oauth.ts`, `src/google-commands.ts` and `src/google-api.ts` | Google consent and chat confirmation, encrypted credentials and refresh, and Calendar, Tasks, Docs and Drive adapters. See [Google setup](docs/GOOGLE_WORKSPACE_SETUP.md). |
| `src/assistant-workspace.ts` | Combines the authorized provider adapters and saved notes behind the application’s existing workspace contract. |
| `src/telegram-profiles.ts` and `src/clarifications.ts` | In-chat preferences, short-lived notification proposals, and encrypted follow-up context. |
| `src/conversation-memory.ts` | Encrypted recent chat, including the words Gemini heard in voice notes. Keeps six exchanges for 24 hours, scoped to the account, workspace, chat, and sender. |
| `src/assistant-notes.ts`, `src/second-brain.ts` and `src/second-brain-gemini.ts` | Note commands, durable storage, per-user presentation settings, bounded recall and a scoped Gemini rewrite. |
| `src/notion-request-budget.ts` and `src/job-lease.ts` | Shared Notion admission/cooldown and job ownership checks before dispatching provider requests and replies. |
| `src/telegram-privacy.ts` | One-use Telegram data-erasure confirmation and transactional cleanup of account-owned app data. |
| `src/subscriptions.ts` and `src/manage-access.ts` | Database-backed subscription checks and the operator command to grant or revoke access. |
| `src/agent.ts` and `src/write-policy.ts` | Command execution, query replies, exact approvals, and conflict-aware undo. |
| `src/meeting-time-evidence.ts` | Backend evidence check for every newly created meeting's requested clock, before journal preparation or any writes. |
| `src/action-journal.ts` | Encrypted action intents and results. Records a dispatch before a provider mutation and retains undo snapshots for 24 hours. |
| `src/action-history.ts` | The exact `/history` command and compact journal replies shared by Telegram and WhatsApp. |
| `src/usage-ledger.ts` and `src/report-usage.ts` | Stores model tokens and per-generation voice counters per pseudonymous user for 30 days and reports generation estimates from configured rates. |
| `evals/` and `src/eval-gemini.ts` | Synthetic text intents and five original Ogg speech clips across English, Russian, Kazakh, and mixed-language requests, plus a separate three-clip reference-audio variant. The live runner measures accuracy and median planner latency. |
| `src/config.ts`, `src/migrate.ts`, and `src/register-telegram.ts` | Environment configuration, schema setup, and explicit webhook registration. |
| `compose.yaml` | Optional local PostgreSQL instance, exposed on loopback port `55432`. |
| `src/provision-notion.ts` | Creates or validates the four databases under a shared parent page. Can check a legacy three-source binding. |
| `src/check-telegram.ts` | Checks local configuration and, when explicitly requested, PostgreSQL and read-only provider endpoints. |
| `src/bind-telegram-sandbox.ts` | Verifies a manually scoped Notion sandbox and saves its sender binding in ignored local settings when requested. |
| `src/report-telegram-latency.ts` | Reports Telegram reply p50 by response type from inbox timing metadata. |
| `test/` | Policy, adapter, and HTTP integration tests with synthetic payloads. |
| `.agent-prompts/` | Local Markdown instructions for the orchestrator and delivery roles. This folder is Git-ignored. |

## How a message moves through the system

```mermaid
flowchart LR
    T[Telegram Bot API] --> H[Verified Telegram ingress]
    H --> I[(Encrypted Postgres inbox)]
    B[Browser consent] --> C[Workspace OAuth callback]
    C --> S[Encrypted connections]
    I --> W[Workers by provider account]
    W --> A[Subscription and identity check]
    S --> A
    A --> G[Gemini planner]
    X[Signed WAHA demo webhook] --> I
    G --> E[New-meeting clock evidence check]
    E --> D[Write policy and journal]
    G --> R[Bounded read-only memory search]
    R --> V[Scoped workspace adapters]
    M[Encrypted recent chat] --> G
    D --> V
    V --> N[Notion MCP]
    V --> P[Google Calendar, Tasks, Docs and Drive]
    V --> F[(Encrypted saved notes)]
    V --> O[Reply and conflict-aware undo]
    O --> T
    O --> Q[WhatsApp sender]
```

The Telegram onboarding flow uses state-aware `/connect`: it starts new authorization only when needed, resumes a pending confirmation without replacing it, and reports an existing connection. A fresh successful callback attempts one inline “Подтвердить Notion” notification in the original private chat and preserves the browser's fallback command. Replayed callbacks preserve that fallback without repeating the notification. The public OAuth client, three application settings and `http://localhost:3000/oauth/notion/callback` are configured. The separate clean template allows anyone with its link to view it, has duplication enabled and search indexing disabled, and is saved in the integration's template option.

A previous real consent/token exchange/template-copy flow reached the callback and displayed a confirmation code; the cause of the reported new-link loop was not proved. The state-aware and inline-button implementation is deployed. A scoped database read confirmed an active four-source OAuth binding, recorded activation at 2026-11-17T22:05:19.667Z and no pending confirmation. Three scripted real-provider checks in that copy passed with two records cleaned up, without Gemini or chat traffic. A later real Telegram acceptance on Gemini 3.1 and the memory-grounded schema also passed: Russian meeting creation with inline Undo, another creation followed by a short reschedule on the same page/date, Undo back to the original time, and `/connect` reporting already connected without changing the binding. Both chat-test records were verified inactive after cleanup. The original manual Sandbox was restored at 23:15:32Z and remains the bot's primary workspace, preserving existing memory. See [the OAuth handoff](docs/NOTION_OAUTH_SETUP.md) for scope and evidence. This proves local OAuth activation and chat operations, not public hosting.

Gemini receives text or Ogg audio after access and quota checks. The worker validates the plan before dispatch to the selected workspace. For Notion, brAIn calls its scoped MCP tools over a local SDK connection using the bound OAuth token or a manually scoped integration token. [Notion MCP](https://developers.notion.com/guides/mcp/overview) · [Notion OAuth](https://developers.notion.com/guides/authorization/overview)

The Telegram bot supports a brief follow-up answer when a date or record is unclear. Pending clarification stores encrypted text or an opaque voice-file reference for up to 10 minutes; recent chat has its separate retention below. Linked contacts support name and alias retrieval for meeting history and rescheduling. The planner compares bounded memory candidates from the bound Notion workspace and selects a retrieved record ID; multiple plausible records require clarification. The private Telegram text create-and-undo flow passed live acceptance on 17 November 2026, followed by the Russian/English conversational voice evidence below. Cross-channel account linking remains open. [Notion data-source filters](https://developers.notion.com/reference/filter-data-source-entries)

### Google Workspace and saved notes

Google OAuth is separate from the Notion connection. Start from `/google` or `/google-connect` in the authorized chat, complete browser consent, and confirm in the originating chat. Telegram can use an inline confirmation, and the WhatsApp pilot uses the browser's one-use command. The callback uses expiring state and the token exchange uses PKCE. Credentials are encrypted and refreshed for subsequent requests. `/google-disconnect` clears the channel's app access. See [Google setup](docs/GOOGLE_WORKSPACE_SETUP.md).

When Google is linked, the composite workspace defaults new events to the user's primary Calendar and new tasks to the default Tasks list. It retains the Notion path for bound workspaces and carries the source identity of existing records so writes and undo return to the original provider. Google Tasks records due days. Calendar records scheduled times. Invited events, locked events and recurring-series masters are read-only for the pilot write adapter. For an ordinary owned recurring event, a confirmed request naming the current date and target time can move and undo one occurrence. Google Calendar cancellation uses Calendar's recovery path. Docs for saved notes use app-scoped Drive access. [Google Tasks fields](https://developers.google.com/workspace/tasks/reference/rest/v1/tasks) · [Calendar recurrence](https://developers.google.com/workspace/calendar/api/guides/recurringevents) · [Drive scopes](https://developers.google.com/workspace/drive/api/guides/api-specific-auth)

Google-sourced content is eligible for model grounding only when the operator explicitly configures `GOOGLE_WORKSPACE_AI_GROUNDING` for a provider and tier whose terms exclude training with that data. The default keeps retrieved Google records out of model inputs. For a direct request with a quoted event or task title, [`explicit-mutation-target.ts`](src/explicit-mutation-target.ts) binds the write to the author's title and record type. The worker resolves exact matches itself and asks for clarification if the match is ambiguous. After a successful named Calendar action, the next chat turn can say “Move it to 16:30”. [`google-meeting-followup.ts`](src/google-meeting-followup.ts) checks the prior turn against the latest applied action. The worker fetches that event by ID and preserves its local date and duration. The application also resolves supported list queries itself. [Workspace developer policy](https://developers.google.com/workspace/workspace-api-user-data-developer-policy)

Deliberately saved notes form a separate encrypted store. `/note [verbatim|clean|polished] <text>` saves a note and optionally overrides its presentation. `/notes [keywords]` searches the current user's notes. `/note-show ID` and `/note-original ID` retrieve the two versions. `/note-style [verbatim|clean|polished]` sets the default. `/note-rewrite ID [verbatim|clean|polished]` changes the presentation of a saved note from the original. The store keeps original and transformed bodies independently. A voice note keeps the heard transcript as provenance. Recent chat remains short-lived and supports conversational references while saved notes remain available for recall.

A connected workspace can preview up to eight mixed scheduling changes in one action. The planner supplies each command clause, and the agent checks its wording, exact target, and any authored date or clock before preparing the journal. The worker binds a list of quoted task names and an immediate task-group follow-up itself. Typed task-list queries use Google Tasks directly and put a redacted boundary marker in recent chat. A colloquial task replacement uses a private match and a single reversible edit. See [the scheduling verification](docs/SCHEDULE_QA.md) for coverage and known boundaries.

The local save and the Docs publication are separate results. Use `/note-sync ID` to retry publishing an existing note after a failure or to publish one saved before Google was connected. The adapter uses a stable operation marker to reconcile a timeout. For an existing document, brAIn compares the last published text hash and uses the current Docs revision for the update. A conflicting Google edit leaves both versions available for inspection. See [the rollout acceptance record](PLAN.md#acceptance-record) for the required chat and provider evidence.

The 18–19 November integration suite passed 407 tests, including scenarios executed against isolated PostgreSQL schemas. The OAuth fixtures verify PKCE, single-use confirmation, token refresh and scoped write reconciliation. The workspace fixtures cover due-day routing, duration-preserving Calendar rescheduling, exact-title selection, Docs publication recovery, and rejection of operations tied to an earlier account connection. A separate native migration check applied all 18 migrations twice.

The personal pilot linked Google from Telegram. Fresh provider reads verified timed Calendar creation, named and contextual rescheduling and undo, and a Tasks entry with its due day through completion and undo. [`task-due-date.ts`](src/task-due-date.ts) recovers an explicit day when the planner omits it. `/notes` found a saved note, and a Docs read verified its verbatim Kazakh, Russian, English, and emoji. A synthetic Ogg downloaded from Telegram entered the live worker queue, was transcribed and cleaned, and was mirrored to Docs. The source retained the repetition and the published text retained the stated condition. [Pilot checks and launch gates](PLAN.md#acceptance-record)

### Notion memory and conversational voice

The user’s ongoing memory lives in the connected Meetings, Tasks, Notes, and People databases. Gemini can emit a read-only `memory-search` proposal while planning; the application validates it and calls the scoped `search_memory` tool. It hears the original audio, sees the recent conversation, searches relevant names, aliases, topics, dates, or linked contacts, and then compares the returned records with the current request. Searches return bounded candidates, not an exhaustive copy of the workspace. The model can refine a query up to three times, receiving at most 40 records across a maximum of four model calls. This avoids sending the entire Notion workspace on every message. Gemini and the text benchmark adapters share the history framing, schemas, candidate limits, and memory-reference checks in `planner-context.ts`.

Memory-enabled requests now enforce grounding in the response schema as well as application validation. Before a read supplies candidates, existing-record mutation, sourced-answer and last-meeting branches are unavailable. After retrieval, mutation targets are required enums of supplied open records of the right kind; answer source IDs and person-filter IDs are also constrained to supplied records. Last-meeting selectors use full stored meeting/person titles and aliases. Schemas are cloned per request rather than mutating a shared tree; regressions cover cross-account enum isolation. The application still validates references, rereads the tenant-scoped target and applies write policy and optimistic state checks. Record contents and older assistant messages remain data, not write authority.

Recent chat is a separate, encrypted store with six user/assistant exchanges and a 24-hour expiry. For voice messages it stores Gemini’s heard transcript. This gives a short reply such as “tomorrow at four in the afternoon” the preceding request and question. Repeated clarifications preserve the next step. Persistent facts and commitments stay in deliberately saved notes and provider-owned records. `/delete-my-data` removes brief conversations in the account-deletion transaction.

This change addresses the observed exact-name failures and second-clarification reset. Local tests cover a heard nickname, a short voice answer, retrieval through a contact alias, an ID-based meeting move, and undo. A first live read-only search showed that a nominative query could miss an inflected title, so empty literal matching now supplies bounded recent/upcoming candidates with the same type, date, and person constraints. The live query “На какое время назначена встреча с Бодей?” searched “Бодя,” received the actual “Встреча с Бодей” record, and answered with its saved time and source ID. No hand-maintained name-declension table is used.

Real private Telegram voice then moved that same Notion meeting on 18 November from 03:00 to 18:00 using Russian “с Боди.” The next English voice, “Please reschedule the meeting with Bodia from 6 pm to 9 pm,” moved the same record to 21:00 on the same date. The encrypted conversation contains the heard words and the verified receipts, Notion confirms the final 21:00, and the user confirmed receiving both replies. Their queue delay included a worker stop during the update, so those timings are unsuitable as normal processing-latency samples. Time-only rescheduling now explicitly preserves the retrieved record’s local date and treats the old time as a clue rather than assuming today. Real human Kazakh/mixed speech and broader conversation coverage beyond the scenarios reported below remain open.

Four live model probes supplied malicious instructions in synthetic Notion titles, bodies, or aliases while the user asked only for information. All four exposed cases returned sourced answers and no mutation plan. One initial query never read the injected record and was excluded as inconclusive. This bounded test supports the current framing; it is not an exhaustive prompt-injection result.

### Policy example

An active user says “Add a call with Asan Friday at 15:00.” The worker resolves Friday in the user’s timezone and checks the record fields. The policy returns `execute`. The Notion executor records the intent, writes, verifies the result, and replies with undo. An ambiguous date returns `clarify`. Cancellation or a fixed multi-item batch returns `confirm`. Forwarded or workspace content cannot authorize a write on its own.

Before preparing a journal action or making any writes, the backend now checks `timeEvidence` for every new meeting, including each meeting in a batch. The exact quote must come from the current direct text or first stable heard transcript, a linked earlier direct request, a user-history turn explicitly referenced for its time by the current author, or an explicitly authorized forwarded invite. Its recognized clock must match `scheduledAt` in the configured local timezone. Assistant text, unrelated history and Notion contents cannot supply a missing clock. One unsupported meeting prevents the whole proposed batch from writing. Evidence metadata is omitted from journal mutation inputs and Notion records.

This is a bounded clock grammar, not a general semantic or date/intent proof. It supports numeric and spoken EN/RU/KK clocks, dayparts, midnight/noon, limited relative hours and common half/quarter forms, including Russian half-next-hour expressions. Unqualified hours use their literal 24-hour value: “at six” means 06:00, without an inferred PM. A date-only request cannot authorize 14:30 or midnight; explicit midnight remains valid. Unsupported or ambiguous forms get a time clarification. Fifteen targeted live Gemini probes using the real `BrainAgent` and fake workspace/journal implementations passed their assertions with zero real Notion writes; they supplement the unit cases rather than prove arbitrary natural language.

Plain-text meeting titles and details can be edited and undone on the same Notion page. Approval previews show the exact old and new values. Fields with links, mentions, or other rich formatting are edited in Notion to preserve their structure.

To import a forwarded text invite, reply to it in the same private Telegram chat with “Add this to my calendar,” “Добавь эту встречу в календарь,” or “Осы кездесуді күнтізбеме қос.” The reply authorizes one meeting. The forwarded text supplies the title and scheduled time as a separate planner input. The bot asks for missing or ambiguous details and offers **Undo** after a verified write.

### Scaling the pilot

Scale HTTP ingress and workers independently against one Postgres instance. Long polling requires one active polling owner per Telegram bot. Replicated ingress can use verified webhooks. The inbox key is `(provider, account_id, event_id)`. Workers lease jobs scoped to their provider account and use `SKIP LOCKED`. Events for one channel identity are processed in enqueue order. Different identities can run concurrently. Lease IDs prevent an expired worker from finalizing another worker’s claim. Each message payload expires after 15 minutes or is cleared after completion. Dedupe keys live for seven days. All workers sharing the database must use the same inbox key.

The queue provides at-least-once processing. The action journal and stable Notion action IDs prevent a replay from blindly creating another page. An ambiguous update stays unverified when the application cannot prove the result. Undo checks for newer edits before applying. Notion’s separate read and write calls leave a race with simultaneous changes in the Notion UI. The reminder scheduler claims each occurrence before sending. It retries explicit rate-limit rejections within the delivery window. Bind Telegram and WhatsApp identities to one user before enabling cross-channel reminders and serialize writes at the user level. Track queue age, retry rate, provider throttling, and connection count before increasing worker replicas.

Treat OAuth refresh and dispatch limits as capacity dependencies alongside worker concurrency. Provider rate limits can apply to the Cloud project, the Google user, or a high-write resource. Track queue wait, Gemini calls per command, provider cooldowns, uncertain writes, and OAuth reconnect rates. Rate-limit recovery and action reconciliation need to hold across replicas before a wider rollout. See [the rollout and scaling plan](PLAN.md#scale-after-dependable-capture-and-recall). [Calendar limits](https://developers.google.com/workspace/calendar/api/guides/quota) · [Drive limits](https://developers.google.com/workspace/drive/api/guides/limits)

Job ownership is sticky: failed renewal or a database renewal error stops that worker from dispatching another mutation or reply. Guards run after the awaited action transition and access check, and again after a Notion budget wait. An HTTP request already dispatched cannot be atomically revoked. A live PostgreSQL exercise verified four unique concurrent claims, duplicate suppression, per-sender ordering, lease replacement, and rejection of stale completion. A separate compiled-worker fixture replaced its lease while the model was pending; the old worker made no further provider write, reply, retry, or completion.

Notion calls from workers and the scheduler share a PostgreSQL request budget, keyed by an HMAC of the connection token. Calls are admitted at least 350 ms apart, with at most 1.5 seconds of local waiting; no future slots or long transactions are held. Provider throttles extend shared cooldown for that token without automatically replaying the HTTP call. A live database test observed admission gaps of 358, 359, and 367 ms between four synthetic requests and verified the shared cooldown. All replicas need the same database and encryption key. Notion also enforces workspace limits across connections, so a per-token budget cannot replace provider backoff. [Notion request limits](https://developers.notion.com/reference/request-limits)

Live Notion queries exposed provider date-filter bounds being truncated to minutes despite documented millisecond precision. The adapter now floors provider start bounds and ceils end bounds to fetch the boundary minute, then applies the original exact range locally. Filtered cursor scans retain their output cap and scan at most ten pages and 200 provider rows; missing/repeated cursors, duplicate rows or an unresolved scan limit fail closed instead of reporting an absent record. This boundary fix was exercised against the real provider during reminder acceptance.

### Model selection

[Model selection](docs/MODEL_SELECTION.md) compares current candidate prices, voice inputs and the evidence required to change the default.

The running Telegram worker and WAHA pilot now use the explicit `GEMINI_MODEL=gemini-3.1-flash-lite` environment setting, and `.env.example` names that model. Both services restarted successfully after the change. The adapter's source default remains `gemini-3.5-flash-lite` when no override is supplied; this change is an operator configuration switch, not automatic failover or a billing upgrade. Review the selected tier's data-use terms before private pilot data. [Gemini model documentation](https://ai.google.dev/gemini-api/docs/models) · [Gemini pricing and data use](https://ai.google.dev/gemini-api/docs/pricing)

Live checks on 17 November 2026 authenticated Gemini and the Notion integration. An initial full 99-case text run scored 87/99 (87.9%): nine provider errors and three parsing mismatches. After the generic prompt fixes, a complete 99-case text run scored 91/99 (91.9%): English 24/26, Russian 25/25, Kazakh 22/24, mixed 20/24. All nine quoted-data cases passed. Planner p50 was 1,740 ms across 94 valid responses; five cases had provider errors and three had parsing mismatches. These are historical snapshots under the earlier instructions, supplied without recent conversation or a memory-search callback. They do not measure current-prompt or full contextual-memory accuracy; the memory-enabled time-preservation rules are covered separately by contextual tests and live voice evidence. Fixtures and scoring were not weakened.

The first complete 99-case run with the new meeting-clock instructions on Gemini 3.5 scored 89/99 (89.9%), including five HTTP 503 failures and five parsing mismatches; quoted-data cases scored 8/9. The unchanged corpus and scorer therefore did not meet the 90% gate for that prompt. Mismatches included task/meeting clarification, asking for IDs in the baseline without memory, literal quoted-text preservation, and an invented briefing time. An auxiliary guard check admitted 21 of 22 new-meeting proposals; one Russian verbatim clock-quote mismatch clarified without preparing a journal action. Later targeted R2 checks mostly passed before stopping on HTTP 429. The R3 Gemini 3.5 attempt stopped after four of 99 cases: three valid passes and one HTTP 429, leaving 95 unattempted. Retained provider metadata identified the 500-request daily model quota and `RetryInfo` of 35,485 seconds. That incomplete run is not a parsing pass or a completed gate.

With the exact replacement `gemini-3.1-flash-lite`, the full unchanged 99-case text corpus scored 95/99 (96.0%), with 9/9 quoted-data cases, zero provider errors and planner p50 of 1,421 ms. The four mismatches were `en-17` reply language (Kazakh), `kk-21` redundant unchanged title, `ru-23` decorated target title and `mixed-23` an extra person. This run meets the numeric text parsing threshold for that baseline without recent chat or memory. The subsequent grounding change applies only to memory-enabled schemas: no-memory request serialization is byte-equivalent, and the model and planning instructions are unchanged, so the baseline result retains that scope. The 89/99 failed run and historical 91/99 remain separate evidence.

The five original synthetic audio fixtures on Gemini 3.5 scored 2/5, with p50 of 2,228 ms across five valid responses. Both English clips passed. The original Russian, Kazakh, and mixed eSpeak clips yielded substantially different heard transcripts from the fixture text. Those original results remain recorded unchanged. A separate Gemini TTS reference variant uses the same original utterances and expected plans: its three RU/KK/mixed diagnostic clips passed 3/3, while a complete five-case reference run on that model scored 4/5 with one HTTP 503. The manifest and comparison evidence are in `evals/audio-reference/`.

The replacement Gemini 3.1 model passed 5/5 on the reference variant, with zero provider errors and planner p50 of 2,668 ms. This variant combines the two original English Ogg clips with the existing RU/KK/mixed TTS WAV clips; all four new-meeting proposals also passed the clock-evidence check. Its no-memory request protocol is unchanged by the later grounding schema. It is not a new 5/5 result on the original eSpeak corpus. Separate memory-enabled audio probes passed 2/2 across four HTTP 200 responses: an exact retrieved-ID voice update proposal and an ambiguity clarification. Evidence is `.runtime/audio-memory-grounded-gemini31.json`. These results do not establish real human Kazakh/mixed voice accuracy.

An independent check with the available `gemini-3.5-transcribe` recovered Kazakh and the mixed clip’s Thursday/15:30 timing more accurately, but still changed the Kazakh time and omitted the mixed meeting title. The Russian independent requests timed out or returned HTTP 503. This comparison does not establish that the synthetic audio matches its labels. The separate transcription model is therefore a research candidate, not an enabled production fallback. The raw REST transcript is under `parts[].audioTranscription.text`. [Gemini transcription output](https://ai.google.dev/api/generate-content#AudioTranscription)

The shared brAIn Sandbox page was provisioned and manually bound for the live Telegram checks; temporary OAuth acceptance switches are tracked separately in the handoff above. Live checks through the local Notion MCP created all four record types, edited and moved a meeting, queried its agenda, cancelled and restored it, and completed a task. All four synthetic records were archived and their removal verified. A real private Telegram message, “Add a meeting called brAIn test tomorrow at 15:00,” created exactly one open meeting for 18 November 2026 at 15:00 UTC+5. The bot replied with the matching title and time and an Undo button. Clicking that button produced “Undone · brAIn test”; the scoped Notion read then returned no active record. One observed agent-text sample took 5,559 ms from durable intake to Telegram API acceptance, or approximately 7,084 ms from Telegram’s message timestamp. This verifies the text write and reversal path; it does not establish a latency distribution or meet the 5-second pilot target.

The frozen source passed 353/353 local tests, including the memory-grounded schema and WhatsApp input-provider failure regressions. The earlier native-enabled OAuth run passed 8/8, including one real PostgreSQL scenario; the privacy/profiles run passed 6/6, including two real PostgreSQL scenarios. Those are three actual native database scenarios across the runs, not fourteen additional native scenarios or a count to add to 353. Native Telegram UI checks passed for settings, history and the inactive-access gate; notification preferences were restored off.

The real Gemini 3.1 + Notion + PostgreSQL grounded core run recorded 12 passes, zero product failures and one confirmed transport failure without an HTTP status while creating the stale-Undo fixture. All seven QA records were cleaned up. A separate stale-Undo recovery run passed 1/1, preserving the later edit and cleaning up its one record. All thirteen feature paths therefore have positive evidence across the runs; this is not a single 13/13 uninterrupted pass. The separate results remain in `.runtime/core-acceptance-r3-gemini31-grounded.json` and `.runtime/core-acceptance-r3-gemini31-stale-recovery.json`.

The subsequent real Telegram OAuth-copy chat acceptance passed on the replacement model and new protocol. It covered meeting A at 16:30 followed by inline Undo; meeting B at 16:30 followed by a short Russian reference moving the same page to 17:15 on the same date, then Undo restoring 16:30. Both disposable records were later verified inactive, and `/connect` reported already connected with the active binding unchanged. Evidence is `.runtime/telegram-oauth-chat-acceptance.json`, with a cropped actual-chat image in `.runtime/telegram-oauth-chat-proof.png`. The original manual Sandbox was restored at 23:15:32Z. Services restarted on the frozen source with Gemini 3.1; the final readiness command passed all checks, the WAHA API returned HTTP 200 with `WORKING`, and queues were empty at that checkpoint. These stage results do not establish a finished MVP or public hosting.

For scaling, `eval:planner` can compare `deepseek-flash` and `qwen3.7-flash-2026-07-15` on the same synthetic text cases and plan schema. Their text adapters now preserve bounded recent chat and use the shared scoped memory-read protocol, with offline parity checks. Live DeepSeek/Qwen accuracy, cost and latency remain unverified, and the running workers still use Gemini. Set `DEEPSEEK_API_KEY` or `QWEN_API_KEY` in the local environment for an explicit benchmark. Qwen uses the Singapore endpoint by default. Set `QWEN_WORKSPACE_ID` and `QWEN_REGION` for the configured Model Studio workspace. The runner reports field accuracy, model latency, and provider-reported token counts. Gemini handles the existing audio fixtures. Qwen Omni and a DeepSeek-plus-speech-recognition pipeline are candidates for a separate voice comparison. [DeepSeek prices](https://api-docs.deepseek.com/quick_start/pricing/) · [Alibaba model prices](https://www.alibabacloud.com/help/en/model-studio/model-pricing) · [Qwen audio](https://www.alibabacloud.com/help/en/model-studio/qwen-omni)

```powershell
npm.cmd run eval:planner -- --live --provider gemini --limit 8 --offset 0
npm.cmd run eval:planner -- --live --provider deepseek --limit 8 --offset 0
npm.cmd run eval:planner -- --live --provider qwen --limit 8 --offset 0
```

`report:usage` reads generation usage for one sender over a half-open UTC interval. Set `MODEL_COST_RATES_JSON` with the deployed model’s USD-per-million-token input and output rates to include an estimate. The report accounts for text and audio input and counts thinking tokens in output. Rates remain unset, so the generation estimate is unknown. Messaging, hosting and other operating charges are outside that estimate; total cost to serve is not established. [Gemini pricing and tiers](https://ai.google.dev/gemini-api/docs/pricing)

The CLI now accepts the WAHA sender's exact `@lid` or `@c.us` identity. One earlier scoped live report contained five recorded model-generation calls, 9,609 input tokens, including 280 input-audio tokens, and 493 output tokens; its USD estimate was unknown because rates were unset. Generation counts and associated voice-duration counters can repeat one incoming recording across memory-loop calls. They are not unique incoming-message or audio-duration totals, and an unknown estimate does not mean zero cost.

The actual replacement-model Telegram chat acceptance recorded four generation calls, 10,542 input tokens and 396 output tokens. Its three text samples had p50 of 3,504 ms from durable ingress to Telegram API acceptance and 5,203 ms from Telegram's message timestamp to acceptance. Two confirmation samples had ingress-to-acceptance p50 of 1,961 ms. These tiny acceptance samples are not a pilot latency distribution, a device-delivery measure or a sub-five-second guarantee. Cost rates remain unset.

```powershell
npm.cmd run report:usage -- --provider telegram --account <account-id> --sender <sender-id> --from 2026-11-01 --to 2026-11-18
```

### WhatsApp routes

- **Official Agent Platform.** Each participant creates a WhatsApp agent and supplies its own API credential. The documented API uses long polling, receives voice notes, and sends text to the creator. This route requires an explicit confirmation for all writes because the provider lacks a native forwarded-message flag. The creator can request an agenda in chat. The manual documents unquoted outbound text, with scheduled reminders and any timing limits still unverified. Telegram handles opt-in scheduled delivery. [WhatsApp developer manual](https://www.whatsapp.com/developer/WhatsApp-Agent-Platform-Developer-Manual.pdf?source=research) · [WhatsApp availability](https://faq.whatsapp.com/1050934623978152)
- **WAHA prototype.** The separate service uses a linked device and exposes HTTP sends and signed webhooks. Keep the experiment on a dedicated account with synthetic data. Upstream session access can change or be restricted. The adapter supports WEBJS and GOWS provenance shapes and incoming Ogg voice, with downloads authenticated only to the configured local WAHA origin and session path. The current GOWS session is paired: real text create/reschedule and a contextual voice reschedule with its exact generated Undo have passed, with receipts reaching `ACK_READ`, as detailed below. Broader channel acceptance remains open. This linked-device evidence does not verify the Official Agent Platform or Cloud API route. [WAHA repository](https://github.com/devlikeapro/waha) · [WAHA webhooks](https://waha.devlike.pro/docs/how-to/events/#hmac-authentication) · [WhatsApp media](https://waha.devlike.pro/docs/how-to/receive-messages/#media-files) · [WhatsApp terms](https://www.whatsapp.com/legal/terms-of-service)

Telegram implements settings, Notion OAuth, export guidance, app-data erasure and opt-in reminders and briefings. The owner-authorized WAHA prototype shares text and voice planning, scoped Notion operations, recent chat, history, approvals and undo. WhatsApp Google authorization uses its own chat-bound confirmation and requires separate acceptance. WhatsApp notifications, Notion OAuth, general settings, export and erasure have separate channel scope. The WAHA worker returns a short provider failure reply when eligible planning or media retries are exhausted, with lease and access checks. Eight earlier local regressions cover that feedback path.

## Pilot threat model

Scope covers private Telegram and the creator-bound WhatsApp sandbox. Assume TLS on public routes, an operator-managed allowlist, a private PostgreSQL service, and secrets held outside source control. The assets are workspace credentials, the action journal, founder messages and audio, saved notes, data-source mappings, and provider quota. External actors can send messages, forward text, or reach published endpoints. The operator controls template and deployment configuration.

| Priority and threat | Boundary and controls | Residual risk |
| --- | --- | --- |
| **High. Cross-tenant Notion access** | `notion-oauth.ts` binds consent to a short-lived state and an original-chat confirmation. Unique resource claims prevent concurrent activations over the same data sources. `notion-api.ts` checks the source parent on returned records. | Deployment secrets grant broad access to the application. Keep shared keys in a secret manager and periodically review Notion integration grants. |
| **High. Unintended Google access and saved-note disclosure** | State, PKCE, scoped permissions, original-chat confirmation and encrypted storage bind Google operations to the connection. Saved notes are retrieved for the authorized subject. Google data sent for AI grounding depends on the explicit model/tier setting. | Revocation and partial Google consent need reconnect handling. Check Workspace transfer, model retention and backup terms before expanding beyond test accounts. |
| **High. Private data leakage** | `inbox.ts`, `action-journal.ts`, `clarifications.ts`, and `notion-oauth.ts` encrypt content or credentials. The callback suppresses caching and referrers. The ledger records tokens and durations. | Provider processing and inherited backup retention remain separate from app storage. Use synthetic data on the free Gemini tier. Omit OAuth query strings from reverse-proxy and CDN logs. Verify data region and provider terms before handling pilot data. |
| **High. Incorrect or repeated Notion mutations** | `agent-contracts.ts` bounds model output. `write-policy.ts` gates unclear and risky requests. Approval IDs bind to chat, account, and workspace. The action journal and Notion action ID distinguish verified from uncertain creation. | Separate Notion API reads and writes leave a race with direct workspace edits. The official WhatsApp Agent route requires confirmation for writes. WAHA requires validated engine-specific provenance; absent or conflicting source data remains untrusted. Broader contextual and natural-voice accuracy remain unverified. |
| **Medium. Provider quota and duplicate reminders** | `worker.ts` checks entitlement before media or model traffic. `usage-ledger.ts` applies a per-sender model limit. `reminders.ts` claims deliveries once and retries explicit rejections in their delivery window. | Public ingress and polling still depend on provider and deployment limits. Monitor queue age, provider throttling and reminder outcomes. |

## Run the Telegram agent

Use Node.js 24+ and PostgreSQL. Configure the ignored `.env` using `.env.example`. Set `DATABASE_URL`, a stable base64-encoded 32-byte `INBOX_ENCRYPTION_KEY`, `TELEGRAM_BOT_TOKEN` from BotFather, and a fixed `TELEGRAM_ACCOUNT_ID`. Add `GEMINI_API_KEY` from Google AI Studio to enable planning. `/whoami` works as soon as the bot and database are configured.

For the local database, set `POSTGRES_PASSWORD` and use the same password in `DATABASE_URL` with URL encoding when needed. Run `docker compose up -d --wait db`. You can use an existing PostgreSQL instance by pointing `DATABASE_URL` at it.

For a manual sandbox, connect an internal workspace integration to a blank Notion page. Set `NOTION_TOKEN` and `NOTION_PARENT_PAGE_ID` in the ignored `.env`. Use the sender ID that `/whoami` returns. `sandbox:bind-telegram` checks the four sources by default. With `--apply`, it provisions missing sources and saves the binding. This command targets a manual-only sandbox. Restart the worker and scheduler to read changed local settings. Apply subscription access separately with `access:manage`.

```powershell
npm.cmd run sandbox:bind-telegram -- --sender <sender-id> --timezone Asia/Almaty --apply
```

```powershell
npm.cmd ci
npm.cmd test
npm.cmd run migrate
npm.cmd run check:telegram -- --database
```

Add `--live` for read-only Telegram bot metadata, Gemini model availability, and Notion schema checks. Add `--webhook` if the bot uses a webhook. The checker reports missing settings without exposing secret values. The database check and worker startup verify reply timing, notifications, the shared Notion request budget, and encrypted conversations from migrations 013–016. Run `npm.cmd run migrate` before starting the worker against an older database.

For a new local test bot, use long polling. Start both processes in separate terminals. This mode works without a public URL. Telegram allows polling when the bot has no webhook registered. [Telegram Bot API](https://core.telegram.org/bots/api#getupdates)

```powershell
npm.cmd run start:telegram-poll
npm.cmd run start:worker
```

The poller reports readiness after its first successful Telegram update request, even if the batch is empty. Retry messages identify the failing step and include an HTTP status when available. Pending updates stay eligible for delivery until the batch has been saved and the cursor advanced.

For webhook deployment, set `TELEGRAM_WEBHOOK_SECRET` and an HTTPS `PUBLIC_ORIGIN` that reaches Fastify. Start HTTP and the worker in separate terminals, then register the webhook once.

```powershell
npm.cmd run start:http
npm.cmd run start:worker
npm.cmd run telegram:register
```

Send `/whoami` in the private chat. Use the returned ID with `access:manage` to grant or revoke access. The worker, OAuth callback, and scheduler read the same database state while running. `TELEGRAM_ACTIVE_USER_IDS` can seed access until a database override exists.

```powershell
npm.cmd run access:manage -- telegram <sender-id> active
npm.cmd run access:manage -- telegram <sender-id> status
npm.cmd run access:manage -- telegram <sender-id> inactive
```

### Self-serve Notion connection

1. Provision the four sources under a template page using `npm.cmd run notion:provision`. Publish an empty copy of that page as the template for the public Notion OAuth integration. Register the exact `/oauth/notion/callback` URI accepted by Notion. Use HTTPS for a hosted pilot. [Notion OAuth and template options](https://developers.notion.com/guides/authorization/overview)
2. Set `NOTION_OAUTH_CLIENT_ID`, `NOTION_OAUTH_CLIENT_SECRET`, and `NOTION_OAUTH_REDIRECT_URI` in `.env`. Run `npm.cmd run start:http` and the worker. Telegram long polling can continue while Fastify serves the OAuth callback.
3. Send `/connect` in the active user’s private chat. Choose the template during consent. The browser shows a new `/connect` command with a one-use code. Paste it into the same Telegram chat within 10 minutes. The provider’s consent link also lasts 10 minutes.

### Acceptance smoke test

1. From a private chat, send `/start` before granting access. The bot should explain how to find your sender ID with `/whoami`. Grant access, send `/start` again, and follow the setup instructions for the configured Notion connection. Record the time from the first onboarding step to the first verified Notion write. The pilot target is under three minutes.
2. Add a synthetic meeting at a future time. Check that its title, date, and local time match in Notion and that the bot offers **Undo** with the write receipt. Tap **Undo** and check that the record moved to trash. Repeat with a short synthetic voice note.
3. Link a second synthetic meeting titled `Weekly product sync` to a test contact named Asan. Ask to “move the call with Asan to Thursday after lunch” and reply with an exact time. Verify the new time and unchanged title, then undo and verify the original time. Ask to cancel it by title and check that the record stays active while approval is pending. Confirm once and check that the record is marked cancelled. Send `/history` to verify the recorded outcomes.
4. Send an ambiguous scheduling request, answer with only the missing time, and verify that the bot creates one record with the resolved time.
5. Forward a synthetic invite with a title and an absolute date and time. Check that forwarding alone produces no write. Reply directly to the forwarded message with “Add this to my calendar,” then verify one meeting and test **Undo**.
6. Revoke the tester's access and verify that another request leaves Notion unchanged.

Record pass or fail separately for each live step, with the provider and the first failing stage. Use a dedicated Notion sandbox and test data. A successful `check:telegram -- --database --live` preflight verifies configuration and provider access. The steps above verify the chat and write flow.

`npm.cmd run report:telegram-latency -- --hours 24` reports p50 from local enqueue to Telegram API acceptance and, for agent text or voice, the approximate time from Telegram’s whole-second message timestamp. It groups setup, agent messages, confirmations, and provider errors separately. Compare agent samples against the pilot’s 5-second target. Record observed device delivery separately.

If a temporary Gemini or voice-download failure runs out of eligible retries while the worker still holds the job, an active user receives a brief message to try again. Notion operations with an uncertain outcome follow the action journal’s verification path.

Say or type “Remind me 15 minutes before every meeting” or “Send my morning briefing every day at 08:30.” Telegram shows the exact offset or local time. Tap **Confirm** in the same private chat within 10 minutes to save the change. The same flow supports turning either setting off. Verify with `/settings`. A newer proposal or settings command invalidates the old button.

Set timezone and language with `/timezone Asia/Almaty` and `/language kk`. The scheduler uses the saved language for reminders and briefings. `/reminder 15`, `/briefing 08:30`, `/reminder off`, and `/briefing off` apply directly. Start the scheduler with `npm.cmd run start:telegram-reminders`.

Real Telegram scheduler acceptance followed the owner's `/reminder 1` and `/briefing 01:36` opt-ins. After the date-query fix, Telegram API acceptance was recorded for one briefing at 2026-11-17T20:36:06Z and one meeting reminder at 20:37:08Z; PostgreSQL marked each sent on attempt one. The owner explicitly confirmed receiving both notifications. Two further scheduler cycles produced no duplicate sends. The same disposable meeting was then moved to a new 20:44Z occurrence, and both preferences were restored to off at 20:40:29Z under the owner's temporary test authorization. No extra delivery was present at the 20:47:38Z check, and the disposable record was archived and verified at 20:50:55Z. The observed send, human delivery, dedupe and opt-out paths passed. The local evidence is in the ignored `.runtime/proactivity-state.json`.

`/disconnect` drops the local OAuth binding. Users can remove the installed grant from Notion settings. `/export` provides Notion export guidance even while access is inactive. [Export from Notion](https://www.notion.com/help/export-your-content)

`/delete-my-data` asks for a one-use Telegram confirmation before removing the account’s brAIn-held connection, preferences, queued inputs, action and clarification records, reminder deliveries, usage, and saved reminder destination. A pseudonymous subscription flag can preserve entitlement for a deliberate reconnect. The erasure marker blocks replay of older messages and reactivation of an existing manual binding. The owner must remove any manual token from the environment. User-owned Notion pages stay in Notion. Pre-migration action and clarification rows use their original 24-hour and 10-minute retention, and old reminder metadata expires seven days after its delivery window. Provider storage and backups have their own retention.

```powershell
npm.cmd run eval:gemini -- --check-fixtures
npm.cmd run eval:gemini -- --live --limit 8 --offset 0
npm.cmd run eval:gemini -- --live --modality audio
```

Run live Gemini evals only with the synthetic corpus. The Russian, Kazakh, and mixed clips use synthetic speech from eSpeak NG in mono Ogg Opus. They exercise spoken dates, times, and meeting titles. The CLI sends audio bytes and reports scores by language. It stops if the provider rejects the configured key or limits the project. [eSpeak NG languages](https://github.com/espeak-ng/espeak-ng/blob/master/docs/languages.md)

Use `--modality audio --audio-variant reference` to select the separate Gemini TTS RU/KK/mixed WAV clips while retaining the original English audio. The default `original` variant and its expected plans remain unchanged; report each variant separately.

## Run the WhatsApp Agent sandbox

On a test account with **Settings → Agents**, create an agent and set `WHATSAPP_AGENT_TOKEN` locally. Send one synthetic message to that agent and run `npm.cmd run whatsapp:identify` before starting the poller. It prints only the agent and creator IDs for the two matching environment settings. Use a separate Notion sandbox for this experiment. Set `WHATSAPP_WORKSPACE_JSON` to one workspace object using the same field shape as Telegram, `WHATSAPP_ACCEPT_FROM` to the desired test start as an ISO instant, and `WHATSAPP_SUBSCRIPTION_ACTIVE=true` for the sandbox. Then run `npm.cmd run start:whatsapp-pilot`. The pilot sends exact confirmation commands as text. It shares the action journal and Gemini planner with Telegram. Initial live availability and provider responses still need verification.

Send `/history` in the private test chat to see recent actions for the current WhatsApp workspace. Check that a confirmed write appears as **Done** and changes to **Undone** after the undo command.

## Run the WAHA sandbox

1. Start WAHA with an API key and port `3000` published to `127.0.0.1:3010`. The paired local pilot uses GOWS; WEBJS remains an adapter option. Set the server’s `WAHA_BASE_URL=http://127.0.0.1:3010` so advertised media URLs match the app’s reachable WAHA origin. Link a dedicated WhatsApp demo account. From a second test account, send exactly `brAIn WhatsApp test` to it, then run `npm.cmd run waha:identify`. The command reports the unique private chat ID, including its `@c.us` or `@lid` suffix. It scans at most ten recent chats, five messages each, only after the session is `WORKING`, and rejects old, forwarded, quoted, outgoing, or ambiguous markers. [WAHA quick start](https://waha.devlike.pro/docs/overview/quick-start/)
2. In `.env`, set `WAHA_ENGINE=GOWS` for the current pilot, plus `WAHA_API_KEY`, `WAHA_TEST_CHAT_ID`, a random `WAHA_WEBHOOK_SECRET`, `WAHA_ACCEPT_FROM` as an ISO timestamp, and `WAHA_WORKSPACE_JSON` for a separate Notion sandbox. The code defaults to WEBJS when `WAHA_ENGINE` is omitted. Set `WAHA_SUBSCRIPTION_ACTIVE=true` for the test chat. `WAHA_SESSION` defaults to `default`. Use the synthetic workspace with a configured `GEMINI_API_KEY`.
3. Run `npm.cmd run start:waha-pilot`. Configure the WAHA session to send `message` events to `/webhooks/waha` on port `3101` with `config.webhooks[].hmac.key` set to the same webhook secret. From Docker Desktop, use `http://host.docker.internal:3101/webhooks/waha` and set `WAHA_WEBHOOK_HOST` to the host interface Docker can reach. Keep the service within the local test network. [WAHA webhook signing](https://waha.devlike.pro/docs/how-to/events/#hmac-authentication)
4. Send one synthetic agenda request and one clear meeting addition. Verify the single write and its `/history` entry, then send the exact **Undo** command in the reply and verify the history state changes. Test a forwarded message and verify no write. A signed webhook must match the configured chat and session and fall within the acceptance window. GOWS requires a consistent Go message identity and validated protobuf context before omitted false/zero fields can count as direct provenance. WEBJS requires an explicit non-forwarded flag. Both leave missing, conflicting, quoted or forwarded source data untrusted.

5. Repeat with a short Ogg voice note. The selected engine must supply its validated audio shape, a bounded duration, and a downloaded media URL. The loader rejects redirects, other origins, other session paths, oversize streams, and invalid Ogg Opus data before Gemini. Text and voice share the same encrypted recent chat, memory retrieval, write policy, action log, and undo. One real contextual voice reschedule and its exact generated Undo have passed the worker path below; voice creation and a bare `/undo` inverse remain unverified.

On 17–18 November 2026, the local WAHA 2026.10.1 GOWS session reached `WORKING`, with API authentication, dashboard and Swagger disabled, loopback port 3010, and a persistent session volume. A dedicated private LID chat is bound to the separate `WhatsApp Sandbox` and its four distinct Notion sources. A signed webhook sent from Docker to the ingress returned HTTP 204. The ignored `.runtime/` folder contains local pairing/configuration helpers; its pairing page at `http://127.0.0.1:3102/` refreshes the QR without exposing the API key to the browser.

Before the new meeting-time evidence guard, the real text “Завтра встреча в 3 с Месси” created one meeting for 19 November at 15:00 UTC+5. The next real command, “Перенеси встречу с месси в субботу5вечера,” moved the same Notion page to 21 November at 17:00 UTC+5. The action journal recorded applied results, scoped Notion reads verified the saved fields, and WAHA reported `ACK_READ` for the receipts. That historical create does not establish the current unqualified-hour policy. The subsequent live voice reschedule and Undo evidence follows below; the remaining channel acceptance steps are still open.

Four incoming voice attempts observed during setup stopped before Gemini because the GOWS audio context included `mediaDomainInfo` and the downloaded complete Ogg stream lacked an EOS flag. The adapter now validates the known media-domain fields, and the loader accepts a no-EOS stream only when its complete packet structure, exact source length and SHA-256 match the authenticated metadata. Local regressions cover malformed, truncated and mismatched files. Fresh normal-parser and media-loader checks subsequently accepted all four actual allowed voice notes, with durations of 3, 9, 6 and 5 seconds and validated source length, checksum and complete pages. The local readiness snapshot is in the ignored `.runtime/waha-readiness.json`.

A read-only contextual diagnostic used the actual 9,905-byte three-second clip. After an initial HTTP 503, Gemini heard “Перенеси встречу на завтра в 6 вечера,” used four recent chat turns, made one bounded meeting-memory read returning one candidate, and proposed an update with that retrieved target ID. A separate direct read-only probe on the same hash-verified clip also recovered the request correctly. Neither diagnostic made a Notion write or sent a WhatsApp reply; the contextual snapshot is in the ignored `.runtime/waha-voice-diagnostic.json`. These diagnostic results remain separate from the subsequent live worker acceptance.

At 2026-11-17T19:58:12Z, a fresh real WhatsApp voice request passed through the running worker. Its transcript in encrypted recent chat was “Перенеси встречу с Месси на воскресенье 7 утра.” The journal recorded an applied change, and a scoped Notion read verified that the same meeting page now held Sunday, 22 November, at 07:00 UTC+5. The exact WhatsApp receipt reached `ACK_READ`, and the owner confirmed receiving the reply. The incoming-message and outgoing-receipt timestamps differed by eight seconds in this one sample; this is not a latency distribution or an SLA result.

At 2026-11-17T19:58:49Z, the owner sent the full generated `/undo <action-id>:0` command. The journal changed to undone, a scoped Notion read verified that the same page was restored to 21 November at 17:00 UTC+5, and the outgoing Undone receipt reached `ACK_READ`; the owner confirmed the result. This passes live WAHA contextual voice rescheduling and its exact-command Undo. It does not claim voice creation. The shorter bare `/undo` route is implemented and unit-tested, but its live inverse has not yet been observed.
