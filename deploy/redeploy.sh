#!/usr/bin/env bash
# Redeploy Scruple Talk to CT 304 on the Proxmox host.
set -euo pipefail

HOST="${PROXMOX_HOST:-root@192.168.0.100}"
CTID="${CTID:-304}"

ssh "$HOST" "pct exec $CTID -- bash -s" <<'REMOTE'
set -euo pipefail

ENV_FILE=/etc/scruple-talk/scruple-talk.env
SCRUPLE_CASH=/usr/local/bin/scruple-cash

cd /opt/scruple-talk
git fetch --depth 1 origin main
git reset --hard origin/main
pnpm install --frozen-lockfile
pnpm build

# Media and eCash storage directories, owned by the service user.
install -d -o scruple-talk -g scruple-talk /var/lib/scruple-talk/blossom
install -d -o scruple-talk -g scruple-talk -m 0700 \
  /var/lib/scruple-talk/ecash-mainnet

set_env() {
  local key="$1" value="$2"
  if grep -q "^${key}=" "$ENV_FILE"; then
    sed -i "s|^${key}=.*|${key}=${value}|" "$ENV_FILE"
  else
    printf '%s=%s\n' "$key" "$value" >> "$ENV_FILE"
  fi
}

set_env BLOSSOM_STORAGE_DIR /var/lib/scruple-talk/blossom
set_env BLOSSOM_PUBLIC_URL https://talk.scruple.money/media
set_env NOSTR_INDEXER_ENABLED true
set_env NOSTR_DATABASE_PATH /var/lib/scruple-talk/scruple-nostr.sqlite

# SIP-0002 mainnet eCash admission via https://scruple.grownostr.org.
# Testnet eCash admission is disabled.
if [ ! -x "$SCRUPLE_CASH" ]; then
  echo "ERROR: $SCRUPLE_CASH is missing. Run deploy/install-scruple-cash.sh first." >&2
  exit 1
fi

ECASH_PASS="$(sed -n 's/^ECASH_PASSPHRASE=//p' "$ENV_FILE" | head -1)"
if [ -z "$ECASH_PASS" ]; then
  ECASH_PASS="$(head -c 48 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 40)"
fi

sed -i '/^ECASH_TESTNET_/d' "$ENV_FILE"
set_env ECASH_ENABLED true
set_env ECASH_ACCEPTED_NETWORKS mainnet
set_env ECASH_MAINNET_MINT_URLS https://scruple.grownostr.org
set_env ECASH_SCRUPLE_CASH_BIN "$SCRUPLE_CASH"
set_env ECASH_MAINNET_WALLET_DIR /var/lib/scruple-talk/ecash-mainnet
set_env ECASH_ALLOW_LOCAL_MINTS false
set_env ECASH_PASSPHRASE "$ECASH_PASS"

# Initialize and join the eCash wallet if needed. The mnemonic is written once
# so received notes remain recoverable; back that file up offline.
provision_wallet() {
  local net="$1" dir="$2" join_url="${3:-}"
  if [ ! -f "$dir/wallet.json" ]; then
    local out
    out="$("$SCRUPLE_CASH" --network "$net" --wallet-dir "$dir" --passphrase "$ECASH_PASS" init)"
    printf '%s' "$out" | python3 -c 'import json,sys; print(json.load(sys.stdin)["mnemonic"])' \
      > "/etc/scruple-talk/ecash-${net}-mnemonic.txt"
    chmod 0600 "/etc/scruple-talk/ecash-${net}-mnemonic.txt"
    echo "Initialized $net eCash wallet; mnemonic saved to /etc/scruple-talk/ecash-${net}-mnemonic.txt"
  fi
  if [ -n "$join_url" ] && ! "$SCRUPLE_CASH" --network "$net" --wallet-dir "$dir" \
      --passphrase "$ECASH_PASS" balance 2>/dev/null | grep -q '"federation_id"'; then
    "$SCRUPLE_CASH" --network "$net" --wallet-dir "$dir" --passphrase "$ECASH_PASS" \
      join "$join_url" >/dev/null
    echo "Joined $net federation at $join_url"
  fi
}

provision_wallet mainnet /var/lib/scruple-talk/ecash-mainnet https://scruple.grownostr.org
chown -R scruple-talk:scruple-talk /var/lib/scruple-talk/ecash-mainnet
chmod 0700 /var/lib/scruple-talk/ecash-mainnet

# sed rewrites the file; restore the service-readable ownership and mode.
chown root:scruple-talk "$ENV_FILE"
chmod 0640 "$ENV_FILE"

systemctl restart scruple-talk

for _ in $(seq 1 30); do
  curl -fsS http://127.0.0.1:3001/api/health >/dev/null 2>&1 && break
  sleep 1
done
systemctl is-active scruple-talk
curl -fsS http://127.0.0.1:3001/api/health >/dev/null
curl -fsS http://127.0.0.1:3001/media >/dev/null
curl -fsS http://127.0.0.1:3001/api/config | jq -e '
  (.ecash.enabled == true) and
  (.ecash.acceptedNetworks == ["mainnet"]) and
  (.ecash.mints | length > 0) and
  (.ecash.mints | all(.network == "mainnet"))
' >/dev/null
echo "eCash config verified: $(curl -fsS http://127.0.0.1:3001/api/config | jq -c '.ecash')"
curl -fsS http://127.0.0.1:3001/api/nostr/overview?period=30d | jq -e '
  (.indexer.running == true)
' >/dev/null
echo "Nostr dashboard verified: $(curl -fsS http://127.0.0.1:3001/api/nostr/overview?period=30d | jq -c '.indexer')"
REMOTE

echo "Deployed to CT $CTID; https://talk.scruple.money"
