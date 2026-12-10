#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

REPO="${CPA_CHECK_REPO:-xinxinxiaochenchen/cpa-check}"
REF="${CPA_CHECK_REF:-main}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_INSTALL_DIR=/opt/cpa-check
if [[ -f "$SCRIPT_DIR/.cpa-check-install" ]]; then DEFAULT_INSTALL_DIR="$SCRIPT_DIR"; fi
INSTALL_DIR="${CPA_CHECK_INSTALL_DIR:-$DEFAULT_INSTALL_DIR}"
SOURCE_DIR=''
CONFIG_ARGS=()
usage() {
  cat <<'HELP'
cpa-check one-command installer (Linux + Docker Compose v2)

  bash install.sh [options]

  --cpamp-url URL    CPAMP HTTP(S) origin; auto-detect published Docker port
  --key-file PATH    Existing CPAMP administrator key file; auto-detect Docker mount
  --port PORT        Dashboard port (default: 18318)
  --bind IP          Dashboard listen address (default: 0.0.0.0)
  --install-dir DIR  Installation directory (default: /opt/cpa-check)
  --source DIR       Install a local checkout instead of downloading GitHub
  --ref REF          GitHub branch or tag (default: main)
  -h, --help         Show help

If a key file cannot be found, use CPAMP_ADMIN_KEY or the hidden terminal prompt.
Existing installations preserve .env. Rerun to update; explicit options override it.
HELP
}
die() { printf 'Error: %s\n' "$*" >&2; exit 1; }
while (($#)); do
  case "$1" in
    --cpamp-url|--key-file|--port|--bind)
      (($# >= 2)) || die "Missing value for $1"
      CONFIG_ARGS+=("$1" "$2"); shift 2 ;;
    --install-dir|--source|--ref)
      (($# >= 2)) || die "Missing value for $1"
      case "$1" in
        --install-dir) INSTALL_DIR="$2" ;;
        --source) SOURCE_DIR="$2" ;;
        --ref) REF="$2" ;;
      esac
      shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "Unknown option: $1" ;;
  esac
done
[[ "$(uname -s)" == Linux ]] || die 'The installer uses Linux host networking; see README for other setups'
for command in docker python3 tar mktemp; do
  command -v "$command" >/dev/null || die "Install $command first"
done
docker info >/dev/null 2>&1 || die 'Cannot access Docker. Run as root or with a Docker-enabled account'
docker compose version >/dev/null 2>&1 || die 'Install the Docker Compose v2 plugin first'
[[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die 'Invalid CPA_CHECK_REPO'
[[ "$REF" =~ ^[A-Za-z0-9_.-]+$ ]] || die 'Use a branch/tag without slashes for --ref'
INSTALL_DIR="$(python3 -c 'import pathlib,sys; print(pathlib.Path(sys.argv[1]).resolve())' "$INSTALL_DIR")"
[[ "$INSTALL_DIR" != / ]] || die 'Refusing to install into /'
if [[ -d "$INSTALL_DIR" && ! -f "$INSTALL_DIR/.cpa-check-install" ]] && [[ -n "$(ls -A "$INSTALL_DIR")" ]]; then
  die 'Installation directory is not an existing cpa-check install and is not empty; choose another --install-dir'
fi
mkdir -p "$INSTALL_DIR"
mkdir "$INSTALL_DIR/.install-lock" 2>/dev/null || die 'Another installation is in progress'
STAGE="$(mktemp -d)"
cleanup() {
  rm -rf -- "$STAGE"
  rmdir "$INSTALL_DIR/.install-lock" 2>/dev/null || true
}
trap cleanup EXIT
if [[ -n "$SOURCE_DIR" ]]; then
  SOURCE_DIR="$(python3 -c 'import pathlib,sys; print(pathlib.Path(sys.argv[1]).resolve())' "$SOURCE_DIR")"
elif [[ -f "$SCRIPT_DIR/server.mjs" && ! -f "$SCRIPT_DIR/.cpa-check-install" ]]; then
  SOURCE_DIR="$SCRIPT_DIR"
else
  command -v curl >/dev/null || die 'Install curl first'
  printf 'Downloading %s (%s)...\n' "$REPO" "$REF"
  curl --fail --show-error --location --retry 3 "https://codeload.github.com/$REPO/tar.gz/$REF" -o "$STAGE/source.tar.gz"
  mkdir "$STAGE/source"
  tar -xzf "$STAGE/source.tar.gz" --strip-components=1 -C "$STAGE/source"
  SOURCE_DIR="$STAGE/source"
fi
[[ -f "$SOURCE_DIR/compose.yaml" && -f "$SOURCE_DIR/scripts/configure.py" && -f "$SOURCE_DIR/server.mjs" ]] || die 'Invalid cpa-check source directory'
FILES=(package.json server.mjs cpamp-client.mjs public scripts Dockerfile compose.yaml install.sh README.md LICENSE .env.example .gitignore)
mkdir "$STAGE/app"
tar -C "$SOURCE_DIR" -cf - "${FILES[@]}" | tar -xf - -C "$STAGE/app"
BACKUP=''
if [[ -f "$INSTALL_DIR/.cpa-check-install" ]]; then
  mkdir -p "$INSTALL_DIR/backups"
  BACKUP="$INSTALL_DIR/backups/$(date -u +%Y%m%dT%H%M%S)-$$.tar.gz"
  tar -C "$INSTALL_DIR" --exclude=./backups --exclude=./.install-lock -czf "$BACKUP" .
  printf 'Backup: %s\n' "$BACKUP"
fi
# A failed first run can be safely retried using the same directory.
touch "$INSTALL_DIR/.cpa-check-install"
tar -C "$STAGE/app" -cf - . | tar -xf - -C "$INSTALL_DIR"
python3 "$INSTALL_DIR/scripts/configure.py" --directory "$INSTALL_DIR" "${CONFIG_ARGS[@]}"
COMPOSE=(docker compose --project-name cpa-check --project-directory "$INSTALL_DIR" --env-file "$INSTALL_DIR/.env" -f "$INSTALL_DIR/compose.yaml")
"${COMPOSE[@]}" config --quiet
if [[ -z "$("${COMPOSE[@]}" ps --status running -q cpa-check)" ]]; then
  python3 "$INSTALL_DIR/scripts/check-port.py" "$INSTALL_DIR/.env"
fi
printf 'Building cpa-check...\n'
"${COMPOSE[@]}" build
printf 'Checking the CPAMP connection and API compatibility...\n'
"${COMPOSE[@]}" run --rm --no-deps --entrypoint node cpa-check scripts/check.mjs
printf 'Starting cpa-check...\n'
"${COMPOSE[@]}" up -d --wait --wait-timeout 90
printf '\ncpa-check is ready. Use the configured port to open the dashboard.\n'
printf 'Logs: docker compose --project-name cpa-check --project-directory %q --env-file %q -f %q logs -f\n' "$INSTALL_DIR" "$INSTALL_DIR/.env" "$INSTALL_DIR/compose.yaml"
printf 'Update: bash %q\n' "$INSTALL_DIR/install.sh"
if [[ -n "$BACKUP" ]]; then printf 'Previous installation backup: %s\n' "$BACKUP"; fi
