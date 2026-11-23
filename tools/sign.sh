#!/usr/bin/env bash
# Authenticode-signs Windows executables with the StreamScope code-signing certificate (osslsigncode).
#   tools/sign.sh <file.exe> [more files...]
# Uses signing/StreamScope-CodeSigning.pfx and signing/pfx.pass (never committed or zipped).
set -euo pipefail
cd "$(dirname "$0")/.."
PFX=signing/StreamScope-CodeSigning.pfx; PASS=$(cat signing/pfx.pass)
for f in "$@"; do
  tmp="$f.signed"
  if ! osslsigncode verify -in "$f" 2>&1 | grep -q "No signature found"; then   # re-signing: drop the old signature
    (osslsigncode remove-signature -in "$f" -out "$f.unsigned" >/dev/null 2>&1 && mv "$f.unsigned" "$f") || rm -f "$f.unsigned"
  fi
  osslsigncode sign -pkcs12 "$PFX" -pass "$PASS" -h sha256 -n "StreamScope" -in "$f" -out "$tmp" >/dev/null
  mv "$tmp" "$f"
  osslsigncode verify -in "$f" -CAfile signing/codesign.crt 2>&1 | grep -qE "Signature verification: ok" && echo "signed + verified: $f" || { echo "VERIFY FAILED: $f"; exit 1; }
done
