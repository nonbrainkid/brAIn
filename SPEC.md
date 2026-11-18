# brAIn MVP specification

brAIn is a voice-first personal assistant for founders and operators. A user can dictate a thought, turn a commitment into a task or calendar event, and ask about it later in the same chat. Start with Daniyal’s own workflow, then invite 5–10 paid pilot users once the live acceptance and launch gates pass. Reply in Kazakh, Russian, English, or the user’s mix.

## Capture and recall

| User need | MVP behavior |
| --- | --- |
| Add a meeting or ask what is coming up | With Google connected, use the authorized Google Calendar for supported event operations and agenda reads. Resolve dates and times in the user’s timezone. Present the calendar and local date/time in the receipt. |
| Capture a commitment or check what is due | With Google connected, use Google Tasks for supported task operations. A Google Tasks due date is a day. Keep a specific clock time on a Calendar event when the user wants a timed block. [Google Tasks due dates](https://developers.google.com/workspace/tasks/reference/rest/v1/tasks) |
| Save a text or voice note | Save the original text or heard transcript and the chosen presentation of the note as distinct values under the user’s account. Publish a Google Doc for the note when Google is connected. Report the local capture and any incomplete Docs operation accurately. |
| Find a past thought or commitment | Search a bounded set of the user’s notes or authorized provider records. Answer with the source when available and ask a targeted question if several records fit. Retain brief conversation context for references such as “it” or a short reply to a clarification. |
| Continue using Notion | Keep the existing Notion connection and its Meetings, Tasks, Notes and People records. When Google is selected for new events and tasks, write once to the chosen destination. Preserve the user’s access to existing provider records. |

Note presentation is configurable. `verbatim` preserves the text or heard transcript. `clean` removes disfluencies, repetitions and false starts while keeping the original substance. `polished` also organizes the thought for clarity. Preserve names, numbers, dates, uncertainty, and decisions across transformations. A note can contain ideas, decisions, or potential action items. Saving it alone never schedules events or creates tasks mentioned in its body.

## Chat, authorization and side effects

- **Connect.** An active Telegram user authorizes Google through the browser and finishes linking in the originating private chat. Google Calendar, Tasks and app-authorized Docs have separate resource boundaries. Notion onboarding remains independent.
- **Act.** Carry out a clear, directly requested, reversible single-record write, then reply with the verified result and an undo action where supported. Ask a single focused question about an ambiguous target or time. Apply existing approval rules for cancellations and multi-item proposals. A direct user instruction is required for a forwarded message to authorize an action.
- **Remind.** Existing opt-in Telegram meeting reminders and daily briefings recheck consent and current source state at dispatch. Treat new scheduling sources as separately verified capabilities.
- **Choose a channel.** Telegram is the primary integration and onboarding route. WhatsApp is a separate pilot transport with its own feature and eligibility checks. Channel preference by age is a research hypothesis. Every participant chooses the channel they want.
- **Control data.** Offer disconnect and account-data erasure. Provider-owned records remain in their respective services. Encrypt saved transcripts, notes and credentials. Process audio for the request and retain the heard transcript for a deliberately saved note. Bound provider reads to the user’s authorized context.

## Scope and evidence

- **Google ecosystem.** This release covers Calendar, Tasks, and Docs through Drive. Keep Drive access scoped to app-authorized files. Add other Google products in response to specific workflows and their OAuth scope requirements. [Drive scopes](https://developers.google.com/workspace/drive/api/guides/api-specific-auth) · [Workspace user data policy](https://developers.google.com/workspace/workspace-api-user-data-developer-policy)
- **Acceptance.** Verify the actual chat and provider combination for each claimed workflow. Test unauthorized destinations, duplicate delivery, ambiguous matches, provider timeouts, stale undo, confirmed cleanup, raw-to-edited note fidelity, and recall by another user being denied. Label synthetic audio and real human voice separately.
- **Pilot measures.** Track first action within 3 minutes, first-pass success of at least 90% for supported commands, median reply within 5 seconds, month-two paid retention of at least 60%, and attributable costs. These are targets. Keep provider authorization, regional data handling and production rollout evidence in [PLAN.md](PLAN.md).

The product vision is a personal JARVIS that each user can reach through their own tools and language. The first test of that vision is whether users reliably capture, find and act on real commitments with control over their data.
