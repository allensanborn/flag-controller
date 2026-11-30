#!/bin/sh
# Re-renders the authentication diagrams in workspace.dsl into apps/docs/static/img/architecture/
# with Structurizr's own renderer. Needs Docker. Run from anywhere: ./docs/architecture/render.sh
set -eu

image=structurizr/structurizr:2026.10.26-playwright
here=$(cd "$(dirname "$0")" && pwd)
out="$here/../../apps/docs/static/img/architecture"
exports="$here/exports"

cleanup() {
  docker rm -f -v sz-local >/dev/null 2>&1 || true
  docker network rm sz-net >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker network create sz-net >/dev/null
docker run -d --name sz-local --network sz-net -v "$here:/usr/local/structurizr" "$image" local >/dev/null

# Wait for the local server to serve the workspace.
tries=0
until docker run --rm --network sz-net curlimages/curl:8.11.1 -fs -o /dev/null http://sz-local:8080/workspace/1/diagrams; do
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || { echo "Structurizr did not start" >&2; exit 1; }
  sleep 2
done

rm -rf "$exports"
mkdir -p "$exports"
docker run --rm --network sz-net -v "$exports:/out" "$image" \
  export -f svg -url http://sz-local:8080/workspace/1/diagrams -o /out

for pair in AuthContext:auth-context AuthContainers:auth-containers SignIn:auth-sign-in AuthorizedWrite:auth-authorized-write; do
  key=${pair%%:*}
  name=${pair#*:}
  src=$(find "$exports" -name "*$key.svg" ! -name "*-key.svg" | head -n 1)
  [ -n "$src" ] || { echo "No export for view $key" >&2; exit 1; }
  cp "$src" "$out/$name.svg"
done

echo "Rendered into $out"
