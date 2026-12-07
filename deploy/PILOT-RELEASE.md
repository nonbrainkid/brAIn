# Start the brAIn pilot from a release archive

Use a Linux VM with Docker Engine and Docker Compose on the architecture named in the release filename. Compose must support `!reset` overlays, `up --wait` and `config --hash`. The archive contains the brAIn application image and verification scripts that run on Node.js 24 without npm packages. PostgreSQL and Caddy use their official images, so Docker needs access to those registries if the images are missing locally. [Compose overlay support](https://docs.docker.com/reference/compose-file/merge/#reset-value)

## Verify and import

Transfer the `.tar` and its `.tar.sha256` receipt. Obtain the checksum from the same trusted release handoff. Run the following commands from the folder that contains both files, substituting the actual release name.

```sh
release=brain-pilot-20261125-pilot-linux-amd64
sha256sum --check "$release.tar.sha256" &&
mkdir "$release" &&
tar -xf "$release.tar" -C "$release" &&
cd "$release" &&
sh deploy/verify-pilot-release.sh --load
```

`--load` imports `app-image.tar.gz` after checking the bundle, then verifies the image ID and architecture against `release.env`. Run the verifier without `--load` to check the files alone. The Docker context should be the intended target engine. [Docker image loading](https://docs.docker.com/reference/cli/docker/image/load/)

## Configure a dedicated staging bot

Create the settings file on the destination. Restrict permissions at creation and keep a backup of the encryption key separately from the database volume.

```sh
umask 077
cp -n deploy/pilot-settings.env.example .env.staging
chmod 600 .env.staging
```

Set the same generated hex password in `POSTGRES_PASSWORD` and `DATABASE_URL`. Use a separately generated 32-byte base64 value for `INBOX_ENCRYPTION_KEY`. `openssl rand -hex 24` and `openssl rand -base64 32` generate the respective values. Set the dedicated Telegram token, public bot username without `@`, and authorized staging user IDs. Use disposable Google accounts and staging model credentials for the rehearsal. The Telegram bot uses long polling and requires an empty webhook setting.

Keep `PILOT_RELEASE_APP_IMAGE`, `PILOT_RELEASE_IMAGE_ID`, and `PILOT_RELEASE_PLATFORM` in the supplied `release.env` file. The settings template leaves these fields with the release receipt.

Point the intended staging DNS hostname to this VM and make TCP ports 80 and 443 reachable for Caddy. Set `PILOT_HTTPS_HOST` to the bare hostname. Register the exact `https://<hostname>/oauth/google/callback` in the Google client and copy it to the environment file. If Notion is enabled, do the same for `https://<hostname>/oauth/notion/callback` in its client. [Caddy automatic HTTPS](https://caddyserver.com/docs/automatic-https) · [Google OAuth redirect requirements](https://developers.google.com/identity/protocols/oauth2/web-server)

## Start and check the pilot

For a public staging launch, run the bundled effective configuration check from the extracted folder after importing the archive. Use the same shell environment, Docker context, settings and project name for this check and for Compose.

```sh
export STAGING_ENV_FILE=.env.staging
unset PILOT_RELEASE_APP_IMAGE PILOT_RELEASE_IMAGE_ID PILOT_RELEASE_PLATFORM
node scripts/check-pilot-config.mjs . "$STAGING_ENV_FILE" brain-staging
```

This checks the native image architecture, resolved Compose settings, loopback HTTP binding, unpublished PostgreSQL, public Caddy ports and exact OAuth redirects. It prints a receipt with the release, project, hostname and enabled OAuth providers. The check has no access to the provider consoles. Verify that this is the dedicated staging bot, that Google and any enabled Notion client list the exact redirect, and that staging users are invited before continuing.

After the check passes, start the pilot from the extracted folder in the same shell. Compose imports missing dependency images, applies migrations, and starts the processes from the checked brAIn image.

```sh
docker compose --env-file release.env --env-file "$STAGING_ENV_FILE" \
  -f compose.pilot.yaml -f compose.pilot.https.yaml -f compose.pilot.release.yaml \
  -p brain-staging --profile telegram up -d --no-build --wait
```

Check HTTP on the VM with `curl --fail http://127.0.0.1:3300/healthz`, adjusting the port if configured. Verify the private Telegram readiness check and its poller, worker, and reminder output.

```sh
docker compose --env-file release.env --env-file "$STAGING_ENV_FILE" \
  -f compose.pilot.yaml -f compose.pilot.https.yaml -f compose.pilot.release.yaml \
  -p brain-staging --profile telegram exec -T worker node dist/src/check-pilot.js
```

Check HTTPS from another network with the bundled public edge probe. Only the verified probe file needs to go to that computer. Substitute the public hostname and add `--notion` if the configuration receipt shows Notion OAuth is enabled.

```sh
node scripts/check-pilot-public.mjs pilot.your-domain.kz
```

The probe verifies the HTTP-to-HTTPS redirect, trusted TLS, callback privacy headers, and private route isolation. Save its JSON receipt with the deployment record. Finish the rehearsal from the staging bot on a phone through Google consent, callback, and a first read. Confirm that the receipt reaches the originating account.

The Google readiness command is included in bundles that contain `dist/src/check-pilot-google.js`. After finishing `/google` in Telegram, check the provider read from the same worker container. Substitute the public hostname. If multiple Telegram senders are active, pass `--sender <Telegram ID>` for the consenting staging account.

```sh
docker compose --env-file release.env --env-file "$STAGING_ENV_FILE" \
  -f compose.pilot.yaml -f compose.pilot.https.yaml -f compose.pilot.release.yaml \
  -p brain-staging --profile telegram exec -T worker \
  node dist/src/check-pilot-google.js --public-hostname pilot.your-domain.kz
```

Expect `availability: verified` and `callbackMatchesHost: true`. The host check verifies the configured redirect string. The external probe above verifies certificate trust and routing. `not-connected` means the account still needs to finish `/google`. For `reconnect-required`, have the account owner repeat `/google`. `provider-unavailable` means the check did not complete and can be retried. The command checks only availability and can refresh encrypted OAuth credentials through the normal connection path.

### Check two participants in one run

After two consenting participants finish `/google` in their own staging chats, run the bundled admission check. Replace the two sample IDs with the distinct Telegram sender IDs from those chats. Use the Compose project and settings from startup.

```sh
node scripts/check-pilot-admission.mjs . "$STAGING_ENV_FILE" brain-staging \
  --sender 111111111 --sender 222222222
```

Store the JSON receipt with the deployment record. It checks the running containers against the release and effective Compose configuration, checks the HTTPS edge from its execution network, checks the worker loops, and reads a short availability interval for each selected Telegram binding. It sends no chat messages and adds no Calendar records. OAuth credential refresh can update encrypted connection state. The receipt identifies participants by position and omits credentials, sender IDs and availability contents. A failed stage identifies which part to retry after fixing configuration, reconnecting the participant, or waiting for a rollout to finish.

Keep the edge probe from another network and the participants' own `/expo` rehearsals as separate evidence. Confirm they used separate staging Google accounts during consent. Have each record their first action by checking the disposable task and time block in their own Google account. Verify receipt of the requested reminder on their phone. A pair of successful Telegram binding reads covers access to Calendar for those bindings.
