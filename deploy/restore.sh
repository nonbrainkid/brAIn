#!/usr/bin/env bash
# Restore a brAIn backup into the database. DESTRUCTIVE: replaces current data.
# Usage:  ./deploy/restore.sh /var/backups/brain/brain-20261207T020000Z.sql.gz
#         BACKUP_ENCRYPT_PASSFILE=/etc/brain/backup.pass ./deploy/restore.sh brain-20261207T020000Z.sql.gz.enc
# An encrypted off-site copy (.enc) is restored together with its .enc.mac file (download both into one folder). The MAC is
# checked BEFORE anything is decrypted; a missing or wrong MAC refuses the restore. Old encrypted backups made before the
# MAC existed can be restored only with the explicit flag (they carry no proof that nobody changed them):
#   ./deploy/restore.sh --allow-unauthenticated brain-....sql.gz.enc
# Stop app processes first so nothing writes during restore:
#   docker compose -f compose.prod.yaml stop poller worker reminders http
# Env: COMPOSE_FILE, DB_SERVICE, or BACKUP_CONTAINER (docker container name, for tests).
set -euo pipefail
# shellcheck source=deploy/backup-crypto.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/backup-crypto.sh"

allow_unauthenticated=no
if [ "${1:-}" = "--allow-unauthenticated" ]; then allow_unauthenticated=yes; shift; fi
file="${1:?Usage: $0 [--allow-unauthenticated] <backup.sql.gz | backup.sql.gz.enc>}"
[ -f "$file" ] || { echo "no such file: $file" >&2; exit 1; }

encrypted=no
legacy=
if [[ "$file" == *.enc ]]; then
  encrypted=yes
  passfile="${BACKUP_ENCRYPT_PASSFILE:?set BACKUP_ENCRYPT_PASSFILE to the passphrase file used by backup.sh}"
  [ -f "$passfile" ] || { echo "no such passphrase file: $passfile" >&2; exit 1; }
  # Authenticate first: nothing is decrypted, decompressed or sent to the database before the MAC matches.
  verdict=0
  bk_verify "$file" "$passfile" || verdict=$?
  case "$verdict" in
    0) echo "MAC ok: the encrypted backup is unmodified" ;;
    2) if [ "$allow_unauthenticated" = "yes" ]; then
         echo "WARNING: no $file.mac: restoring an UNAUTHENTICATED backup because --allow-unauthenticated was given." >&2
         legacy=legacy
       else
         echo "refusing: $file.mac is missing, so the backup cannot be verified. Download it with the .enc file," >&2
         echo "or, for a backup made before the MAC existed, repeat with --allow-unauthenticated." >&2
         exit 1
       fi ;;
    *) echo "refusing: the MAC does not match (the file was changed, the .mac belongs to another file, or the passphrase is wrong)." >&2
       exit 1 ;;
  esac
  # The decrypted stream must be a valid gzip before the database is touched.
  bk_decrypt "$file" "$passfile" $legacy | gzip -t
else
  gzip -t "$file"
fi

COMPOSE_FILE="${COMPOSE_FILE:-compose.prod.yaml}"
DB_SERVICE="${DB_SERVICE:-db}"
DB_USER="${DB_USER:-brain}"
DB_NAME="${DB_NAME:-brain}"

if [ "${FORCE:-}" != "yes" ]; then
  read -r -p "This REPLACES data in database '$DB_NAME' with $file. Type 'restore' to continue: " answer
  [ "$answer" = "restore" ] || { echo "aborted"; exit 1; }
fi

if [ -n "${BACKUP_CONTAINER:-}" ]; then
  run_psql=(docker exec -i "$BACKUP_CONTAINER" psql -U "$DB_USER" -d "$DB_NAME" -v ON_ERROR_STOP=1 -q)
else
  run_psql=(docker compose -f "$COMPOSE_FILE" exec -T "$DB_SERVICE" psql -U "$DB_USER" -d "$DB_NAME" -v ON_ERROR_STOP=1 -q)
fi

# The dump was made with --clean --if-exists: it drops and recreates objects.
if [ "$encrypted" = "yes" ]; then
  bk_decrypt "$file" "$passfile" $legacy | gunzip -c | "${run_psql[@]}" >/dev/null
else
  gunzip -c "$file" | "${run_psql[@]}" >/dev/null
fi
echo "restore ok from $file. Start the app again:"
echo "  docker compose -f compose.prod.yaml up -d"
