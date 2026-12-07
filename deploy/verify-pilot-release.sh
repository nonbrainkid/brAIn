#!/bin/sh
set -eu

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

if [ "$#" -gt 1 ]; then
  fail 'Usage: sh deploy/verify-pilot-release.sh [--load]'
fi
case ${1:-} in
  ''|--load) ;;
  *) fail 'Usage: sh deploy/verify-pilot-release.sh [--load]' ;;
esac

cd "$(dirname "$0")/.."
export LC_ALL=C
members='app-image.tar.gz
compose.pilot.https.yaml
compose.pilot.release.yaml
compose.pilot.yaml
deploy/Caddyfile
deploy/PILOT-RELEASE.md
deploy/pilot-settings.env.example
deploy/verify-pilot-release.sh
release.env
release.json
scripts/check-pilot-admission.mjs
scripts/check-pilot-config.mjs
scripts/check-pilot-public.mjs'

[ -d deploy ] && [ ! -L deploy ] || fail 'The deploy directory is missing or is a symbolic link.'
[ -d scripts ] && [ ! -L scripts ] || fail 'The scripts directory is missing or is a symbolic link.'
for name in SHA256SUMS $members; do
  [ -f "$name" ] && [ ! -L "$name" ] || fail "Missing or invalid release file $name."
done

# Restrict checksum input to the exact set of shipped files before reading them.
listed=$(awk '
  NF != 2 || length($1) != 64 || $1 !~ /^[0-9a-f]+$/ || substr($0, 65, 2) != "  " ||
    $0 != $1 "  " $2 { invalid = 1; next }
  { print $2 }
  END { if (invalid) exit 1 }
' SHA256SUMS) || fail 'The checksum manifest is malformed.'
[ "$(printf '%s\n' "$listed" | sort)" = "$members" ] || fail 'The checksum manifest does not match the release files.'
sha256sum --check --strict SHA256SUMS || fail 'Release checksums did not match.'

image=''
image_id=''
platform=''
while IFS= read -r line || [ -n "$line" ]; do
  case $line in
    PILOT_RELEASE_APP_IMAGE=?*)
      [ -z "$image" ] || fail 'Duplicate release image field.'
      image=${line#*=}
      ;;
    PILOT_RELEASE_IMAGE_ID=?*)
      [ -z "$image_id" ] || fail 'Duplicate release image ID field.'
      image_id=${line#*=}
      ;;
    PILOT_RELEASE_PLATFORM=?*)
      [ -z "$platform" ] || fail 'Duplicate release platform field.'
      platform=${line#*=}
      ;;
    *) fail 'Invalid release metadata field.' ;;
  esac
done < release.env

case $platform in
  linux/amd64|linux/arm64) ;;
  *) fail 'The release platform must be linux/amd64 or linux/arm64.' ;;
esac
arch=${platform#linux/}
printf '%s\n' "$image" | grep -Eq "^brain-pilot-release:[a-z0-9]([a-z0-9-]{0,47}[a-z0-9])?-$arch\$" || fail 'Invalid release image tag.'
printf '%s\n' "$image_id" | grep -Eq '^sha256:[0-9a-f]{64}$' || fail 'Invalid release image ID.'

if [ "${1:-}" = '--load' ]; then
  format='{{.Id}} {{.Os}}/{{.Architecture}}'
  expected="$image_id $platform"
  if installed=$(docker image inspect --format "$format" "$image" 2>/dev/null); then
    [ "$installed" = "$expected" ] || fail 'The release tag is already assigned to a different image.'
  else
    docker image load --input app-image.tar.gz || fail 'The application image could not be loaded.'
    installed=$(docker image inspect --format "$format" "$image") || fail 'The loaded archive did not provide the release tag.'
    [ "$installed" = "$expected" ] || fail 'The loaded application image ID or platform does not match the release.'
  fi
  printf 'Verified installed image %s (%s).\n' "$image" "$platform"
else
  printf 'Verified release files for %s (%s).\n' "$image" "$platform"
fi
