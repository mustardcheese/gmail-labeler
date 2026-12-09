#!/usr/bin/env bash
# Builds the Blob function from sorter.mjs, inlining prompts/categories.md.
# Usage: GMAIL_SORTER_WEBHOOK=<the automation's webhook url> blob/build.sh > /tmp/index.js
set -euo pipefail
cd "$(dirname "$0")"
: "${GMAIL_SORTER_WEBHOOK:?set GMAIL_SORTER_WEBHOOK}"
tmp=$(mktemp -d)
python3 - "$tmp/sorter.mjs" <<'PY'
import json, os, sys
src = open("sorter.mjs").read()
src = src.replace("__CATEGORIES_MD__", json.dumps(open("../prompts/categories.md").read()))
src = src.replace("__WEBHOOK_URL__", json.dumps(os.environ["GMAIL_SORTER_WEBHOOK"]))
open(sys.argv[1], "w").write(src)
PY
bun build "$tmp/sorter.mjs" --format esm --external blob
