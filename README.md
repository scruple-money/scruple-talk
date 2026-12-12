# Scruple Talk

**Scruple Talk** is an exclusive, paid Nostr relay (`NIP-42` + `NIP-70`) and archival-ledger discussion forum for the [Scruple](https://scruple.money) (`XSL` / `℈`) cryptocurrency community.

- **Whitelist-only Nostr relay (read & write):** Both `REQ` and `EVENT` require NIP-42 authentication (`kind: 22242`) from a whitelisted Nostr public key.
- **0-Conf Mempool Admission (`5,000 grains`):** Sending at least **5,000 grains** (`0.00005 XSL` / `0.00005 ℈` — Scruple's exact `DUST_FLOOR`) to a unique BIP-350 Bech32m deposit address (`xsl1p…` / `txsl1p…` / `dxsl1p…`) immediately whitelists the bound `npub` upon clean mempool detection (refusing double-spent 0-conf transactions via Scruple `dsproofs`).
- **NIP-70 Protected Events Only:** Every event published to the relay MUST contain the `["-"]` tag and be published directly by its authenticated author (`blocked: only protected events ("-" tag) are accepted`).
- **Forum Client:** Styled faithfully after `scruple.money` (warm rag paper, Instrument Serif / Newsreader / JetBrains Mono / `℈` glyph, 0px architectural ledger rules), supporting **NIP-07** browser extensions and **NIP-46 `bunker://`** remote signers, NIP-7D topics (`kind: 11`), NIP-22 replies (`kind: 1111`), NIP-25 emoji reactions (`kind: 7`) with reactor avatars inside each reaction pill, NIP-09 deletions (`kind: 5`), safe inline images/markdown/code/mentions, external `kind: 0` profile hydration from public relays, per-author post-count badges beside every name, and user profile pages (`/u/<pubkey>`) listing each member's posts and the posts they reacted to.

---

## Architecture & Monorepo Layout

Built on **Node.js 26** (using built-in `node:sqlite` `DatabaseSync` in WAL mode — zero native addon compilation), **pnpm workspaces**, **TypeScript**, **`nostr-tools`**, **`ws`**, and **React + Vite**:

```text
scruple-talk/
├── packages/
│   ├── shared/     # Browser-safe Nostr schemas/builders, BIP-350 Bech32m codec, DTOs & Node SQLite migrations (@scruple-talk/shared/db)
│   ├── payment/    # Scruple deposit address allocators (pool | cli-wallet | mock), chain backends (rpc | explorer | mock), mempool poller, /api/* HTTP router
│   ├── relay/      # Exclusive NIP-42 + NIP-70 + NIP-11 + NIP-09 Nostr relay (ws) + SQLite event store
│   ├── server/     # Unified HTTP + WebSocket entrypoint composing relay, payment API, NIP-11, and built SPA client
│   └── client/     # Scruple Talk React + Vite forum client (scruple.money visual identity)
└── docs/
    ├── architecture.md   # Full protocol, API, event model, and SQLite schema spec
    ├── design-spec.md    # scruple.money visual design system specification
    └── scruple-chain.md  # Scruple post-quantum SQIsign/RandomX/BLAKE3 chain & RPC reference
```

---

## Quickstart (Local Development — Mock Mempool Mode)

Requirements: **Node.js `>= 22.5`** (tested on `v26.13.1`) and **pnpm `>= 10`** (tested on `12.23.0`).

```bash
# 1. Install dependencies across all workspace packages
pnpm install

# 2. Copy sample environment configuration (defaults to mock backend + dev simulator enabled)
cp .env.example .env

# 3. Build workspace packages
pnpm build

# 4. Run the unified server (port 3001) + Vite dev client (port 5173) in parallel
pnpm dev
```

Open **http://localhost:5173** in your browser:
1. Sign in via a **NIP-07** browser extension (`window.nostr`) or a **NIP-46 `bunker://`** remote signer — or enter any `npub1…` directly in the Payment Gate.
2. Generate a unique Bech32m deposit address (`dxsl1p…`).
3. In dev mock mode (`SCRUPLE_PAYMENT_BACKEND=mock` and `ENABLE_DEV_PAYMENT_SIMULATOR=true`), click **Simulate 5,000 grains mempool tx** (or `POST /api/dev/simulate-payment`) to test instant 0-conf whitelisting and live forum unlock.

---

## Production Deployment (Live Scruple Chain)

Scruple uses post-quantum **SQIsign Round-3 L1** keys (which have no public-only `xpub` derivation) and a keyless full node (`scruple node`). Scruple Talk therefore separates **address allocation** from **chain observation**.

### 1. Choose a Chain Observation Backend (`SCRUPLE_PAYMENT_BACKEND`)

- **Option A — Local Scruple Full Node (`SCRUPLE_PAYMENT_BACKEND=rpc`, recommended):**
  - Uses Scruple's custom JSON-RPC (`{ method, params }` with dynamic `.cookie` rotation via `X-Scruple-Cookie`), fast O(1) `seen_addresses` batch pre-filtering, `address_history(include_mempool: true)`, and `dsproofs` double-spend refusal.
  - Configure:
    ```env
    NODE_ENV=production
    SCRUPLE_NETWORK=mainnet
    SCRUPLE_PAYMENT_BACKEND=rpc
    SCRUPLE_RPC_URL=http://127.0.0.1:18332
    SCRUPLE_DATA_DIR=/var/lib/scruple   # or SCRUPLE_COOKIE_FILE=/path/to/.cookie
    ```
- **Option B — Public or Self-Hosted Scruple Explorer (`SCRUPLE_PAYMENT_BACKEND=explorer`):**
  - Queries `https://explorer.scruple.money/api/address/<addr>` (or `https://explorer.scruple.money/testnet` for testnet) and verifies 0-conf transactions via `/api/tx/<txid>` (`double_spend_detected`).
  - Configure:
    ```env
    NODE_ENV=production
    SCRUPLE_NETWORK=mainnet
    SCRUPLE_PAYMENT_BACKEND=explorer
    SCRUPLE_EXPLORER_URL=https://explorer.scruple.money
    ```

### 2. Choose an Address Allocator (`SCRUPLE_ADDRESS_ALLOCATOR`)

- **Watch-Only Pre-Derived Address Pool (`pool`, recommended for production — zero private keys on server):**
  1. Offline, pre-derive receiving addresses from your Scruple wallet (`scruple wallet new` / `scruple wallet list --network mainnet`) and save one address per line to a file (Bech32m `xsl1p…` or legacy `xsl1:<64-hex>`).
  2. Configure:
     ```env
     SCRUPLE_ADDRESS_ALLOCATOR=pool
     SCRUPLE_ADDRESS_POOL_FILE=/etc/scruple-talk/deposit-addresses.txt
     ```
- **Local `scruple` CLI Wallet (`cli-wallet`):**
  - Derives fresh addresses on demand via mutex-serialized `scruple wallet new`:
    ```env
    SCRUPLE_ADDRESS_ALLOCATOR=cli-wallet
    SCRUPLE_WALLET_PATH=/var/lib/scruple-talk/wallet.json
    SCRUPLE_BIN=scruple
    SCRUPLE_PASSPHRASE=   # optional, passed via env only
    ```

### 3. Build & Run Unified Production Server

When `packages/client/dist` is built, `@scruple-talk/server` serves NIP-11 (`Accept: application/nostr+json`), the exclusive WebSocket relay (`/` and `/ws`), `/api/*`, and the static SPA client from a single process:

```bash
pnpm build
RELAY_PUBLIC_URL=wss://talk.scruple.money PORT=3001 pnpm start
```

---

## Environment Variables

See [`.env.example`](./.env.example) for the complete annotated list. Key variables:

| Variable | Default | Description |
|---|---|---|
| `NODE_ENV` | `development` | `development` \| `production` \| `test` (disables dev simulator in `production`) |
| `HOST` / `PORT` | `127.0.0.1` / `3001` | Unified HTTP + WebSocket listen host and port |
| `DATABASE_PATH` | `./data/scruple-talk.sqlite` | SQLite WAL database path |
| `RELAY_PUBLIC_URL` | `ws://localhost:3001` | Canonical relay WebSocket URL verified in NIP-42 `relay` tags |
| `RELAY_ADDITIONAL_URLS` | `""` | Optional comma-separated extra allowed NIP-42 relay URLs |
| `AUTH_WINDOW_SECONDS` | `600` | Allowed ±seconds clock skew on NIP-42 `kind: 22242` `created_at` |
| `SCRUPLE_NETWORK` | `devnet` | `mainnet` (`xsl1p…`) \| `testnet` (`txsl1p…`) \| `devnet` (`dxsl1p…`) |
| `SCRUPLE_MIN_PAYMENT_GRAINS` | `5000` | Minimum Scruple grains for whitelist admission (`5000` = `0.00005 XSL`) |
| `SCRUPLE_PAYMENT_BACKEND` | `mock` | `rpc` \| `explorer` \| `mock` |
| `SCRUPLE_ADDRESS_ALLOCATOR` | auto | `pool` \| `cli-wallet` \| `mock` |
| `SCRUPLE_POLL_INTERVAL_MS` | `5000` | Background mempool polling interval (ms) |
| `WHITELIST_SEED_PUBKEYS` / `ADMIN_NPUBS` | `""` | Comma-separated `npub1…` or hex pubkeys pre-whitelisted at startup |
| `PROFILE_RELAYS` | `purplepag.es,damus,nos.lol,nostr.band` | Comma-separated external relays for `kind: 0` profile hydration |

---

## Workspace Scripts

| Command | Description |
|---|---|
| `pnpm dev` | Run server (`tsx watch`) and Vite client concurrently |
| `pnpm dev:server` | Run only the unified server on `:3001` |
| `pnpm dev:client` | Run only the Vite client on `:5173` |
| `pnpm build` | Compile all TypeScript packages and bundle the Vite client |
| `pnpm start` | Start the compiled production server (`packages/server/dist/index.js`) |
| `pnpm typecheck` | Run `tsc --noEmit` across all workspace packages |
| `pnpm test` | Run all Vitest suites across all workspace packages |

---

## License

MIT — see [`LICENSE`](./LICENSE).
