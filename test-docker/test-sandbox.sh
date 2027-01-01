#!/bin/bash
# Build the Python sandbox, start it as docker-compose.yml does, and check that it holds.
# The groups of checks run side by side, each with its own sandbox. See ADR/llm-run-python.md.

set -e
cd "$(dirname "${BASH_SOURCE[0]}")/.."

# Compose reads the whole file, though only one service is started.
export SEARXNG_SECRET=unused
groups=(works shut_in limits hanging_up pace)
logs=$(mktemp -d)

sandbox() {
    docker compose -p "comfy-sandbox-test-$1" -f docker-compose.yml "${@:2}"
}

cleanup() {
    for group in "${groups[@]}"; do
        {
            sandbox "$group" rm -fsv python-sandbox
            docker volume rm "comfy-sandbox-test-${group}_python-sandbox"
        } >/dev/null 2>&1 &
    done
    wait
    rm -rf "$logs"
}
trap cleanup EXIT

options=()
if docker info 2>&1 | grep -q "No memory limit support"; then
    options+=(--no-memory-cgroup)
fi

sandbox build build --quiet python-sandbox

check() {
    sandbox "$1" up -d --no-build python-sandbox || return 1
    docker run --rm --user 1000:1000 --network none \
        -v "comfy-sandbox-test-$1_python-sandbox:/run/sandbox" \
        -v "$PWD/test-docker/check_sandbox.py:/check_sandbox.py:ro" \
        nerwander/comfy-chatbot-python:latest \
        python -u /check_sandbox.py "$1" "${options[@]}"
}

declare -A jobs
for group in "${groups[@]}"; do
    check "$group" >"$logs/$group" 2>&1 &
    jobs[$group]=$!
done

status=0
for group in "${groups[@]}"; do
    wait "${jobs[$group]}" || status=1
    echo "== $group"
    cat "$logs/$group"
done
exit "$status"
