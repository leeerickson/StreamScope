#!/usr/bin/env bash
# Builds StreamScope-ui.zip (an interface update) from web/. Bump web/ui-version.txt first:
#   version=<new UI version>      requiresApp=<oldest StreamScope.exe version it works with>
set -euo pipefail
cd "$(dirname "$0")/.."
out="dist/StreamScope-ui.zip"
rm -f "$out"
(cd web && zip -q -r "../$out" .)
echo "Built $out ($(grep '^version=' web/ui-version.txt))"
