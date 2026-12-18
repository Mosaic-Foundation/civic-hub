#!/usr/bin/env bash
#
# Approve the plugin versions waiting on DEV, from Terminal: no console
# sign-in, no emailed code (Adam, 2026-12-17).
#
#   ./scripts/approve-dev-plugins.sh            approve what is waiting on dev
#   ./scripts/approve-dev-plugins.sh --check    say what it would approve; change nothing
#   ./scripts/approve-dev-plugins.sh --setup    once: make the release secret (below)
#
# DEV ONLY, by design. There is no production option, and three locks refuse
# one anyway: this script refuses a production database or console address;
# scripts/catalog-release-approve.ts approves nothing against production; and
# the hub's own releasePlan keeps every entry pending on the production
# database. Production approvals stay the operator's own press in the
# production console.
#
# What it approves is what a release approves (ADR-015 amendment): a
# first-party package (@civic-social/), whose pending catalog entry has the
# fingerprint of the files in this checkout, with CI green on this commit or
# on the kernel commit kernel.json pins. The dev console signs each with its
# own key (the key never leaves it) and records release@<commit>. Anything
# else stays pending and the reason is printed.
#
# --setup (once): makes CIVIC_RELEASE_SECRET, writes it to
# $RELEASE_DEV_SECRET_ENV (only you can read it), sets it on the
# mosaic-console-dev Vercel project, and redeploys the dev console so it
# reads it. It refuses unless the console checkout beside this one is linked
# to mosaic-console-dev.
set -euo pipefail

cd "$(dirname "$0")/.."
# shellcheck source=release.config
source scripts/release.config

PRODUCTION_REF="$RELEASE_PROD_REF"
DB_ENV="$RELEASE_DEV_DB_ENV"
SECRET_ENV="$RELEASE_DEV_SECRET_ENV"
CONSOLE_URL="$RELEASE_DEV_CONSOLE_URL"
HUB_URL="$RELEASE_DEV_URL"
CONSOLE_DIR="${CONSOLE_DIR:-../mosaic-console}"
DEV_CONSOLE_PROJECT="mosaic-console-dev"

refuse() { printf '\033[1;31mREFUSED:\033[0m %s\n' "$1" >&2; shift; for l in "$@"; do printf '   %s\n' "$l" >&2; done; exit 1; }
ok()     { printf '   \033[32mok\033[0m  %s\n' "$1"; }
note()   { printf '   %s\n' "$1"; }

MODE="approve"
case "${1:-}" in
  "") ;;
  --check) MODE="check" ;;
  --setup) MODE="setup" ;;
  *) echo "Usage: ./scripts/approve-dev-plugins.sh [--check | --setup]   (dev only; there is no production option)" >&2; exit 2 ;;
esac

# --- dev only ------------------------------------------------------------------

console_host() { node -e 'try { process.stdout.write(new URL(process.argv[1]).hostname.toLowerCase()) } catch {}' "$1"; }
[[ "$(console_host "$CONSOLE_URL")" == "console.mosaic.social" || "$CONSOLE_URL" == "$RELEASE_PROD_CONSOLE_URL" ]] &&
  refuse "$CONSOLE_URL is the production console. This command is for dev only." \
    "Approve production plugin versions yourself in the production console (Plugins)."
[[ "$SECRET_ENV" == "$RELEASE_PROD_SECRET_ENV" ]] && refuse "The secret file is production's ($SECRET_ENV). Dev only."
[[ "$HUB_URL" == "$RELEASE_PROD_URL" ]] && refuse "$HUB_URL is the production hub. Dev only."

# --- --setup: the release secret, once -------------------------------------------

if [[ "$MODE" == "setup" ]]; then
  command -v vercel >/dev/null || refuse "This needs the Vercel CLI (npm i -g vercel)."
  command -v openssl >/dev/null || refuse "This needs openssl."
  [[ -f "$CONSOLE_DIR/.vercel/project.json" ]] || refuse "No Vercel link in $CONSOLE_DIR." \
    "Set CONSOLE_DIR to your mosaic-console checkout (linked to $DEV_CONSOLE_PROJECT) and run this again."
  linked="$(node -p 'require(process.argv[1]).projectName' "$(cd "$CONSOLE_DIR" && pwd)/.vercel/project.json")"
  [[ "$linked" == "$DEV_CONSOLE_PROJECT" ]] || refuse "$CONSOLE_DIR is linked to the Vercel project '$linked', not $DEV_CONSOLE_PROJECT. Dev only."

  mkdir -p "$(dirname "$SECRET_ENV")"
  if [[ -f "$SECRET_ENV" ]] && grep -q '^CIVIC_RELEASE_SECRET=.\+' "$SECRET_ENV"; then
    ok "$SECRET_ENV already holds a release secret; setting the same value on $DEV_CONSOLE_PROJECT"
    secret="$(sed -n 's/^CIVIC_RELEASE_SECRET=//p' "$SECRET_ENV" | head -1)"
  else
    secret="$(openssl rand -hex 32)"
    (umask 077 && printf 'CIVIC_RELEASE_SECRET=%s\n' "$secret" >"$SECRET_ENV")
    ok "wrote a new release secret to $SECRET_ENV (only you can read it)"
  fi
  chmod 600 "$SECRET_ENV"

  # The dev console's Vercel project serves its dev branch as "production".
  (cd "$CONSOLE_DIR" && vercel env rm CIVIC_RELEASE_SECRET production --yes >/dev/null 2>&1 || true)
  (cd "$CONSOLE_DIR" && printf '%s' "$secret" | vercel env add CIVIC_RELEASE_SECRET production >/dev/null) ||
    refuse "Could not set CIVIC_RELEASE_SECRET on $DEV_CONSOLE_PROJECT (output above)."
  ok "set CIVIC_RELEASE_SECRET on $DEV_CONSOLE_PROJECT"
  note "Redeploying the dev console so it reads the secret …"
  (cd "$CONSOLE_DIR" && vercel redeploy "$CONSOLE_URL" >/dev/null) ||
    refuse "The redeploy failed (output above). Redeploy $DEV_CONSOLE_PROJECT in Vercel, then run: ./scripts/approve-dev-plugins.sh --check"

  # Does the dev console take the secret? An empty request is refused as
  # 400 (bad request) when it does and 401 when it does not; nothing changes.
  for _ in $(seq 1 30); do
    code="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$CONSOLE_URL/api/control/plugins/release-approve" \
      -H "Authorization: Bearer $secret" -H 'Content-Type: application/json' -H 'x-civic-console: 1' -d '{}' || true)"
    [[ "$code" == "400" ]] && { ok "the dev console accepts the release secret"; echo; echo "Done. From now on ./scripts/release.sh dev approves waiting first-party plugins itself,"; echo "and ./scripts/approve-dev-plugins.sh approves them any time."; exit 0; }
    sleep 10
  done
  refuse "The dev console still refuses the secret (HTTP $code) after 5 minutes." \
    "Check the latest $DEV_CONSOLE_PROJECT deployment in Vercel has finished, then run: ./scripts/approve-dev-plugins.sh --check"
fi

# --- approve ------------------------------------------------------------------------

[[ -f "$DB_ENV" ]] || refuse "No dev database env file at $DB_ENV." "It names CIVIC_TARGET_DATABASE_URL for dev (RUNBOOK-release.md)."
grep -qi "$PRODUCTION_REF" "$DB_ENV" && refuse "$DB_ENV points at the production database. Dev only."
[[ -f "$SECRET_ENV" ]] || refuse "No release secret yet ($SECRET_ENV)." "Run once: ./scripts/approve-dev-plugins.sh --setup"
command -v gh >/dev/null || refuse "This needs the GitHub CLI (gh), to see that CI passed."
[[ -f scripts/catalog-release-approve.ts ]] || refuse "The kernel's files are not laid down here. Run: node scripts/kernel-sync.mjs && npm ci"

# The fingerprints are of the files here, so they must be a commit's files.
if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
  refuse "This checkout has uncommitted changes, so its files are not a commit's." "Commit or stash them, then run this again."
fi
node scripts/kernel-sync.mjs --check >/dev/null 2>&1 ||
  refuse "The kernel's files here are not the ones kernel.json pins." "Run: node scripts/kernel-sync.mjs && npm ci, then this again."
HEAD_SHA="$(git rev-parse HEAD)"

printf '\033[1mDev plugin approvals\033[0m  (hub %s, %s)\n' "${HEAD_SHA:0:7}" "$CONSOLE_URL"
args=(--console "$CONSOLE_URL" --commit "$HEAD_SHA")
[[ "$MODE" == "check" ]] && args+=(--check)
OUT="$(node --env-file="$DB_ENV" --env-file="$SECRET_ENV" --import tsx scripts/catalog-release-approve.ts "${args[@]}")"
if [[ -z "$OUT" ]]; then
  ok "nothing waiting: every plugin version this code runs is approved on dev"
else
  printf '%s\n' "$OUT" | sed 's/^/   /'
fi
if [[ "$MODE" == "check" ]]; then
  note "(--check: nothing was approved)"
  exit 0
fi
if printf '%s\n' "$OUT" | grep -q '^pending '; then
  note "The pending ones need the dev console (Plugins), for the reason given."
fi
# The deployment re-reads its catalog within a minute.
sleep 5
MOUNTS="$(curl -s -m 20 "$HUB_URL/api/health" | node -e '
  let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
    let j = {}; try { j = JSON.parse(s); } catch {}
    const p = j.plugins || {}; const un = p.unmounted || [];
    process.stdout.write(`${p.mounted ?? "?"} mounted; not mounted: ${un.length ? un.map(u => `${u.package}@${u.version} (${u.reason})`).join(", ") : "none"}`);
  });')"
note "dev plugins now: $MOUNTS (a newly approved one can take a minute to mount)"
if printf '%s\n' "$OUT" | grep -q '^approved '; then
  note "Hubs pick up a newly approved version by themselves, unless it asks for new permissions: then press Update on that hub's Plugins page."
fi
