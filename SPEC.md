# brAIn MVP specification

**Goal.** Give Kazakhstan-based founders and business owners a voice-first chat assistant that keeps their Notion current. Target 5–10 paying pilot users. Start on Telegram and add WhatsApp when a supported route is verified. Test WhatsApp preference among founders around 30 and Telegram among younger users. Let everyone choose their channel. Reply briefly in Kazakh, Russian, English, or the user’s mix.

## User experience

- **Onboard.** Daniyal flips `subscription_active` after external payment. Active users connect through Notion OAuth, duplicate the fixed Meetings, Tasks, Notes and People template, and choose timezone and language. Inactive users get an access notice and retain their Notion, export guidance and deletion support.
- **Capture and query.** Text and voice create, edit, move or cancel meetings, create or complete tasks, shift deadlines and capture quick notes. One voice note can propose a batch including named contacts. Reads answer directly from the agenda, overdue tasks and recorded meeting history.
- **Act, confirm and undo.** Execute clear, direct, reversible single-record commands such as “add a call with Asan Friday at 15:00.” Reply after Notion verifies the write and offer undo. Ask one question if the date, time, or record is ambiguous. Require approval for cancellations, explicit bulk edits and multi-item writes. Forwarded content supplies facts. A direct instruction is required to use those facts to act.
- **Remind.** Send an opted-in morning briefing and configurable meeting reminders to active users. Recheck consent and current meeting state at dispatch. Outside Cloud API’s 24-hour window, use an approved template. [WhatsApp Business Messaging Policy](https://whatsappbusiness.com/policy/)

## Implementation decisions

1. **TypeScript, Fastify and Zod** share runtime contracts across webhooks, OAuth, workers and models.
2. **Postgres and a Postgres-backed queue** keep credentials, jobs, audit and usage in one operational dependency.
3. **Typed interfaces** let us replace channel, Notion, transcription, subscription and model adapters. Use a low-cost parser first and escalate selectively.

Bind OAuth and the four data sources to the tenant. Encrypt tokens and short-lived content. Keep plaintext messages and voice out of durable storage and logs. Treat forwarded text and Notion content as data. The model proposes typed operations. Application policy authorizes writes, deduplicates events and logs outcomes. [Notion OAuth](https://developers.notion.com/guides/authorization/overview)

## Assumptions and launch evidence

- **Eligibility and privacy.** Kazakhstan is absent from Meta’s published Cloud API markets for general-purpose assistants. Verify how Meta classifies the fixed Notion use case and whether an official path supports voice and proactivity for the cohort. Use synthetic fixtures meanwhile. Verify storage and cross-border data flows before real user data. [Meta AI Provider guidance](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing/ai-providers) · [Kazakhstan personal data law](https://old.adilet.zan.kz/rus/docs/Z1300000094)
- **Acceptance.** Require real chat and Notion tests per shipped channel, visible audit and undo, a one-page threat model, 60+ multilingual evals with ≥90% exact parsing, zero unauthorized writes, and zero observed data loss or corruption.
- **Pilot metrics.** First action <3 min, ≥90% first-pass commands without clarification, p50 response <5 s, and per-user model, transcription and WhatsApp costs. Advance after ≥60% month-two paid retention.

**Outside the MVP.** Billing, pricing, hard deletes, open-ended bulk edits, Google Calendar, third-party messages, arbitrary Notion schemas and dashboards.
