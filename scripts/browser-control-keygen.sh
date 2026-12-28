#!/bin/bash
# ADR #369 Step 11: create the D10 local protected P-256 VPS control-signing key. It signs
# server time proofs (and, at Step 12, device revocation receipts). The public key is pinned
# in browser-extension public config; the private key never enters the repo and is loaded on
# the VPS as MX_BROWSER_CONTROL_KEY_PKCS8_B64 (deploy is Step 15, owner-gated).
set -euo pipefail

KEY_DIR="${KEY_DIR:-$HOME/.myexodus-browser-control-key}"
KEY_FILE="$KEY_DIR/browser-control-key.pem"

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
