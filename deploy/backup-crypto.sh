#!/usr/bin/env bash
# Shared by backup.sh and restore.sh (sourced, not run): encrypt-then-MAC for off-site backups with openssl only.
#
# Why: AES-CBC alone gives secrecy but no integrity. Whoever can write to the bucket could flip bits of an encrypted dump
# (CBC lets an attacker change chosen plaintext blocks of the NEXT block) and the restore would load a modified database
# without noticing. So the ciphertext gets an HMAC-SHA256, checked BEFORE anything is decrypted.
#
# Format (v2), two objects next to each other:
#   brain-<stamp>.sql.gz.enc       openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -md sha256 (output starts with "Salted__")
#   brain-<stamp>.sql.gz.enc.mac   one line:  brain-backup-mac-v1 salt=<16 hex> hmac=<64 hex>
# The MAC key is NOT the encryption key: it is a second PBKDF2-SHA256 (600000 rounds) derivation from the same passphrase
# with its own random 8-byte salt, so the two keys are independent, and a guess of the passphrase costs 600000 rounds even
# for someone who only has the .mac file. Old backups (no .mac, 10000 rounds) can only be restored with --allow-unauthenticated.
# The passphrase is read from a file (never from the command line). The derived MAC key is on the command line of one
# short openssl process: it can forge a MAC but cannot decrypt anything.

bk_iter=600000
bk_label='brain-backup-mac-v1'

# Prints the 64-hex MAC key for (passfile, 16-hex salt).
bk_mac_key() {
  local passfile="$1" salt="$2" line
  line="$(openssl enc -aes-256-cbc -pbkdf2 -iter "$bk_iter" -md sha256 -S "$salt" -pass "file:$passfile" -P | sed -n 's/^key=//p')"
  [ "${#line}" -eq 64 ] || { echo "could not derive the MAC key" >&2; return 1; }
  printf '%s' "$line"
}

# bk_hmac <file> <hexkey>
bk_hmac() {
  openssl dgst -sha256 -mac HMAC -macopt "hexkey:$2" -r "$1" | cut -d' ' -f1
}

# bk_encrypt <plain> <out.enc> <passfile>: writes <out.enc> and <out.enc>.mac
bk_encrypt() {
  local plain="$1" out="$2" passfile="$3" salt key mac
  openssl enc -aes-256-cbc -pbkdf2 -iter "$bk_iter" -md sha256 -salt -pass "file:$passfile" -in "$plain" -out "$out"
  salt="$(openssl rand -hex 8)"
  key="$(bk_mac_key "$passfile" "$salt")"
  mac="$(bk_hmac "$out" "$key")"
  [ "${#mac}" -eq 64 ] || { echo "could not compute the MAC" >&2; return 1; }
  printf '%s salt=%s hmac=%s\n' "$bk_label" "$salt" "$mac" > "$out.mac"
}

# bk_verify <file.enc> <passfile>: 0 = MAC valid; 1 = MAC wrong, malformed or wrong passphrase; 2 = no .mac file.
bk_verify() {
  local file="$1" passfile="$2" line salt given key expected
  [ -f "$file.mac" ] || return 2
  line="$(head -c 512 "$file.mac" | head -n 1)"
  [[ "$line" =~ ^brain-backup-mac-v1\ salt=([0-9a-f]{16})\ hmac=([0-9a-f]{64})$ ]] || return 1
  salt="${BASH_REMATCH[1]}"; given="${BASH_REMATCH[2]}"
  key="$(bk_mac_key "$passfile" "$salt")" || return 1
  expected="$(bk_hmac "$file" "$key")"
  # Both are 64 hex characters of public-shape data; compare their SHA-256 so no early-exit comparison is involved.
  [ "$(printf '%s' "$expected" | openssl dgst -sha256 -r)" = "$(printf '%s' "$given" | openssl dgst -sha256 -r)" ]
}

# bk_decrypt <file.enc> <passfile> [legacy]: plaintext on stdout. "legacy" = old format (default 10000 PBKDF2 rounds).
bk_decrypt() {
  if [ "${3:-}" = "legacy" ]; then
    openssl enc -d -aes-256-cbc -pbkdf2 -pass "file:$2" -in "$1"
  else
    openssl enc -d -aes-256-cbc -pbkdf2 -iter "$bk_iter" -md sha256 -pass "file:$2" -in "$1"
  fi
}
