# Connect Google Workspace to brAIn

brAIn connects each private chat to an individual Google OAuth grant. The bot uses the connected account's primary Calendar, default Tasks list, and Google Docs it creates in Drive.

## Configure the Google Cloud project

1. Select a pilot project in Google Cloud. Enable **Google Calendar API**, **Google Tasks API**, **Google Drive API**, and **Google Docs API** in the [API Library](https://console.cloud.google.com/apis/library).
2. Open **Google Auth Platform**. Set up **Branding** with the app name and the operator's real support and contact details. If Google presents terms during setup, the project owner reviews them and chooses whether to proceed. For a personal Gmail pilot, choose **External** and add the intended Google account under **Audience → Test users**. A Workspace organization can choose **Internal** for users in that organization. [Google consent setup](https://developers.google.com/workspace/guides/configure-oauth-consent)
3. Under **Data Access**, configure the scopes below. The current connection requests all three together.

| Scope | Use in brAIn |
| --- | --- |
| `https://www.googleapis.com/auth/calendar.events.owned` | Read the primary calendar and manage personal events |
| `https://www.googleapis.com/auth/tasks` | Read task lists and manage Tasks entries |
| `https://www.googleapis.com/auth/drive.file` | Create, list, open, update, and trash brAIn Docs |

4. Under **Clients**, create an OAuth client of type **Web application** and select **Use this client for an AI-powered agent**. Add the exact authorized redirect URI. For the local brAIn server use `http://127.0.0.1:3000/oauth/google/callback`. Use the corresponding HTTPS URL for a hosted installation. Browser consent has to run on the server machine with a localhost or loopback callback. [Google web-server OAuth setup](https://developers.google.com/identity/protocols/oauth2/web-server) · [Google OAuth clients for AI agents](https://support.google.com/cloud/answer/15549257#agentic-client)
5. Add the client settings to the local, ignored `.env` file. Keep the client secret in local runtime configuration or the deployment secret manager.

```dotenv
GOOGLE_OAUTH_CLIENT_ID=replace-with-web-client-id
GOOGLE_OAUTH_CLIENT_SECRET=replace-with-client-secret
GOOGLE_OAUTH_REDIRECT_URI=http://127.0.0.1:3000/oauth/google/callback
```

6. Run `npm run build` and `npm run migrate` with Postgres available. Restart the brAIn HTTP service and chat workers with the new settings.

## Connect a chat

1. In an active private chat, send `/google`.
2. Open the authorization link in a system browser. The Google account holder chooses the account and decides whether to grant the three permissions. For a local demo, use a browser on the host computer so it can reach the loopback callback.
3. Use the confirmation shown by the bot or send the browser's one-time `/google <code>` command in the same chat. The code is valid for 10 minutes after Google authorization. Sending `/google` again can recover a pending confirmation within that window.
4. In the same chat, create one named test task, one personal event, and one multiline note with the characters you use day to day. Check the due day in Google Tasks, the start and end in Calendar, and the note text in the Google Doc opened by the returned link. Move the test event and verify that its duration is preserved. Use distinct test titles and remove the test items after checking them.

`/google-disconnect` removes the chat's locally stored grant and pending link. The records remain in the Google account. To revoke provider permission across the app's Google sessions, remove its access in [Google Account third-party connections](https://myaccount.google.com/connections).

## Pilot behavior

- Google Tasks keeps a due **date**. Put appointments and time-specific plans in Calendar. [Google Tasks resource](https://developers.google.com/workspace/tasks/reference/rest/v1/tasks)
- `/tasks` shows up to 20 open entries from the default Google Tasks list. The response prints dates as calendar days.
- Calendar availability includes the account's visible primary events. The write adapter accepts personal one-off events and keeps invited, locked, and series-level events read-only.
- Drive captures normal Google Docs that appear in My Drive. Search uses the app's file marker under `drive.file`. Document content updates are for plain text and use Docs revision checks. [Drive scope guide](https://developers.google.com/workspace/drive/api/guides/api-specific-auth), [Docs update controls](https://developers.google.com/workspace/docs/api/reference/rest/v1/documents/batchUpdate#WriteControl)
- `/notes` finds locally captured notes. `/note-show <id>` displays the saved copy and `/note-original <id>` shows the source. Use `/note-rewrite <id> clean` to edit an already saved note from the source. `polished` structures it further and `verbatim` restores the original wording. The bot updates the Docs copy when its text matches the last sync. Retry publication through `/note-sync <id>`.
- A Calendar create carries its own provider identifier. Docs creates use a private, searchable Drive marker. If Google Tasks stops responding during an insert, brAIn holds the request for inspection, since Tasks assigns the task ID. Compare Tasks before issuing another create.
- Refresh tokens for projects with **External → Testing** access expire after seven days. For the pilot, reconnect with `/google-disconnect` and `/google` when access expires. Wider rollout depends on Google's consent and verification requirements. [Google refresh-token lifetime](https://developers.google.com/identity/protocols/oauth2#expiration)

## Troubleshoot authorization

| What you see | What to check |
| --- | --- |
| `redirect_uri_mismatch` | Copy `GOOGLE_OAUTH_REDIRECT_URI` exactly into the authorized redirect URI list for the Web client. |
| Browser cannot reach the callback | Open the link on the host for a loopback URI and check that brAIn HTTP is listening. |
| Access denied | Check that the account is a test user or belongs to the internal Workspace audience and is permitted by its admin. |
| Authorization ends before chat confirmation | Enable all four APIs and grant the three requested scopes. Send `/google-disconnect`, then `/google`, to start over. |
| Chat confirmation expired or already used | Send `/google` to see whether it is connected or to begin a new link. |
