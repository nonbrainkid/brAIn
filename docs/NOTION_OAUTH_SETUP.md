# Finish Notion self-serve onboarding

Operator handoff, checked against the application on 18 November 2026. The public OAuth client, callback and clean template are configured; real consent, token exchange and template copy reached the localhost callback, and the four-source binding activated at 2026-11-17T22:05:19.667Z. The later real Telegram OAuth-copy acceptance passed on `gemini-3.1-flash-lite` and the memory-grounded protocol: creation/inline Undo, another creation/short-reference reschedule/Undo, and `/connect` reporting already connected without changing the active binding. Both disposable chat-test records were verified inactive. The original manual Sandbox was restored at 23:15:32Z and remains primary, preserving existing memory. The owner confirmed the intended bot is brAIn.

## Prepared configuration and remaining acceptance

With the owner's authorization, the orchestrator created a new **brAIn OAuth** integration with **Any workspace** installation scope and saved all three values below in the ignored project `.env`. The content capabilities are **read content, insert content, and update content**. The HTTP listener and Telegram worker have loaded the configuration, and the readiness checker passes. Missing OAuth configuration is resolved; passing checks does not establish a completed authorization. Keep credential values in the ignored environment or deployment secret store, never in chat, screenshots, command output, or this document.

| Variable | Where it comes from |
| --- | --- |
| `NOTION_OAUTH_CLIENT_ID` | Configured from the new OAuth integration's Configuration tab. |
| `NOTION_OAUTH_CLIENT_SECRET` | Configured from the same integration's client secret. An existing internal integration token is not this secret. |
| `NOTION_OAUTH_REDIRECT_URI` | Configured as `http://localhost:3000/oauth/notion/callback`, matching the registered local callback. |

A **public, duplicable template page URL** is also saved in Notion's template option. This URL is an integration setting, not another application environment variable. Neither working sandbox was published.

The separate [empty brAIn OAuth template](https://cream-salmon-16b.notion.site/brAIn-OAuth-Template-empty-41bf3a4708b0812db428c5ef0bbf7645) is published. It contains one explanatory paragraph and no databases or personal records; duplication is enabled and search-engine indexing is disabled. General access is **Anyone on the web with the link → Can view**. That additional access setting resolved a disabled template picker even though the Site was already published. The public URL is saved in the integration's enabled template option. The local preparation snapshot is `.runtime/notion-template-preparation.json` and contains no credential values. A real OAuth copy now has a confirmed four-source account binding. Keep the published source page clean and both working sandboxes private.

The prepared integration is available in the [Notion developer portal](https://app.notion.com/developers/connections). Its Any workspace scope was selected at creation. Marketplace submission or review is separate from starting this authorization. [Notion authorization setup](https://developers.notion.com/guides/authorization/overview)

The three enabled content capabilities match the implementation: it reads schemas and records, creates the four databases and records, and updates or archives records. [Notion connection configuration](https://developers.notion.com/guides/get-started/public-connections)

## Use the right connection and template

| Setup | Supported path in this repository |
| --- | --- |
| Blank parent page shared with an internal integration, plus its static token | Operator-managed provisioning and manual workspace bindings. This is the existing sandbox path. It does not provide OAuth client credentials. |
| Public or selected-workspace OAuth integration with a template option | Self-serve `/connect` onboarding. Each tester authorizes a duplicated template in their own workspace. |
| OAuth consent that only selects existing pages | Rejected by the current application: the token response must contain `duplicated_template_id`. |

The published page URL is already saved in the integration's **Notion URL for optional template** setting. The tester must still choose **Duplicate template** during real consent. Notion then duplicates that page, shares the copy with the integration, and returns its ID. [Notion template authorization](https://developers.notion.com/guides/authorization/overview#prompt-for-a-connection-with-a-notion-template-option)

The copy becomes the root for all four application databases. The callback creates missing databases and validates existing ones. A truly empty duplicated page is supported; a prepared, checked template makes the installed schema easier to inspect. A private blank page link supplied for manual provisioning cannot substitute for the OAuth template setting.

The current acceptance uses the clean one-paragraph template. No additional provisioning of that published source page is needed: the authorized duplicate is where the callback creates the four databases below.

The exact resulting schema is:

| Direct child database title | Required properties |
| --- | --- |
| `brAIn Meetings` | `Name` title; `Details` rich text; `brAIn Action ID` rich text; `When` date; `Status` select; `People` relation. |
| `brAIn Tasks` | `Name` title; `Details` rich text; `brAIn Action ID` rich text; `Due` date; `Status` select; `People` relation. |
| `brAIn Notes` | `Name` title; `Details` rich text; `brAIn Action ID` rich text. |
| `brAIn People` | `Name` title; `Details` rich text; `brAIn Action ID` rich text; `Aliases` rich text. |

Each database must have exactly one data source. Both `Status` properties must be **select**, with exactly `Open`, `Done`, and `Cancelled`. Both `People` relations must be one-way (`single_property`) and point to the **data source** of `brAIn People` in the same duplicated copy. Database and source IDs are distinct concepts. Duplicate active database titles under the root, missing/incompatible properties, archived resources, or relations pointing to the original template fail validation. OAuth always includes People; the provisioning CLI's `--legacy` option does not apply to OAuth.

## Callback and local startup

The exact callback is **`GET /oauth/notion/callback`**. The local test uses the saved localhost URI below. For a hosted deployment, configure a URI such as:

```dotenv
NOTION_OAUTH_CLIENT_ID=<OAuth client ID>
NOTION_OAUTH_CLIENT_SECRET=<OAuth client secret>
NOTION_OAUTH_REDIRECT_URI=https://<operator-controlled-host>/oauth/notion/callback
HTTP_HOST=127.0.0.1
PORT=3000
```

The authorization request and token exchange both use that same URI. Match the scheme, host, port and path exactly. Do not add query parameters, credentials, or a fragment. Forward the public HTTPS callback to this HTTP listener. Suppress OAuth callback query strings in proxy access logs because they contain temporary codes and state.

For this browser on the same development computer, Notion accepted and saved **`http://localhost:3000/oauth/notion/callback`** in its configuration UI. The UI rejected the HTTP `127.0.0.1` form, although the application's validator permits loopback IPs. Actual consent reached the registered localhost callback and returned a confirmation code. This is local callback evidence, not public hosting. Loopback opened on a phone points to the phone; use an operator-controlled HTTPS address for a mobile test. If changing the port, update the registered callback, `PORT` and environment URI together.

`PUBLIC_ORIGIN` is needed for this repository's Telegram **webhook registration/check**, not for OAuth while Telegram continues long polling. The OAuth callback takes its address from `NOTION_OAUTH_REDIRECT_URI`. Keep the existing poller for this acceptance; do not run `telegram:register` or start a second poller.

Run the preparation/check commands in the project directory:

```powershell
npm.cmd run build
npm.cmd run migrate
npm.cmd run check:telegram -- --database
```

Migration `006_notion_connections.sql` creates the three OAuth tables; the migration command applies all current migrations. The local worker and HTTP process have already been restarted with all three OAuth settings. For a later restart, start the HTTP process only if absent:

```powershell
npm.cmd run start:http
```

For a later worker restart, run `npm.cmd run start:worker` in its terminal. Keep the existing `npm.cmd run start:telegram-poll` process running; start one only if none exists. All three processes must use the same bot account, database, and encryption key. Partial OAuth configuration causes startup failure; all three OAuth variables must be provided together.

Check the HTTP listener and then the existing read-only provider checks:

```powershell
Invoke-RestMethod http://127.0.0.1:3000/healthz
npm.cmd run check:telegram -- --database --live
```

The listener is running. `npm.cmd run check:telegram -- --database --live` passes all final checks, including the active database grant, Telegram authentication/polling mode, model metadata and Notion schemas. A check without `--database` reported no environment-seeded users and did not account for that active database grant; use the database mode for this state. The frozen source passed 353/353 local tests. The earlier native-enabled OAuth run passed 8/8 with one real PostgreSQL scenario; the privacy/profiles run passed 6/6 with two real PostgreSQL scenarios. Those are three actual native database scenarios across the runs, not fourteen extra unique native tests or a total to add to 353. The active four-source binding was also verified through scoped `onboarding.get(owner)`; real token rotation has not been observed.

## Current local acceptance and temporary manual switch

The owner authorized OAuth setup and completed browser consent. An earlier checkpoint after the callback showed no connection; the cause of the reported new-link loop was not proved. Source changes now make `/connect` state-aware and add an inline “Подтвердить Notion” button. A valid pending confirmation is resumed with its original expiry rather than replaced. A connected account reports its state; changing workspace requires `/disconnect` first. Fresh callback completion may attempt one button notification; replayed callback recovery keeps the same fallback without repeating that send. The changes are deployed, and the later scoped database read confirmed activation recorded at 22:05:19.667Z with no pending confirmation. This does not attribute the earlier loop to a particular user action.

Scripted OAuth-copy CRUD acceptance first passed 3/3 using real providers, with cleanup of two disposable records and no Gemini or chat. That evidence remains separate in `.runtime/oauth-copy-crud-acceptance.json`.

The later operator-controlled Telegram chat test routed the owner to the OAuth copy. A Russian command created meeting A at 16:30, and inline Undo reversed it. Meeting B was created at 16:30; a short Russian reference then moved the same page to 17:15 on the same date, and Undo restored 16:30. Both QA records were later verified inactive. `/connect` reported already connected while the active OAuth binding remained unchanged. This used the actual running Gemini 3.1 model and memory-grounded protocol. Evidence is `.runtime/telegram-oauth-chat-acceptance.json`, with a cropped real-chat image in `.runtime/telegram-oauth-chat-proof.png`.

The operator restored the original manual Sandbox mapping at 23:15:32Z and restarted the services on the frozen 353-test source. That original workspace remains primary to preserve existing conversational memory; the tested active OAuth copy is separate. `.runtime/oauth-test-switch-state.json` records `restoreRequired: false`. The final readiness command passed, WAHA returned HTTP 200 with `WORKING`, and queues were empty at that checkpoint. Scoped binding evidence remains in `.runtime/notion-oauth-live-acceptance.json` and `.runtime/oauth-live-status.json`.

Native Telegram settings, history and inactive-access UI checks passed, with notification preferences restored off. Both the original manual workspace and its memory are preserved. The running Telegram worker and WAHA pilot use the explicit `gemini-3.1-flash-lite` setting after the Gemini 3.5 daily quota stopped testing. The replacement model's 95/99 baseline text result, 5/5 reference-audio result, separate grounded core/recovery runs and actual chat measurements are recorded in `ARCHITECTURE.md`. The later structural change affects only memory-enabled schemas; unchanged no-memory requests preserve those baseline scopes. No automatic failover or billing upgrade was enabled.

The current owner is already the authorized tester. For a different tester, use someone **absent from `TELEGRAM_WORKSPACES_JSON`**: they send `/whoami` privately, then the operator grants access with:

```powershell
npm.cmd run access:manage -- telegram <new-tester-sender-id> active
npm.cmd run access:manage -- telegram <new-tester-sender-id> status
```

Use the sequence below for an unmapped tester or an operator-controlled OAuth routing test. The currently restored manual owner mapping returns an operator-managed-connection notice; sending `/connect` alone does not select the separate OAuth copy.

1. Send `/connect` when continuing the current test. With no active or recoverable pending grant, expect a fresh Notion authorization link; open it within 10 minutes. A valid pending grant shows its confirmation again, and an active connection reports already connected.
2. For a new grant, choose the intended workspace, then **Duplicate template** and authorize. The callback preserves `/connect <one-time-code>` as a fallback and a fresh completion attempts the inline Telegram confirmation notification.
3. Tap **Подтвердить Notion** in the same private brAIn chat, or send the complete fallback command within its original 10-minute window. Expect `Notion connected`, then `/settings` showing connected. Reusing the consumed code must not replace the connection. If the button did not arrive, `/connect` resumes a valid pending confirmation.
4. Send `/timezone Asia/Almaty`, then a disposable instruction such as `Add a meeting called OAuth acceptance test on 2030-01-02 at 15:00`. Expect one matching meeting in the duplicated copy and an Undo button. Clear direct instructions use the normal automatic write policy. Click Undo and verify the synthetic meeting is archived.
5. Run `npm.cmd run check:telegram -- --database --live` again. Expect the stored connection to be discovered and its four data-source schemas checked.
6. Send `/connect` again and verify it reports already connected. To test a different copy, `/disconnect` first, then complete a new consent/template-copy/chat-confirmation cycle. Verify that a consumed older code cannot replace the new binding. Earlier copies remain user-owned pages; the application does not delete them during reauthorization.
7. Send `/disconnect`. Expect `Notion disconnected` and `/settings` showing unconnected. A subsequent ordinary action must ask to connect, with no new write. Notion pages remain; remove the integration grant in Notion settings separately if desired. Remove only the named synthetic copies after inspecting them.

Browser consent permits template duplication and setup: the callback may create databases or add missing People relations **before** the final chat confirmation. That chat confirmation binds the verified copy to the requesting Telegram identity. It is not a confirmation for each later calendar action. Templates containing real records would duplicate those records too, which is why the preparation page must be empty of user data.

The latest temporary test has already been restored and its services restarted. For a future temporary test only, if its switch state requires restoration, the operator can restore the owner's original manual mapping using the prepared helper, then restart the Telegram worker and scheduler so they reload it:

```powershell
node .runtime/oauth-test-switch.mjs restore
```

The helper merges the original manual mapping back into the current environment without replacing the new OAuth settings. Do not print or copy the environment backup; it contains credential values. The poller does not need to be duplicated or reconfigured for this restore.

## If a step fails

| Observed result | Next concrete check |
| --- | --- |
| Self-serve setup unavailable | All three OAuth variables must be present in the running worker; restart after editing the ignored environment. |
| Callback 404 | Confirm the HTTP process loaded OAuth configuration and the proxy preserves `/oauth/notion/callback`. The route is absent when OAuth is disabled. |
| Callback cannot be reached | Check `/healthz`, listener port, public HTTPS forwarding and the exact registered URI; mobile loopback cannot reach this PC. |
| Browser says it could not connect | Start a fresh `/connect`; check active entitlement, template duplication choice, integration capabilities, four-source schema and provider availability. The callback intentionally returns a generic error. |
| Template picker says the page is no longer public | Check the template's General access is Anyone on the web with the link, Can view, as well as Site publication and Duplicate as template. Site publication alone did not enable the observed picker. |
| Connection code invalid or expired | Use the same private chat and original confirmation window. `/connect` checks the current connection or resumes a valid pending confirmation; `/disconnect` then `/connect` deliberately restarts setup. |
| Workspace already bound to another account | Authorize a distinct template copy. The code rejects overlapping root/source/bot bindings and reserved manual data sources. |
| `/disconnect` asks for the owner | This sender has a manual mapping, as currently restored for the owner. Use a separate unmapped tester or an explicit operator-controlled OAuth routing test. |

OAuth configuration, real consent/token exchange/template copy, callback delivery, the active four-source binding, scripted provider operations and real chat create/reschedule/Undo with cleanup are verified. Repeated `/connect` reporting already connected is also verified. A full disconnect/re-authorization cycle and real token rotation remain unobserved. The original manual Sandbox remains primary, and restoration is complete. This local acceptance does not establish public hosting, real human KK/mixed voice accuracy or full-MVP completion. Generation cost rates remain unset and total cost to serve is unknown, not zero.

Implementation references: [`notion-oauth.ts`](../src/notion-oauth.ts), [`telegram-notion-commands.ts`](../src/telegram-notion-commands.ts), [`webhook.ts`](../src/webhook.ts), [`http.ts`](../src/http.ts), [`provision-notion.ts`](../src/provision-notion.ts), [`telegram-notion.ts`](../src/telegram-notion.ts), [`worker.ts`](../src/worker.ts), and [`check-telegram.ts`](../src/check-telegram.ts).
