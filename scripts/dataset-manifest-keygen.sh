#!/bin/bash
# ADR #362 dataset manifest: create the D10 local protected P-256 signing key used by
# browser-extension/scripts/build-dataset.mjs and publish-dataset.mjs. The private key never
# enters the repo; the manifest carries its keyId, and rotation means publishing a new keyId.
set -euo pipefail

KEY_DIR="${KEY_DIR:-$HOME/.myexodus-dataset-manifest-key}"
KEY_FILE="$KEY_DIR/dataset-manifest-key.pem"

mkdir -p "$KEY_DIR"
chmod 700 "$KEY_DIR"

if [ -f "$KEY_FILE" ]; then
  echo "Key already exists: $KEY_FILE (refusing to overwrite; delete it deliberately if rotating)" >&2
else
  openssl ecparam -name prime256v1 -genkey -noout -out "$KEY_FILE"
  chmod 600 "$KEY_FILE"
  echo "Created $KEY_FILE"
fi

echo
echo "SPKI public key base64 (single line):"
openssl ec -in "$KEY_FILE" -pubout -outform DER 2>/dev/null | base64 | tr -d '\n'
echo
