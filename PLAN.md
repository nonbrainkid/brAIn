# brAIn rollout and scaling plan

## Google Workspace and the second brain

1. **Validate the service contracts.** Enable Calendar, Tasks, Docs and Drive in the pilot Google Cloud project. Bind the OAuth client to the redirect URI in [Google setup](docs/GOOGLE_WORKSPACE_SETUP.md). Use an authorized test account and synthetic records. A Google external app in Testing issues seven-day refresh tokens for these scopes, so successful test consent is a time-limited pilot setup. [Google refresh token expiration](https://developers.google.com/identity/protocols/oauth2/#expiration)
2. **Exercise the full workflow over Telegram.** Connect Google from the originating private chat. Capture a timed event, a due-day task, a text note and a voice note. Independently verify Calendar, Tasks and Docs state. Move the event using a short follow-up, complete the task, recall both notes, and exercise undo where supported. Confirm that eligible Notion reads and writes still work with the expected provider selection.
3. **Prepare the limited pilot.** Verify an HTTPS callback, account disconnect and erasure, end-user data disclosures, regional handling, and the model provider’s treatment of retrieved Workspace data. Cover reconnect after consent expiry or revocation. Verify Telegram’s distribution terms before enabling paid access. Advance to WhatsApp only for the capabilities and audience authorized by a supported route. [Google authorization policies](https://developers.google.com/identity/protocols/oauth2/policies) · [Google Workspace user data policy](https://developers.google.com/workspace/workspace-api-user-data-developer-policy) · [Telegram developer terms](https://telegram.org/tos/bot-developers#6-2-digital-goods-and-services) · [WhatsApp Third-Party Agents availability](https://faq.whatsapp.com/1050934623978152) · [Kazakhstan personal data law](https://old.adilet.zan.kz/rus/docs/Z1300000094)

### Acceptance record

| Area | Evidence to record |
| --- | --- |
| Configuration and migration | The current build passes, the new migrations apply to a disposable PostgreSQL schema, and existing Notion and Telegram paths pass their regressions. A readiness check exercises the same configuration that the running HTTP process and worker use. |
| Google authorization | Start in the bot, consent in the browser, confirm in the original chat, and verify the active subject. Exercise wrong-chat confirmation, replay, revoked refresh tokens, expired state, and restricted permission sets. |
| Calendar | Create a uniquely named event in the pilot calendar. Verify ID, date, timezone, and start time from a fresh provider read. Move it with a contextual reply and verify the same ID. Undo the move, confirm the inverse, then clean up the exact test ID. |
| Tasks | Add a uniquely named task with a due day and verify it in Tasks. Update or complete it and verify the changed field. Exercise an ambiguous task match and a retry after a provider timeout. Clean up the exact test ID. |
| Text and voice notes | Submit a text note and actual voice with filler words and a concrete fact worth preserving. Verify title, original transcript, the selected transformation, the per-user preference and any Docs copy. Recall a note by topic in a later message. Exercise all three modes and inspect the resulting text for factual changes or unauthorized extracted actions. |
| Authorization, safety and privacy | Check forwarded content, record text containing instructions, tenant isolation, duplicate requests, stale updates, and provider failures between local note save and Docs publication. Verify confirmed disconnection and erasure with a disposable identity, including removal of its live app-held data and preservation of the provider-owned objects. |
| Channel evidence | Record which steps went through live chat, local fixtures and live provider calls. Exercise WhatsApp Google or note paths independently before listing them as available there. Keep human RU, KK, EN and mixed-language samples separate from text-to-speech fixtures. |

Use disposable IDs and a recognizable test prefix for every new write. Read by ID during cleanup and verify removal or restoration. Keep proof in the private local runtime evidence folder with timestamps, redacted traces, build revision, and model. Save command-to-first-useful-reply, confirmation-to-provider-verified receipt and any observed failures. A live API call alone covers the adapter. A Telegram receipt plus the independent provider read covers the end-to-end write.

The offline build and tests run with `npm.cmd test`. For the suites that read `BRAIN_TEST_DATABASE_URL`, supply a disposable PostgreSQL connection with permission to create an isolated schema. Leave production credentials out of the test environment. The existing `npm.cmd run check:telegram -- --database --live` command verifies configuration and authenticated reads for its supported services. Use the separate acceptance record for Google OAuth and chat writes.

## Scale after dependable capture and recall

### Operate the pilot as one application

- Keep HTTP ingress, workers, the scheduler and PostgreSQL as independently deployable processes. Move the pilot from a local workstation to an always-available deployment when users depend on it. Run one polling owner per Telegram bot when polling. Use authenticated webhooks for horizontally scaled ingress. Scale workers from oldest-job age, per-channel queue delay, and available provider quota.
- Keep short-lived chat history, deliberate saved notes, and provider reads separate. Scope reads to the request and subject. The Google workspace remains the owner of events, tasks and Docs. Keep the local note store for text and speech users explicitly save. Google-origin content is subject to its use and retention terms. [Google Workspace user data policy](https://developers.google.com/workspace/workspace-api-user-data-developer-policy)
- Route an event, task or note to one selected destination. When local capture publishes a copy, track the two outcomes separately. Protect each provider operation with its supported idempotency, revision or reconciliation mechanism. Record an uncertain mutation and reconcile it before redispatch.
- Keep WhatsApp on a dedicated demo account while the linked-device route is experimental. Evaluate the official availability, inbound provenance, voice, proactive delivery, pricing, and operational requirements for the actual pilot cohort. Ask users which channel they prefer and measure onboarding completion and feature usage by channel. [WAHA repository](https://github.com/devlikeapro/waha) · [WhatsApp Business Messaging Policy](https://whatsappbusiness.com/policy/)

### Add capacity from observed load

| Stage | What to change when the evidence calls for it |
| --- | --- |
| Personal demo → 5–10 users | Establish OAuth renewals and backup restore, collect first-action and reply timing, and capture the daily model and Google quota budget. Measure end-to-end note fidelity and undo, using real human voice and the actual deployment. |
| Repeatable paid use | Add worker replicas if queue wait drives latency and database and provider limits have headroom. Isolate quotas and cooldowns by provider and user. Measure mixed audio and text bursts, failed and duplicate writes, background job delays, reconnect rate, and attributable cost. Cap concurrency with provider backoff and jitter. |
| Cross-channel and broader integration | Link Telegram and WhatsApp identities to a single internal user with an explicit opt-in and ownership proof. Serialize writes per user across channels, dedicate one notification route per user, and verify tenant isolation and deletion across services. Expand connectors according to repeated user jobs and requested scopes. |
| Larger daily volume | Add token-efficient retrieval, layered model selection, and asynchronous publication based on measured bottlenecks. Consider a separate queue or provider-specific worker pools when queue locking, database contention or blast radius warrants the extra components. Test with a known cohort and a rollback path before increasing the rollout. |

Illustrative capacity check for planning: 1,000 daily active users × 12 chat inputs per day × 1.5 model calls per input requires 18,000 model calls per day. If 20% arrive within 30 minutes, that window averages 2 model calls per second before retries and media handling. Replace the assumptions with observed channel peaks and calls per successful command. Compare the result against the connected project’s actual daily and burst quotas and per-user Calendar limits. Measure p50 and p95 separately for text, voice, reads and writes. [Calendar usage limits](https://developers.google.com/workspace/calendar/api/guides/quota) · [Drive usage limits](https://developers.google.com/workspace/drive/api/guides/limits)

### Product gates

- Grow only after users complete onboarding, return for repeated workflows, and demonstrate they can find or undo actions. Keep the 90% first-pass, 5-second median reply and 60% month-two paid-retention targets visible. Define the time window, evidence source and sample size for each reported result.
- Report cost per successful action and per active user alongside provider token counts. Include retries, voice processing, channel delivery and hosting when estimating margin. Benchmark a cheaper planner or routed fallback on the same multilingual and safety corpus before switching.
- Expand from capture, recall and confirmed actions toward a personal JARVIS. Every new integration should let the user complete a specific job, retain visibility into changes and control access.
