# Access: whitelist, Demo Day window and guests

brAIn has three kinds of senders in a Telegram private chat.

| Tier | Who | What they get |
| --- | --- | --- |
| member | In the whitelist (owner grant, pilot invite, env list) or has a paid Stars period | Everything |
| guest | Not a member, while the Demo Day window is open | The private agent, with request limits |
| none | Not a member, window closed or not configured | The closed-pilot reply with their code |

## Whitelist from Telegram

Set `TELEGRAM_OWNER_ID` to the owner's numeric Telegram ID. Unset disables the commands.
The owner is recognised only by that number from the update, never by a username (anyone can rename themselves to imitate a username).
The commands work only in the owner's own private chat with the bot. For everyone else they do not exist: the message goes the normal way (guest reply or agent).

- `/access_add <id>`: permanent member access.
- `/access_remove <id>`: remove access. The owner cannot be removed.
- `/access_status <id>`: member, guest-for-now or no access.
- `/access_list`: number of members and their IDs, plus the demo window state (open or closed, end time in Asia/Almaty, number of guests, guest requests used out of the total limit).

IDs must be plain numbers (`/^[1-9]\d{0,19}$/`). Access changes are logged without IDs.

## Whitelist from the CLI

```
npm run access:manage -- telegram <id> active|inactive|status
npm run access:manage -- telegram <id> invite <cohort>
npm run access:manage -- telegram report
npm run access:manage -- telegram list      # active member IDs, one per line
```

## Demo Day window

```
DEMO_ACCESS_FROM=2026-12-14T00:00:00+05:00
DEMO_ACCESS_UNTIL=2026-12-14T23:59:00+05:00
DEMO_GUEST_LIMIT=25     # requests per guest per window
DEMO_TOTAL_LIMIT=400    # all guests together per window
```

- Both unset means the feature is off. Setting only one, a timestamp without a UTC offset, `UNTIL <= FROM`, or a window longer than 72 hours stops the worker at startup.
- The window is half-open: it includes `FROM` and excludes `UNTIL`. The end time is shown to guests in Almaty time, so set `UNTIL` to the moment you want them to read.
- Counters are keyed by the window start. Changing `FROM` starts fresh counters.
- Limits are enforced in Postgres in one transaction per request (`migrations/061_demo_guest_usage.sql`), so several workers cannot overshoot. A retried job is not counted twice. Rows hold only keyed hashes, never Telegram IDs, and are deleted after 30 days.
- A request is a guest message that can reach the model: free text, voice, `/note`, `/note-rewrite`, `/note-work`. `/start`, privacy and data commands (`/delete-my-data`, `/export`, `/whoami`), `/help`, settings, buttons and forwarded messages are not counted. Members are never limited.

## What a guest can and cannot do

Can: use the private agent (notes, tasks, reminders, plans), get their one-off reminders delivered (also after the window), connect Google, pay with Stars to become a member, and use `/delete-my-data`, `/export` and `/whoami` during and after the window.

Cannot: turn on a group digest (`/digest_on` is for members only, otherwise a digest in a big group would keep spending model quota after the demo), run event sourcing, supplier, negotiation, booking and RSVP features, connect Notion, or receive briefings and renewal offers (members only). Guests never appear in Stars reports, renewal offers or refunds.

Reminders for guests need a destination. While the window is open each guest event stores the Telegram ID sealed with the same AES-GCM scheme as member destinations in `demo_guest_destinations` (never in `subscription_access`, never in the clear). The row is purged 30 days after the window ends, and `/delete-my-data` removes it at once; pending reminders of a purged or erased guest are skipped silently. If a guest becomes a member, the member destination is used.

After the window a guest gets the closed-pilot reply again, with their code to send to the owner. Their data stays until they send `/delete-my-data`.
