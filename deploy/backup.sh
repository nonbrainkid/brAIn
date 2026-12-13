#!/usr/bin/env bash
# brAIn database backup: pg_dump -> gzip -> timestamped file, prune old ones.
# Usage (on the server, from the repo dir):  ./deploy/backup.sh
# Env (optional): BACKUP_DIR (default /var/backups/brain), BACKUP_KEEP_DAYS (default 14),
#   COMPOSE_FILE (default compose.prod.yaml), DB_SERVICE (default db),
#   or BACKUP_CONTAINER=<docker container name> to bypass compose (used for tests).
# Does NOT contain INBOX_ENCRYPTION_KEY: store that key separately (password manager).
# OPTIONAL off-site upload (disabled by default): set BACKUP_OFFSITE=oci-s3 and the
#   OCI_S3_* variables below (Oracle Object Storage, S3-compatible API, see docs/DEPLOY.md).
#   Variable NAMES only here; put the values in /etc/brain/backup.env (chmod 600), never in git:
#   BACKUP_OFFSITE, OCI_S3_ENDPOINT, OCI_S3_REGION, OCI_S3_BUCKET, OCI_S3_ACCESS_KEY,
#   OCI_S3_SECRET_KEY, BACKUP_ENCRYPT_PASSFILE (optional: encrypt before upload; encrypt-then-MAC, see deploy/backup-crypto.sh).
set -euo pipefail
umask 077
# shellcheck source=deploy/backup-crypto.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/backup-crypto.sh"

BACKUP_DIR="${BACKUP_DIR:-/var/backups/brain}"
KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"
COMPOSE_FILE="${COMPOSE_FILE:-compose.prod.yaml}"
DB_SERVICE="${DB_SERVICE:-db}"
DB_USER="${DB_USER:-brain}"
DB_NAME="${DB_NAME:-brain}"

mkdir -p "$BACKUP_DIR"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
out="$BACKUP_DIR/brain-$stamp.sql.gz"
tmp="$out.partial"

if [ -n "${BACKUP_CONTAINER:-}" ]; then
  run_dump=(docker exec "$BACKUP_CONTAINER" pg_dump -U "$DB_USER" -d "$DB_NAME" --no-owner --clean --if-exists)
else
  run_dump=(docker compose -f "$COMPOSE_FILE" exec -T "$DB_SERVICE" pg_dump -U "$DB_USER" -d "$DB_NAME" --no-owner --clean --if-exists)
fi

# Write to .partial first so a crash never leaves a half file that looks valid.
"${run_dump[@]}" | gzip -9 > "$tmp"
gzip -t "$tmp"
mv "$tmp" "$out"
echo "backup ok: $out ($(du -h "$out" | cut -f1))"

# Keep only the last N days.
find "$BACKUP_DIR" -maxdepth 1 -name 'brain-*.sql.gz' -type f -mtime +"$KEEP_DAYS" -print -delete

# --- Off-site copy (OPTIONAL, disabled unless BACKUP_OFFSITE=oci-s3). A backup on the
# same disk dies with the disk or with a reclaimed/deleted VM.
# Uses only curl (>= 7.75, Ubuntu 24.04 has it) with SigV4 against the S3-compatible
# endpoint of Oracle Object Storage, so nothing extra is installed.
# Keys are passed to curl on stdin, not on the command line, so they are not visible in `ps`.
# Uploads one local file as <prefix>/<name>. Prints nothing on success; non-zero when the endpoint refused it.
s3_put() {
  local f="$1" name="$2" key hash code
  key="${OCI_S3_PREFIX:-brain-backups}/$name"
  hash="$(sha256sum "$f" | cut -d' ' -f1)"
  code="$(printf 'user = "%s:%s"\n' "$OCI_S3_ACCESS_KEY" "$OCI_S3_SECRET_KEY" | curl -sS -K - \
    --aws-sigv4 "aws:amz:${OCI_S3_REGION}:s3" \
    -H "x-amz-content-sha256: $hash" \
    -T "$f" -o /dev/null -w '%{http_code}' \
    "${OCI_S3_ENDPOINT%/}/${OCI_S3_BUCKET}/${key}")" || code="curl-failed"
  case "$code" in
    2??) echo "offsite ok: ${OCI_S3_BUCKET}/${key}" ;;
    *)   echo "offsite FAILED (http $code) for ${OCI_S3_BUCKET}/${key}" >&2; return 1 ;;
  esac
}

offsite_oci_s3() {
  local f="$1" name status=0
  : "${OCI_S3_ENDPOINT:?set OCI_S3_ENDPOINT, e.g. https://<namespace>.compat.objectstorage.<region>.oci.customer-oci.com}"
  : "${OCI_S3_REGION:?set OCI_S3_REGION, e.g. eu-frankfurt-1}"
  : "${OCI_S3_BUCKET:?set OCI_S3_BUCKET}"
  : "${OCI_S3_ACCESS_KEY:?set OCI_S3_ACCESS_KEY}"
  : "${OCI_S3_SECRET_KEY:?set OCI_S3_SECRET_KEY}"

  name="$(basename "$f")"
  if [ -n "${BACKUP_ENCRYPT_PASSFILE:-}" ]; then
    # Encrypt so a leaked bucket does not leak user data, and MAC the ciphertext so a tampered copy is refused on restore
    # (both objects are uploaded: .enc and .enc.mac). Decrypt and verify: ./deploy/restore.sh, see docs/DEPLOY.md.
    bk_encrypt "$f" "$f.enc" "$BACKUP_ENCRYPT_PASSFILE" || { rm -f "$f.enc" "$f.enc.mac"; return 1; }
    s3_put "$f.enc" "$name.enc" || status=1
    s3_put "$f.enc.mac" "$name.enc.mac" || status=1
    rm -f "$f.enc" "$f.enc.mac"
    return "$status"
  fi
  s3_put "$f" "$name"
}

case "${BACKUP_OFFSITE:-}" in
  "")      ;;  # disabled (default)
  oci-s3)  offsite_oci_s3 "$out" ;;
  *)       echo "unknown BACKUP_OFFSITE='${BACKUP_OFFSITE}' (supported: oci-s3)" >&2; exit 1 ;;
esac
# Other options: rclone copy "$out" remote:brain-backups/   |   rsync -a "$out" user@host:/backups/brain/
# Remote retention: set an Object Storage lifecycle rule (delete after N days) in the console.
