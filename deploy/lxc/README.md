# Deploying Scruple Talk

Scruple Talk runs as a single Node.js process that serves the forum SPA, the
NIP-42/NIP-70 Nostr relay, the payment API, and NIP-11 metadata. It is exposed
only through a Cloudflare Tunnel at `https://talk.scruple.money`; the container
never publishes a port to the LAN.

## Current deployment

| Item | Value |
| --- | --- |
| Proxmox host | `192.168.0.100` (root over SSH) |
| Container | CT 304 `scruple-talk`, Debian 12, `192.168.0.79`, 2 cores / 2 GB / 8 GB |
| App checkout | `/opt/scruple-talk` (Node.js 26, pnpm 12.23.0, built in place) |
| App service | `scruple-talk.service` (`127.0.0.1:3001`, dedicated `scruple-talk` user) |
| Runtime config | `/etc/scruple-talk/scruple-talk.env` (root:scruple-talk, 0640) |
| SQLite database | `/var/lib/scruple-talk/scruple-talk.sqlite` (WAL, service-user owned) |
| Payment backend | `explorer` on Scruple **mainnet** via `https://explorer.scruple.money` |
| Address allocator | `pool` — 200 watch-only pre-derived `xsl1p…` deposit addresses |
| eCash admission | SIP-0002 **mainnet** only via `https://scruple.grownostr.org` |
| eCash CLI | `/usr/local/bin/scruple-cash` 0.1.0 (built from `scruple-money/scruple-mint`) |
| eCash wallet | `/var/lib/scruple-talk/ecash-mainnet` (service-user owned, passphrase in env) |
| eCash mnemonic | `/etc/scruple-talk/ecash-mainnet-mnemonic.txt` (0600) and `/root/scruple-talk-wallet-backup/` on the host |
| Address pool file | `/etc/scruple-talk/deposit-addresses.txt` (0644) |
| Wallet | `/etc/scruple-talk/wallet.json` (encrypted; not used at runtime) |
| Tunnel | `scruple-talk` (`a2040fab-27d1-41a1-af5e-f9c7461f8e25`) |
| Tunnel token | `/etc/cloudflared/token` (root, 0600) inside CT 304 |
| Public host | `talk.scruple.money` (CNAME → tunnel, proxied) |

The deposit-address pool was generated from a fresh mainnet SQIsign HD wallet.
The 24-word recovery phrase and an encrypted wallet backup are stored at:

- Inside CT 304: `/etc/scruple-talk/wallet-first-output.txt` and
  `/etc/scruple-talk/wallet.json` (0600).
- On the Proxmox host: `/root/scruple-talk-wallet-backup/` (0700).

The runtime never needs the wallet or its passphrase: it only imports the public
address pool. Keep the recovery phrase offline; it recovers every address in the
pool.

Tunnel ingress is managed remotely through the Cloudflare API, so there is no
local `config.yml`. The tunnel forwards `talk.scruple.money` to
`http://127.0.0.1:3001`.

## Redeploy

```bash
bash deploy/redeploy.sh
```

Override `PROXMOX_HOST` or `CTID` if the target changes. The script updates the
checkout in CT 304, reinstalls dependencies, rebuilds all workspace packages,
configures Blossom and SIP-0002 eCash admission, initializes/joins the eCash
wallet when needed, restarts the service, and verifies `/api/health`,
`/media`, and the eCash config.

The eCash feature needs the `scruple-cash` CLI. It is already installed; after
rebuilding CT 304 from scratch, install it first with:

```bash
bash deploy/install-scruple-cash.sh   # builds scruple-cash from source in CT 304
```

The deploy script aborts with a clear error if `scruple-cash` is missing.

> **eCash is mainnet-only.** The production federation is
> `https://scruple.grownostr.org`, and `ECASH_ACCEPTED_NETWORKS` is pinned to
> `mainnet` (testnet eCash tokens are rejected). The eCash wallet mnemonic is a
> separate 24-word backup from the L1 wallet: keep
> `/etc/scruple-talk/ecash-mainnet-mnemonic.txt` safe, or received notes cannot
> be recovered.

## Operations

```bash
# From the Proxmox host
pct exec 304 -- systemctl status scruple-talk cloudflared
pct exec 304 -- journalctl -u scruple-talk -f
pct exec 304 -- journalctl -u cloudflared -f
pct exec 304 -- curl -s http://127.0.0.1:3001/api/health | jq .
pct exec 304 -- curl -s -H 'Accept: application/nostr+json' http://127.0.0.1:3001/ | jq .
pct exec 304 -- sqlite3 /var/lib/scruple-talk/scruple-talk.sqlite \
  'select count(*) from deposit_address_pool; select count(*) from invoices;'
# eCash wallet balance / joined federations
pct exec 304 -- bash -c '
  PASS="$(sed -n "s/^ECASH_PASSPHRASE=//p" /etc/scruple-talk/scruple-talk.env)"
  /usr/local/bin/scruple-cash --network mainnet \
    --wallet-dir /var/lib/scruple-talk/ecash-mainnet --passphrase "$PASS" balance
'
```

## Extending the deposit-address pool

The pool is imported into SQLite when the service starts. To add more
watch-only addresses, derive them from the backed-up wallet and append them to
the pool file, then restart the service:

```bash
# On CT 304; the passphrase is stored in /etc/scruple-talk/wallet.env.
set -a; . /etc/scruple-talk/wallet.env; set +a
for i in $(seq 1 50); do
  /usr/local/bin/scruple wallet new --wallet /etc/scruple-talk/wallet.json \
    | grep -o 'xsl1:[0-9a-f]\{64\}' >> /etc/scruple-talk/deposit-addresses.txt
done
systemctl restart scruple-talk
```

If the pool is exhausted the API returns `503 pool_exhausted` for new invoices,
so top it up before the last addresses are claimed.

## Notes

- The app is bound to `127.0.0.1`; Cloudflare terminates TLS and sets
  `X-Forwarded-Proto`/`X-Forwarded-Host`. `PUBLIC_URL` and `RELAY_PUBLIC_URL` are
  pinned to the public HTTPS/WSS origins so canonical links, Open Graph tags,
  and NIP-42 relay-tag validation stay correct.
- The relay accepts only NIP-70 protected events (`["-"]` tag) and requires
  NIP-42 authentication from a whitelisted pubkey. Admission is triggered by a
  clean 0-conf mempool payment of at least 5,000 grains to the invoice address.
- `WHITELIST_SEED_PUBKEYS` is empty by default; add comma-separated
  `npub1…`/hex operator pubkeys there and restart if you want pre-whitelisted
  accounts.
- **NIP-29 Chatrooms & Relay Admins:** Configure `ADMIN_NPUBS` (or
  `ADMIN_PUBKEYS`, comma-separated `npub1…` or 64-char hex) in
  `/etc/scruple-talk/scruple-talk.env` to grant admin rights (auto-whitelisted,
  Blossom blob moderation, and exclusive NIP-29 chatroom creation/moderation).
  Set `RELAY_SECRET_KEY` (64-char hex or `nsec1…`) to pin the relay's NIP-29
  metadata signing identity, or leave it unset to auto-generate and persist it
  in SQLite `server_kv` (`relay_nip29_secret_key`).
