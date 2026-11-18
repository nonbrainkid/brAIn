# brAIn first three days

## Revised MVP channels and first build

Telegram Bot API is the first live route. Verify the paid pilot’s off-platform activation flow under Telegram’s terms for digital services. The bot has status and access handling. WhatsApp remains an MVP development stream. Evaluate WhatsApp’s official Third-Party Agents route on a Kazakhstan test account. WAHA is the quickest unofficial HTTP prototype for a dedicated demo account and synthetic chats. WhatsApp can restrict linked sessions and change its web protocol. Keep pilot access independent of that session. Baileys is a TypeScript WebSocket library. whatsapp-web.js wraps the web app with Puppeteer. Use one adapter boundary for all three options. [Telegram Bot API](https://core.telegram.org/bots/api) · [Telegram bot developer terms](https://telegram.org/tos/bot-developers#6-2-digital-goods-and-services) · [WhatsApp Third-Party Agents](https://faq.whatsapp.com/1050934623978152) · [WAHA](https://github.com/devlikeapro/waha) · [Baileys](https://github.com/WhiskeySockets/Baileys) · [whatsapp-web.js](https://github.com/wwebjs/whatsapp-web.js)

Route authenticated webhooks to an encrypted Postgres inbox. Deduplicate on provider, bot/account, and event ID. Run HTTP ingress separately from workers. Claim work with a lease, serialize an identity’s events, expire stored content, and use retries with bounds. Use the same tenant and policy interfaces for both channels. Bind provider identities to an internal user via explicit expiring account linking. Route proactive messages to one opted-in channel to avoid duplicate reminders.

The first build accepts private Telegram text, voice references and button callbacks, normalizes them into the shared event format, and enqueues them before acknowledging intake. It includes the write decision policy and a worker that replies with onboarding status. Notion writes, media transcription, scheduled delivery and WhatsApp pairing are successive integration steps. Run the live acceptance tests for each channel.

## Day 1 — Freeze scope, interfaces, and launch gates

- **Product and channel.** Confirm the behavior in [SPEC.md](SPEC.md). Check Cloud API eligibility with the exact paid Notion productivity use case and Kazakhstan recipient numbers. Check separately whether the limited WhatsApp Third-Party Agents platform supports the cohort, voice, and proactive delivery. Record the provider evidence and the go/no-go decision. If a WhatsApp path is still unresolved, use the local chat adapter and keep the real-channel acceptance test open. [Meta AI Provider guidance](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing/ai-providers) · [WhatsApp Third-Party Agents availability](https://faq.whatsapp.com/1050934623978152)
- **Notion.** Freeze the schema and use a public OAuth integration with a dedicated template root. Notion permits direct OAuth authorization once the app is configured. Marketplace listing is a separate step. Test the first install, repeated OAuth, template duplication, and revoked access in a sandbox as soon as credentials are available. [Notion OAuth](https://developers.notion.com/guides/authorization/overview)
- **Security.** Map the data, region, retention and training settings for brAIn, Meta, Notion, the LLM and transcription providers. Use that map to start the one-page threat model and identify any unresolved storage or transfer questions before real data. Cloud API launch also needs a published privacy policy and a clear human support contact. [Kazakhstan personal data law](https://old.adilet.zan.kz/rus/docs/Z1300000094) · [Meta data privacy and security](https://developers.facebook.com/documentation/business-messaging/whatsapp/data-privacy-and-security) · [WhatsApp Business Messaging Policy](https://whatsappbusiness.com/policy/)
- **QA.** Label at least 60 RU/KK/EN/mixed fixtures with reference dates and zones, expected tool and argument tuples, expected clarifications, and allowed side effects. Include realistic voice transcripts and actual audio samples, stale records, ambiguous times and names, and untrusted text with instructions. Use synthetic content.
- **Exit evidence.** Spec, decision log, validated contracts below, labeled evals, and an explicit supported-channel or local-only decision. Start implementation after this review.

## Day 2 — Integrate the first text write

- **Backend** builds the tenant-scoped Postgres schema, subscription interface, durable inbound dedupe, pending proposals, worker, action log, and outbox. Recheck access before fetching media, applying changes, and sending proactive messages. Persist action intent before calling Notion.
- **WhatsApp** implements the transport contract and verifies the Cloud API webhook and delivery rules using fixtures. **Notion** implements OAuth, template binding, and query/read/update for one seeded meeting. Use local fixtures for unavailable providers and keep evidence of the difference.
- **Agent core** parses “Move the call with Asan to Thursday at 15:00” and proposes a change to one tenant-owned meeting. Backend applies an unambiguous reversible reschedule directly after comparing the target. Risky changes require a one-use, expiring approval for that chat and exact proposal. The receipt follows provider verification.
- **Exit evidence.** Text → policy → Notion adapter → verified receipt and audit. Use a cancellation to exercise the Confirm path. Exercise inactive access, duplicate delivery, replayed confirmation, and changed target checks. Report the adapter and environment used.

## Day 3 — Prove undo, exercise voice and reminder delivery

- Complete the reschedule and undo through real Telegram and sandbox Notion once credentials are available. Run the same acceptance on WhatsApp when a supported route is verified. Test retry after an uncertain write, stale undo against a direct Notion edit, and replay of the same confirmation.
- Run one code-switched audio brain dump through transcription, grouped approval, and per-item results. Exercise one ambiguous follow-up. Run a reminder and briefing through the scheduler with changed/cancelled meetings, opt-out, subscription expiry, and the closed messaging window. Use approved templates for any eligible real sends.
- **Exit evidence.** Stage report with demos, eval counts and exact-match rate, safety failures, first-response and confirmed-write latency, logged provider usage, and the next owner action if any. Expand to full CRUD, onboarding, queries, and the paid-pilot acceptance checklist in the following days.

## Contracts to freeze before code

| Boundary | Contract and ownership |
| --- | --- |
| Transport → backend | Verified inbound event ID, provider timestamp, sender reference, event kind, forwarding provenance when available, and a short-lived encrypted content reference. Backend resolves the tenant and durably deduplicates before acknowledging. Delivery events contain IDs and status. Outbound requests identify the recipient, purpose, expiry, and reply/template form. |
| Backend → transcription and parser | Transcriber accepts scoped audio and returns text. Parser gets the utterance, user locale, IANA timezone and reference time, and bounded read-only context as needed. It returns a typed query, proposed operations, or one clarification. Provider usage accompanies both outputs. External content can supply facts but carries no authority. |
| Policy → Notion executor | The backend resolves record IDs against the tenant’s data sources. Approved writes have a stable per-item action ID, exact fields, and expected record state. The Notion adapter returns `applied`, `conflict`, `failed`, or `unknown` with supporting metadata. Reconcile `unknown` before retrying. Log structured per-item outcomes, including partial batches. |
| Undo → Notion executor | A successful action can expose a one-use button for its exact inverse. Recheck subscription, ownership and current fields. Take an encrypted, expiring before/after snapshot of touched fields. Archive created items when safe. Do not overwrite a detected newer edit. Notion reads and writes remain separate calls, so document the direct-edit race. |
| Scheduler → delivery | Derive reminders from current meeting versions, including direct edits through reconciliation of upcoming meetings. Key jobs by tenant, purpose and occurrence. Recheck active access, opt-in, current state, expiry, the service window and template approval. Align provider TTL with the message’s useful life. Record delivery status and reconcile ambiguous sends before retrying. |

The fixed data sources are **Meetings** (title, start/end, status, People), **Tasks** (title, due date, status, optional People link), **Notes** (title and short text), and **People** (display name and aliases). Use a stable creation action ID for automated creates. Discover and validate IDs inside the duplicated template, then keep the binding tenant-scoped. Queue Notion requests by connection and honor workspace, connection, and endpoint limits and `Retry-After`. [Notion request limits](https://developers.notion.com/reference/request-limits)

Map Cloud API business-scoped user IDs and their portfolio to an internal tenant ID. Phone numbers are optional. Include an inbound fixture with no phone number. Capture WhatsApp delivery status and meter delivered-message fees as applicable. [Meta business-scoped user IDs](https://developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids) · [Meta messaging and delivery](https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/send-messages)

## Decision log

| Decision | Rationale |
| --- | --- |
| MVP executes clear, reversible single-record commands directly. | Ambiguous commands get one question. Cancellations and multi-item writes require approval. Undo remains available. |
| Kazakhstan launch requires a verified WhatsApp route. | Technical access and policy eligibility are separate. Keep core development moving through a transport interface and synthetic fixtures. |
| Use one fixed Notion template and a Postgres-backed queue. | Fixed data sources bound access and make tool behavior testable. A single database simplifies pilot operations. |
| User data remains in their Notion. | Disconnect, export guidance, and deletion of brAIn-held data remain available after deactivation. Deletion clears pending jobs and provider access, preserves user-owned pages, and follows documented backup retention. |

## Owner dependencies

- Meta Business verification status and access to the business portfolio, WhatsApp Business Account, app and dedicated business number if Cloud API is supported. If Meta requires an account-holder request, Daniyal submits the exact use case for eligibility. For the limited Third-Party Agents path, the owner can verify whether the official feature is available on a Kazakhstan test phone.
- Access to a public Notion OAuth integration and a dedicated test workspace. Configure the agreed callback URL and provide credentials through the environment secret store.
- A test project and provider credentials for the LLM and transcription, delivered through the environment secret store.

After each stage, report what shipped, what failed or stayed blocked, metrics, what happens next, and any decision only the owner can make. Every prompt or model change reruns the eval suite. Feature completion requires real Notion evidence and real chat evidence for each shipped channel, a covered eval, a visible action log, and a verified inverse for reversible writes.

Measure onboarding from the first active onboarding step to the first successful user action. Track command-to-first-useful-reply and approval-to-verified-result separately for text and voice. Score exact parsing on actionable evals, first-pass success on real supported commands, and safety assertions across the full suite. Keep a per-tenant usage ledger for LLM tokens, transcription duration and WhatsApp delivery fees.
