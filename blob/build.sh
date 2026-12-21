#!/usr/bin/env bash
# Builds the Blob function from sorter.mjs, inlining prompts/categories.md.
# Usage: GMAIL_SORTER_WEBHOOK=<the automation's webhook url> blob/build.sh > /tmp/index.js
#   SORTER_BACKEND=blob (default) | openrouter   who classifies (see sorter.mjs)
#   OPENROUTER_MODEL=<slug>   turns on OpenRouter (needs the OPENROUTER_API_KEY secret on the
#                             function): the backend in openrouter mode, else the fallback
set -euo pipefail
cd "$(dirname "$0")"
: "${GMAIL_SORTER_WEBHOOK:?set GMAIL_SORTER_WEBHOOK}"
tmp=$(mktemp -d)
python3 - "$tmp/sorter.mjs" <<'PY'
import json, os, sys
src = open("sorter.mjs").read()
src = src.replace("__CATEGORIES_MD__", json.dumps(open("../prompts/categories.md").read()))
src = src.replace("__WEBHOOK_URL__", json.dumps(os.environ["GMAIL_SORTER_WEBHOOK"]))
backend = os.environ.get("SORTER_BACKEND", "blob")
assert backend in ("blob", "openrouter"), backend
model = os.environ.get("OPENROUTER_MODEL") or None
assert backend == "blob" or model, "openrouter mode needs OPENROUTER_MODEL"
src = src.replace("__BACKEND__", json.dumps(backend)).replace("__OPENROUTER_MODEL__", json.dumps(model))
open(sys.argv[1], "w").write(src)
PY
bun build "$tmp/sorter.mjs" --format esm --external blob
