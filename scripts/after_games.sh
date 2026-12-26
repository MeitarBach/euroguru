#!/bin/bash
# The unattended after-game data run (backend/run_after_games.py) on a clean Linux machine,
# such as a Claude Code cloud environment. Builds the API's Python environment when it is
# missing, then runs it. Arguments go to run_after_games.py.
#
#   scripts/after_games.sh [--dry-run | --rehearse]
#   scripts/after_games.sh --research-env   # only the models' environment: gigabytes, so the
#                                           # run asks for it once there is a game to process
#
# Needs S3_ACCESS_KEY, S3_SECRET_KEY and DUNKEST_API_TOKEN in the environment.
set -euo pipefail
cd "$(dirname "$0")/.."
ENVS="${EUROGURU_ENVS:-/opt/euroguru}"

build() {  # name, requirements: a venv is only used once its install finished
    [ -f "$ENVS/$1/.ready" ] && return
    rm -rf "${ENVS:?}/$1"
    mkdir -p "$ENVS"
    if command -v uv >/dev/null; then
        uv venv -q "$ENVS/$1" && uv pip install -q --python "$ENVS/$1/bin/python" -r "$2"
    else
        python3 -m venv "$ENVS/$1" && "$ENVS/$1/bin/pip" install -q -r "$2"
    fi
    touch "$ENVS/$1/.ready"
}
if [ "${1:-}" = "--research-env" ]; then
    # run.sh looks for its venv beside itself; one that is already there is used as it is.
    [ -x research/expected_model/venv/bin/python ] && exit 0
    build research research/expected_model/requirements.txt
    ln -sfn "$ENVS/research" research/expected_model/venv
    exit 0
fi
build api backend/requirements.txt

for name in S3_ACCESS_KEY S3_SECRET_KEY DUNKEST_API_TOKEN; do
    if [ -z "${!name:-}" ]; then
        echo "$name is not set in this environment."
        echo "AFTER_GAMES=FAILED"
        exit 1
    fi
done
cd backend
exec "$ENVS/api/bin/python" run_after_games.py "$@"
