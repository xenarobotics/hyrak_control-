#!/usr/bin/env bash
# Production build for ./start.sh --prod. Prints the folder to serve on
# stdout; everything else goes to stderr.
#
#   scripts/build-prod.sh          build if the source changed since the last
#                                  good build, else reuse it
#   scripts/build-prod.sh --force  build even if nothing changed
#
# Two folders, .next-a and .next-b: a build goes into the one that is neither
# being served nor, if there is a choice, the last good one. .next-live names
# the last good one and changes only after a build succeeds, so a failed
# build (exit 3 with a good build to fall back on, 1 without) costs nothing.
set -uo pipefail
cd "$(dirname "$0")/.."
exec 9> .next-lock && flock -w 900 9 || { echo "another build is running" >&2; exit 1; }
trap 'rm -f .next-live.tmp' EXIT

MARK=.hyrak-source              # in a finished build: what it was built from
good()  { [[ "$1" =~ ^\.next-[ab]$ ]] && [ -s "$1/BUILD_ID" ] && [ -s "$1/$MARK" ]; }
other() { [ "$1" = .next-a ] && echo .next-b || echo .next-a; }

# Everything a build depends on: committed and uncommitted source, the env
# files and NEXT_PUBLIC_ values baked into the bundle (hashed, never shown),
# and Node.
source_id() {
    {
        git ls-files -s -- .
        git ls-files -mo --exclude-standard -z -- . | sort -z | while IFS= read -r -d '' f; do
            printf '%s ' "$f"; [ -f "$f" ] && sha256sum < "$f" || echo gone
        done
        cat .env .env.local .env.production .env.production.local 2>/dev/null
        env | grep '^NEXT_PUBLIC_' | sort
        node -v
    } | sha256sum | cut -d' ' -f1
}

serving=''                      # the folder a running `next start` reads
if [ -s "${HYRAK_SERVING:-}" ]; then
    read -r pid dir < "$HYRAK_SERVING"
    kill -0 "$pid" 2>/dev/null && serving=$dir
fi

live=$(cat .next-live 2>/dev/null); good "$live" || live=''
id=$(source_id)
if [ "${1:-}" != --force ] && [ -n "$live" ] && [ "$(cat "$live/$MARK")" = "$id" ]; then
    echo "no source change since the last build" >&2
    echo "$live"; exit 0
fi

target=.next-a
[ -n "$live" ] && target=$(other "$live")
if [ "$target" = "$serving" ]; then
    target=$(other "$serving")
    # Overwriting an unserved build: until this one is done, the one being
    # served is the last good one.
    good "$serving" && live=$serving && echo "$live" > .next-live.tmp && mv .next-live.tmp .next-live
fi

rm -rf "$target"
HYRAK_DIST=$target timeout "${HYRAK_BUILD_TIMEOUT:-900}" npx next build >&2 9>&-
rc=$?
if [ $rc = 0 ] && [ -s "$target/BUILD_ID" ]; then
    echo "$id" > "$target/$MARK"
    echo "$target" > .next-live.tmp && mv .next-live.tmp .next-live
    echo "$target"; exit 0
fi
echo "build failed (exit $rc)" >&2
[ -n "$live" ] || exit 1
echo "$live"; exit 3
