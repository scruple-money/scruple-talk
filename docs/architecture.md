# Scruple Talk — Technical Architecture & Nostr Protocol Specification

> **Status:** Authoritative Engineering Contract  
> **Scope:** Exclusive Paid Nostr Relay (`NIP-42` + `NIP-70`), Scruple Payment & Mempool Whitelist Service, and Scruple Talk Web Forum Client  
> **Companion Specs:** Visual Design System (`docs/design-spec.md`), Scruple Chain Protocol & Units (`docs/scruple-chain.md`)

---

## 1. System Overview & Technology Stack

**Scruple Talk** is an exclusive, paid Nostr relay and web-based discussion forum for the Scruple project. Access to **both reading (`REQ`) and writing (`EVENT`)** on the relay is strictly restricted to Nostr public keys (`npub` / hex `pubkey`) that have paid **at least 5,000 grains of Scruple** to a unique generated deposit address, granted immediately upon mempool detection (0-conf or confirmed).

### 1.1 Runtime & Stack Selection

- **Node.js `>= 22.5` (tested on `v26.13.1`)** with built-in **`node:sqlite` (`DatabaseSync`)** — zero native C++ addon compilation (eliminates `better-sqlite3` ABI build risks), synchronous transactional API, WAL mode.
- **Package manager:** `pnpm` workspaces with TypeScript (strict ESM `"type": "module"`).
- **Nostr library:** `nostr-tools` (`^2.26.1`) shared across `shared`, `relay`, and `client` for Schnorr signatures (`@noble/curves`), NIP-19 (`npub`/`nevent`/`nprofile`), NIP-42 helpers, NIP-46 `BunkerSigner`, and `SimplePool`.
- **WebSocket server:** `ws` (`^8.23.1`) attached to Node's built-in `node:http` server.
- **Web client:** React 19 + Vite + TypeScript, styled strictly to `docs/design-spec.md`.

### 1.2 High-Level Architecture

```mermaid
flowchart LR
  subgraph Browser["Web Forum Client (packages/client)"]
    UI["Forum UI + Payment Gate"]
    Signer["NostrSigner (NIP-07 / NIP-46 Bunker)"]
    RC["Exclusive Relay WS Client (NIP-42 + NIP-70)"]
    PP["External Profile Hydrator (Kind 0 Pool)"]
  end

  subgraph Server["Single Unified Node Process (packages/server)"]
    HTTP["HTTP Server (node:http)"]
    API["Payment & Config REST API (/api/*)"]
    Poller["Scruple Mempool Poller"]
    NIP11["NIP-11 Document Handler"]
    Relay["Exclusive Nostr Relay (WS / + /ws)"]
    DB[("SQLite WAL (node:sqlite)\nwhitelist | invoices | events | event_tags | deleted_events")]
  end

  subgraph External["External Infrastructure"]
    Chain["Scruple Node RPC (.cookie) / explorer.scruple.money\n(or MockPaymentBackend in dev)"]
    Alloc["Address Allocator\n(Watch-Only Pool / scruple CLI / Mock Bech32m)"]
    PubRelays["Public Nostr Relays\npurplepag.es, damus, nos.lol, nostr.band"]
    Bunker["NIP-46 Remote Signer Relays"]
  end

  UI --> Signer
  Signer -.->|NIP-46| Bunker
  UI -->|/api/*| HTTP
  RC <-->|WS + NIP-42 AUTH| HTTP
  PP <-->|REQ kind:0| PubRelays

  HTTP --> API
  HTTP --> NIP11
  HTTP -->|Upgrade: websocket| Relay
  API --> DB
  API --> Alloc
  API --> Chain
  Poller --> Chain
  Poller --> DB
  Relay --> DB
```

---

## 2. Monorepo Layout & Package Boundaries

The repository uses a 5-package pnpm monorepo where `packages/payment` and `packages/relay` have **zero compile-time dependency on each other** — they communicate through shared contracts in `packages/shared` and the shared SQLite database, and are wired together in the minimal `packages/server` entrypoint.

```text
scruple-talk/
├── package.json                      # Root scripts (dev, build, test, typecheck)
├── pnpm-workspace.yaml               # packages: ["packages/*"]
├── tsconfig.base.json                # Shared strict TS config (ES2023, NodeNext/Bundler)
├── .env.example                      # Documented environment variables
├── docs/
│   ├── architecture.md               # Protocol, API, event model, and SQLite schema specification
│   ├── design-spec.md                # scruple.money visual design system specification
│   └── scruple-chain.md              # Scruple protocol, grain units, RPC/explorer reference
└── packages/
    ├── shared/                       # Frozen shared types, Nostr schemas, Bech32m codec, SQLite schema
    │   ├── package.json
    │   ├── tsconfig.json
    │   └── src/
    │       ├── index.ts              # Barrel re-exports
    │       ├── nostr.ts              # Event kinds, NIP-70/NIP-42/NIP-22/NIP-25 helpers, categories
    │       ├── api.ts                # REST API DTOs & error types
    │       ├── payment.ts            # PaymentBackend, AddressAllocator, DepositCheckResult, WhitelistStore, HttpHandler
    │       ├── scruple-address.ts    # Pure-TS BIP-350 Bech32m (xsl1p/txsl1p/dxsl1p) & legacy xsl1: codec + grain formatting
    │       └── db.ts                 # SQLite DatabaseSync opener + idempotent schema migrations
    │
    ├── payment/                      # Scruple payment service, mempool poller, /api/* HTTP router
    │   ├── package.json
    │   ├── tsconfig.json
    │   ├── src/
    │   │   ├── index.ts              # Exports createPaymentModule, PaymentService, PaymentPoller, backends
    │   │   ├── store.ts              # SQLite CRUD for invoices, deposit_address_pool & whitelist tables
    │   │   ├── service.ts            # Idempotent invoice creation, status resolution, atomic 0-conf whitelisting
    │   │   ├── poller.ts             # Background batch 0-conf mempool + confirmed balance poller
    │   │   ├── router.ts             # Framework-free node:http handler for /api/* (incl. dev simulate)
    │   │   ├── allocators/
    │   │   │   ├── index.ts          # Auto-selects pool > cli-wallet > mock
    │   │   │   ├── pool.ts           # Watch-only SCRUPLE_ADDRESS_POOL_FILE allocator (production recommended)
    │   │   │   ├── cli-wallet.ts     # Mutex-serialized `scruple wallet new` CLI allocator
    │   │   │   └── mock.ts           # Deterministic SHA-256 -> valid BIP-350 Bech32m mock allocator
    │   │   └── backends/
    │   │       ├── index.ts          # Factory selecting rpc | explorer | mock from env
    │   │       ├── rpc.ts            # Scruple Node custom JSON-RPC (.cookie + seen_addresses + address_history + dsproofs)
    │   │       ├── explorer.ts       # explorer.scruple.money REST API (/api/address + /api/tx double-spend check)
    │   │       └── mock.ts           # Deterministic local dev/test mempool backend
    │   └── tests/
    │       └── payment.test.ts       # Unit + HTTP + mempool whitelisting + dsproof tests
    │
    ├── relay/                        # Exclusive Nostr relay (NIP-42, NIP-70, NIP-11, NIP-09, NIP-01)
    │   ├── package.json
    │   ├── tsconfig.json
    │   ├── src/
    │   │   ├── index.ts              # Exports createRelayModule, NostrRelay, SQLiteEventStore
    │   │   ├── nip42.ts              # Challenge gen, URL normalization, kind 22242 verification
    │   │   ├── nip70.ts              # Mandatory "-" tag + author==authed_pubkey enforcement
    │   │   ├── nip11.ts              # NIP-11 relay info JSON handler
    │   │   ├── filters.ts            # NIP-01 filter matching (in-memory live fanout + SQL compiler)
    │   │   ├── store.ts              # SQLite events/event_tags/deleted_events, replaceable & NIP-09 logic
    │   │   ├── whitelist.ts          # SQLiteWhitelistStore (live indexed reads of whitelist table)
    │   │   ├── relay.ts              # WebSocket session manager, AUTH/REQ/CLOSE/EVENT dispatch
    │   │   └── standalone.ts         # Standalone relay runner for isolated testing
    │   └── tests/
    │       └── relay.test.ts         # Comprehensive WS protocol tests (NIP-42, NIP-70, NIP-09, NIP-11)
    │
    ├── server/                       # Thin (~60 LOC) composition entrypoint wiring relay + payment + static UI
    │   ├── package.json
    │   ├── tsconfig.json
    │   └── src/
    │       └── index.ts              # Boots SQLite, seed whitelist, payment poller, HTTP + WS server
    │
    └── client/                       # React + Vite + TypeScript forum web app
        ├── package.json
        ├── tsconfig.json
        ├── vite.config.ts            # Proxies /api -> http://localhost:3001
        ├── index.html
        ├── src/
        │   ├── main.tsx
        │   ├── App.tsx
        │   ├── styles/               # Tokens, typography, layout matching docs/design-spec.md
        │   ├── lib/
        │   │   ├── signer.ts         # Unified NostrSigner (NIP-07 window.nostr + NIP-46 BunkerSigner)
        │   │   ├── relay-client.ts   # Exclusive WS client w/ auto NIP-42 AUTH, NIP-70 tagging, reconnect
        │   │   ├── profile-pool.ts   # Public relay kind 0 hydrator + two-tier cache + SVG identicons
        │   │   ├── api-client.ts     # Typed fetch client for /api/*
        │   │   └── content.ts        # Safe markdown/code/link/image/nostr: mention renderer (no raw HTML)
        │   ├── state/                # AuthContext, RelayContext, ForumContext
        │   ├── components/           # Header, AuthModal, PaymentGate, CategoryList, TopicList, ThreadView, Composer, ReactionBar, EmojiPicker, Avatar
        │   └── pages/                # ForumIndexPage, CategoryPage, TopicPage, PaywallPage
        └── tests/
            └── client.test.ts        # Unit tests for content renderer, signer, profile cache, event builders
```

### 2.1 Package Dependency Matrix

| Package | Path | Dependencies |
|---|---|---|
| `@scruple-talk/shared` | `packages/shared/**` | `nostr-tools` |
| `@scruple-talk/payment` | `packages/payment/**` | `@scruple-talk/shared` |
| `@scruple-talk/relay` | `packages/relay/**` | `@scruple-talk/shared`, `nostr-tools`, `ws` |
| `@scruple-talk/client` | `packages/client/**` | `@scruple-talk/shared`, `nostr-tools`, `react`, `vite` |
| `@scruple-talk/server` | `packages/server/**` | `@scruple-talk/shared`, `@scruple-talk/payment`, `@scruple-talk/relay` |

---

## 3. Exclusive Nostr Relay Protocol Specification

### 3.1 Connection & Forced NIP-42 Authentication

```mermaid
sequenceDiagram
  participant C as Client (NIP-07 / NIP-46)
  participant R as Exclusive Relay
  participant DB as SQLite (whitelist)

  C->>R: WebSocket Upgrade (/)
  R-->>C: ["AUTH", "<64-hex-challenge>"]
  C->>C: Sign kind 22242 (relay + challenge)
  C->>R: ["AUTH", <signed-22242-event>]
  R->>R: Verify kind, sig, id, created_at (±600s), challenge, normalized relay URL
  R-->>C: ["OK", "<auth-id>", true, ""]

  C->>R: ["REQ", "sub1", {"kinds":[11]}]
  R->>DB: SELECT 1 FROM whitelist WHERE pubkey = ?
  alt Not Whitelisted
    R-->>C: ["CLOSED", "sub1", "restricted: pubkey not whitelisted; pay >= 5,000 grains of Scruple"]
  else Whitelisted
    R-->>C: ["EVENT", "sub1", <event>]
    R-->>C: ["EOSE", "sub1"]
  end

  C->>R: ["EVENT", <signed-event>]
  R->>R: Verify AUTH + whitelist + NIP-70 ["-"] + author==authed + sig
  alt Missing ["-"] tag
    R-->>C: ["OK", "<id>", false, "blocked: only protected events (\"-\" tag) are accepted"]
  else Valid protected event
    R->>DB: Persist event + index event_tags
    R-->>C: ["OK", "<id>", true, ""]
  end
```

#### Per-Connection State
Each WebSocket connection maintains:
```ts
interface RelayConnectionState {
  id: string;
  challenge: string;                          // 32 random bytes as 64-char lowercase hex
  authedPubkeys: Set<string>;                 // Lowercase 64-char hex pubkeys authenticated on this WS
  subscriptions: Map<string, NostrFilter[]>;  // Active subId -> validated filters
  connectedAt: number;
}
```
1. **Immediate Challenge:** Upon `connection`, the relay generates `challenge = randomBytes(32).toString('hex')` and immediately sends `["AUTH", challenge]`.
2. **Validating `["AUTH", event]`:**
   Every check below MUST pass; otherwise return `["OK", event?.id ?? "", false, "invalid: <reason>"]`:
   - `event` is a well-formed Nostr event object (`id` 64-hex, `pubkey` 64-hex lowercase, `sig` 128-hex, `created_at` integer, `tags` `string[][]`, `content` string).
   - `event.kind === 22242`.
   - `getEventHash(event) === event.id` and `verifyEvent(event) === true`.
   - Timestamp window: `Math.abs(Math.floor(Date.now() / 1000) - event.created_at) <= config.authWindowSeconds` (default `600`, i.e., ±10 minutes).
   - Challenge tag: contains `["challenge", c]` matching `conn.challenge` using `crypto.timingSafeEqual`.
   - Relay URL tag: contains `["relay", rawUrl]` where `normalizeRelayUrl(rawUrl) === normalizeRelayUrl(config.relayPublicUrl)` (see §3.1.1).
   - On success: `conn.authedPubkeys.add(event.pubkey)` and reply `["OK", event.id, true, ""]`. **Never store or broadcast kind `22242` events.**
3. **Why `AUTH` succeeds for non-whitelisted pubkeys while `REQ`/`EVENT` return `restricted:`:**
   - Strictly follows NIP-42 separation of *authentication* (verifying identity) vs. *authorization* (checking whitelist).
   - Allows the client to unambiguously distinguish **unauthenticated** (`auth-required:`) from **authenticated-but-unpaid** (`restricted:`).
   - Allows a user who authenticates before paying to stay connected and gain instant `REQ`/`EVENT` access the moment their 5,000-grain payment hits the mempool, with zero re-auth friction.

#### 3.1.1 Relay URL Normalization (`normalizeRelayUrl`)
Implemented in `@scruple-talk/shared` so relay and client always agree:
1. Parse with `new URL(raw.trim())`.
2. Require `protocol === 'ws:' || protocol === 'wss:'`.
3. Lowercase `protocol` and `hostname`.
4. Omit default ports (`80` for `ws:`, `443` for `wss:`).
5. Strip trailing slashes from `pathname` (`/` -> `""`, `/ws/` -> `/ws`).
6. Ignore empty query/hash.
7. Return `${protocol}//${host}${normalizedPath}` (e.g. `wss://talk.scruple.money` or `ws://localhost:3001`).

### 3.2 `REQ` Enforcement (Read Gating)

When receiving `["REQ", subId, ...filters]`:
1. Validate `subId` is a non-empty string (`<= 64` chars) and `filters.length >= 1 && filters.length <= 10`.
2. **Auth gate:** If `conn.authedPubkeys.size === 0`:
   - Re-send `["AUTH", conn.challenge]`.
   - Send `["CLOSED", subId, "auth-required: NIP-42 authentication required"]`.
   - Return immediately (do not register subscription).
3. **Whitelist gate:** Synchronously check SQLite `whitelistStore.hasAnyWhitelisted(conn.authedPubkeys)`.
   - If `false`: send `["CLOSED", subId, "restricted: pubkey not whitelisted; send >= 5,000 grains of Scruple to gain access"]`.
   - Return immediately (do not register subscription).
4. **Limits:** Enforce `max_subscriptions = 20` per connection (replacing an existing `subId` does not increase count). Clamp each filter's `limit` to `max_limit = 500` (default `500` if omitted).
5. **Query & Stream:** Query SQLite for events matching ANY filter in `filters` (logical OR across filters, logical AND across fields inside a filter per NIP-01), ordered by `created_at DESC, id ASC`, deduplicated by `id`. Emit `["EVENT", subId, event]` for each, then `["EOSE", subId]`.
6. **Live Fanout:** Store `conn.subscriptions.set(subId, filters)`. On future published events, deliver `["EVENT", subId, event]` only to connections with matching filters whose `authedPubkeys` are still whitelisted.

### 3.3 `EVENT` Enforcement (Write Gating + Mandatory NIP-70)

When receiving `["EVENT", event]`:
1. **Payload sanity & size limits:** Enforce `max_message_length = 65536` bytes, `max_event_tags = 250`, `max_content_length = 32768`, valid event shape, and reject `event.kind === 22242` (`["OK", id, false, "invalid: kind 22242 must be sent via AUTH"]`).
2. **Auth gate (NIP-42):** If `conn.authedPubkeys.size === 0`:
   - Re-send `["AUTH", conn.challenge]`.
   - Reply `["OK", event.id, false, "auth-required: NIP-42 authentication required"]`.
   - Reject.
3. **Whitelist gate:** If `!whitelistStore.hasAnyWhitelisted(conn.authedPubkeys)`:
   - Reply `["OK", event.id, false, "restricted: pubkey not whitelisted; send >= 5,000 grains of Scruple to gain access"]`.
   - Reject.
4. **Mandatory NIP-70 Protected Tag Gate:**
   - Check `hasProtectedTag(event)`: `event.tags.some(t => Array.isArray(t) && t.length === 1 && t[0] === '-')`.
   - If `false`:
     - Reply `["OK", event.id, false, "blocked: only protected events (\"-\" tag) are accepted"]`.
     - Reject!
5. **NIP-70 Author-Only Publishing Gate:**
   - Protected events MUST only be published by their original author:
     - If `!conn.authedPubkeys.has(event.pubkey)`:
       - Reply `["OK", event.id, false, "restricted: protected event pubkey must match authenticated pubkey"]`.
       - Reject!
     - If `!whitelistStore.isWhitelisted(event.pubkey)`:
       - Reply `["OK", event.id, false, "restricted: event author pubkey is not whitelisted"]`.
       - Reject!
6. **Cryptographic & Timestamp Validation:**
   - Verify `getEventHash(event) === event.id` and `verifyEvent(event) === true` -> else `["OK", event.id, false, "invalid: bad event id or signature"]`.
   - Enforce `event.created_at <= nowSec + 900` (max 15 min future drift) and `event.created_at >= 1577836800` (2020-01-01) -> else `["OK", event.id, false, "invalid: created_at out of allowed range"]`.
7. **Storage Semantics & Edge Cases:**
   - **Already deleted (NIP-09 tombstone):** If `event.id` exists in `deleted_events` -> reply `["OK", event.id, false, "blocked: event was previously deleted by author"]`.
   - **Duplicate:** If `event.id` already exists in `events` -> reply `["OK", event.id, true, "duplicate: already have this event"]` (do not re-broadcast).
   - **Ephemeral (`20000 <= kind < 30000`):** Do not store; broadcast to matching subscribers; reply `["OK", event.id, true, ""]`.
   - **Replaceable (`kind === 0 || kind === 3 || (10000 <= kind < 20000)`):**
     - Compare against existing event for `(pubkey, kind)`. Keep newer `created_at` (tie-break: lexicographically smaller `id` per NIP-01).
     - If incoming event loses -> reply `["OK", event.id, false, "invalid: superseded by newer replaceable event"]`.
     - If incoming event wins -> delete older row & insert new row atomically.
   - **Addressable / Parameterized Replaceable (`30000 <= kind < 40000`):**
     - Extract `d_tag = event.tags.find(t => t[0] === 'd')?.[1] ?? ''`.
     - Same newest-wins `(pubkey, kind, d_tag)` replacement rule.
   - **NIP-09 Deletion (`kind === 5`):**
     - Store the kind `5` event itself (must still have `["-"]` and match authed pubkey!).
     - For each `["e", targetId]` tag: delete from `events` **ONLY IF** `target.pubkey === event.pubkey` AND `target.kind !== 5`, and insert tombstone into `deleted_events`.
     - For each `["a", "<kind>:<pubkey>:<d>"]` tag: if `<pubkey> === event.pubkey`, delete matching addressable rows with `created_at <= event.created_at`.
     - Fan out the kind `5` event to active subscribers (so connected clients immediately remove deleted topics/replies/reactions from UI!).
   - **Regular events (`11`, `1111`, `7`, etc.):**
     - Insert into `events` and index all single-letter tags (`^[a-zA-Z]$`, storing `(event.id, tag[0], tag[1])`) into `event_tags` in a single transaction.
     - Reply `["OK", event.id, true, ""]`.
     - Broadcast `["EVENT", subId, event]` to all matching active subscriptions.

### 3.4 `CLOSE` & Unknown Messages
- `["CLOSE", subId]`: removes `subId` from `conn.subscriptions`. No response required.
- Malformed JSON or unknown message verb: reply `["NOTICE", "error: invalid message format"]`. Never crash the WebSocket server.

### 3.5 NIP-11 Relay Information Document
Served on `GET /` (and `GET /ws`) when request header `Accept` includes `application/nostr+json`:
- Response headers: `Content-Type: application/nostr+json`, `Access-Control-Allow-Origin: *`.
- Response body:
```json
{
  "name": "Scruple Talk",
  "description": "Exclusive NIP-42 + NIP-70 Nostr relay for Scruple community discussions. Requires >= 5,000 grains of Scruple for whitelist admission.",
  "pubkey": "<optional-RELAY_PUBKEY>",
  "contact": "<optional-RELAY_CONTACT>",
  "supported_nips": [1, 9, 11, 22, 25, 42, 70],
  "software": "scruple-talk-relay",
  "version": "0.1.0",
  "limitation": {
    "max_message_length": 65536,
    "max_subscriptions": 20,
    "max_filters": 10,
    "max_limit": 500,
    "max_subid_length": 64,
    "max_event_tags": 250,
    "max_content_length": 32768,
    "auth_required": true,
    "payment_required": true,
    "restricted_writes": true
  },
  "payments_url": "<public-web-origin>/#pay",
  "fees": {
    "admission": [
      {
        "amount": 5000,
        "unit": "grains"
      }
    ]
  }
}
```

---

## 4. Nostr Forum Event Model (NIP-7D + NIP-22 + NIP-25 + NIP-70)

All forum events published to Scruple Talk **MUST** include the NIP-70 protected tag `["-"]`.

### 4.1 Predefined Top-Level Forum Categories

Exported as `DEFAULT_FORUM_CATEGORIES` in `@scruple-talk/shared` and served via `GET /api/config`:

| Slug (`t` tag) | Display Name | Order | Description |
|---|---|---|---|
| `general-discussion` | General Discussion | 1 | Announcements, introductions, monetary discussion, and general Scruple conversation. |
| `technical-talk` | Technical Talk | 2 | Protocol engineering, cryptography, full nodes, wallets, and Nostr integration. |
| `mining` | Mining | 3 | RandomX proof-of-work, LWMA difficulty, hardware benchmarks, and solo or pool operations. |
| `mining-pools` | Mining Pools | 4 | Pool operators, pool software, payouts, hashrate coordination, and mining pool discussion. |
| `p2p-trading` | P2P Trading | 5 | Peer-to-peer offers, atomic swaps, liquidity coordination, and settlement practices. |
| `project-showcase` | Project Showcase | 6 | Community tools, explorers, merchants, libraries, and software built on Scruple. |
| `off-topic` | Off Topic | 7 | Everything else worth discussing among Scruple holders. |

### 4.2 Exact Event Kinds & Tag Schemas

#### 1. Forum Topic — Kind `11` (NIP-7D Thread Root)
```json
{
  "kind": 11,
  "created_at": 1735000000,
  "tags": [
    ["-"],
    ["title", "Evaluating Scruple's grain denomination in practice"],
    ["t", "general-discussion"],
    ["client", "scruple-talk"]
  ],
  "content": "Markdown body supporting code blocks, links, inline image URLs, and nostr: mentions."
}
```
- Required tags: `["-"]`, `["title", "<non-empty, <= 200 chars>"]`, `["t", "<category-slug>"]`.
- Optional tags: `["p", "<mentioned-pubkey>"]`, `["q", "<quoted-event-id>", "<relay-url>", "<quoted-pubkey>"]`.

#### 2. Topic Reply — Kind `1111` (NIP-22 Comment)
Uses NIP-22 uppercase tags (`E`, `K`, `P`) for the **Topic Root** and lowercase tags (`e`, `k`, `p`) for the **Immediate Parent**:

*Direct reply to the Kind `11` Topic OP:*
```json
{
  "kind": 1111,
  "created_at": 1735000120,
  "tags": [
    ["-"],
    ["E", "<topic-id>", "<relay-url>", "<topic-author-pubkey>"],
    ["K", "11"],
    ["P", "<topic-author-pubkey>"],
    ["e", "<topic-id>", "<relay-url>", "<topic-author-pubkey>"],
    ["k", "11"],
    ["p", "<topic-author-pubkey>"],
    ["t", "general-discussion"],
    ["client", "scruple-talk"]
  ],
  "content": "Direct reply body..."
}
```

*Reply to another Kind `1111` Reply (nested / quote-reply):*
```json
{
  "kind": 1111,
  "created_at": 1735000240,
  "tags": [
    ["-"],
    ["E", "<topic-id>", "<relay-url>", "<topic-author-pubkey>"],
    ["K", "11"],
    ["P", "<topic-author-pubkey>"],
    ["e", "<parent-reply-id>", "<relay-url>", "<parent-reply-author-pubkey>"],
    ["k", "1111"],
    ["p", "<parent-reply-author-pubkey>"],
    ["t", "general-discussion"],
    ["client", "scruple-talk"]
  ],
  "content": "Replying specifically to the parent comment..."
}
```
- Why include `["t", "<category-slug>"]` on replies? Allows the Forum Index and Category pages to compute reply counts and last-activity timestamps per category using a single `#t` filter.
- Thread rendering: Chronological forum layout by default with a clickable **"Replying to @Author · snippet"** header card whenever `e !== E`, plus an optional "Threaded / Flat" toggle using the exact `(E, e)` tree!

#### 3. Emoji Reaction — Kind `7` (NIP-25)
```json
{
  "kind": 7,
  "created_at": 1735000300,
  "tags": [
    ["-"],
    ["e", "<target-topic-or-reply-id>", "<relay-url>"],
    ["p", "<target-author-pubkey>"],
    ["k", "11"],
    ["E", "<topic-root-id>", "<relay-url>"]
  ],
  "content": "🔥"
}
```
- `content`: Single Unicode emoji (e.g. `👍`, `🔥`, `🪙`, `❤️`, `😂`, `👀`, `⚡`, `🎉`) or `"+"` (rendered as `👍`).
- Including `["E", "<topic-root-id>", "<relay-url>"]` allows fetching all reactions for a topic and all its replies in a single filter `{ kinds: [7], "#E": [topicId] }`, while preserving full NIP-25 compatibility via `e`/`p`/`k`.
- **Un-react:** Publish a NIP-09 `kind: 5` deletion targeting the user's own `kind: 7` event ID.

#### 4. Author Deletion — Kind `5` (NIP-09)
```json
{
  "kind": 5,
  "created_at": 1735000400,
  "tags": [
    ["-"],
    ["e", "<target-event-id>"],
    ["k", "1111"]
  ],
  "content": ""
}
```

### 4.3 Standard Client Relay Subscriptions

| View | `subId` | Filters Sent |
|---|---|---|
| Forum Index | `forum-index` | `[{ kinds: [11], limit: 500 }, { kinds: [1111], limit: 500 }, { kinds: [5], limit: 200 }]` |
| Category Page (`/c/:slug`) | `cat-<slug>` | `[{ kinds: [11], "#t": [slug], limit: 200 }, { kinds: [1111], "#t": [slug], limit: 500 }, { kinds: [5], limit: 200 }]` |
| Topic Thread (`/t/:id`) | `thread-<id>` | `[{ ids: [id], kinds: [11] }, { kinds: [1111], "#E": [id], limit: 500 }, { kinds: [7], "#E": [id], limit: 500 }, { kinds: [5], "#e": [id], limit: 100 }]` |

*(When a `kind: 5` event arrives live over an open subscription, the client removes any referenced `e` IDs authored by the same `pubkey` from local UI state.)*

---

## 5. Payment & Whitelist Onboarding Service

Aligned with Scruple's exact protocol constraints documented in `docs/scruple-chain.md`:
- **Currency & Units:** `1 XSL (1 ℈) = 100,000,000 grains` (`10^8`). **`5,000 grains` = `0.00005 XSL` (`0.00005 ℈`)**, which is Scruple's exact standard relay `DUST_FLOOR`.
- **Address Format:** Post-quantum SQIsign Round-3 L1 addresses encoded in **BIP-350 Bech32m** (`xsl1p...` mainnet, `txsl1p...` testnet, `dxsl1p...` devnet) committing to a 32-byte domain-separated BLAKE3 `addr_hash` (legacy format `xsl1:<64-hex>`). Always display and QR-encode the canonical Bech32m address.
- **No `xpub` / Keyless Node:** Because SQIsign has no public-only child derivation and `scruple node` has no `getnewaddress` RPC, **address allocation** is decoupled from **chain observation**.

### 5.1 Onboarding & Mempool Whitelist Flow

```mermaid
sequenceDiagram
  participant U as User / Browser
  participant API as Payment API (/api/*)
  participant Poller as Mempool Poller
  participant Chain as PaymentBackend (rpc / explorer / mock)
  participant DB as SQLite

  U->>API: POST /api/invoice { pubkey: "npub1..." }
  API->>API: Normalize npub -> 64-hex pubkey
  API->>DB: Check whitelist & existing pending invoice
  alt New invoice needed
    API->>Chain: allocateAddress(pubkeyHex)
    Chain-->>API: { address: "xsl1p...", legacyAddress, addrHash, network }
    API->>DB: INSERT INTO invoices (status='pending', required_grains=5000)
  end
  API-->>U: 200/201 { whitelisted: false, invoice: { depositAddress, requiredGrains: 5000, ... } }

  loop Every 3s (UI) / 5s (Background Batch Poller)
    Poller->>Chain: checkDeposits([{ addrHash, address }, ...])
    Chain-->>Poller: Map<addrHash, DepositCheckResult> (0-conf mempool + dsproof check)
    alt totalReceivedGrains >= 5000n && !(confirmations===0 && doubleSpendDetected)
      Poller->>DB: TX: UPDATE invoices status='mempool', paid_at=now + INSERT OR IGNORE whitelist
    end
    U->>API: GET /api/status/:pubkey
    API-->>U: { whitelisted: true, invoice: { status: "mempool", receivedGrains: 5000, ... } }
  end

  U->>U: Auto-unlocks forum & retries relay REQ
```

### 5.2 Key Business Rules
1. **Exact Integer Grains:** All amounts in API, DB, and backend logic are integer **grains** (`BigInt` internally inside `PaymentBackend`, JSON integer numbers in REST DTOs where values are well within `Number.MAX_SAFE_INTEGER`, default threshold `5000` grains = `0.00005 XSL`). Never use floating-point XSL math.
2. **Idempotency:** `POST /api/invoice` for a pubkey that already has a `pending` invoice returns the **same** deposit address (`200 OK`), never exhausting the address pool. If already whitelisted, returns `whitelisted: true` (`200 OK`).
3. **0-Conf Mempool Admission with Double-Spend Guard:**
   - Scruple supports ownership-proven FSS-RBF and `MSG_DSPROOF` double-spend proofs.
   - As soon as `totalReceivedGrains >= BigInt(invoice.requiredGrains)` (even with `confirmations === 0`), **provided** `doubleSpendDetected === false` (or `confirmedGrains >= BigInt(invoice.requiredGrains)`), an atomic SQLite `BEGIN IMMEDIATE` transaction sets `invoices.status = 'mempool'` (or `'confirmed'` if `confirmedGrains >= requiredGrains`) and inserts `pubkey` into `whitelist`.
   - If a 0-conf transaction triggers `doubleSpendDetected === true`, do **not** whitelist on 0-conf; record `double_spend_detected = 1` on the invoice so the UI warns the user to wait for on-chain confirmation.
4. **Partial Payments:** If `0 < totalReceivedGrains < requiredGrains`, `received_grains` is updated, `status` remains `'pending'`, and `remainingGrains = requiredGrains - receivedGrains` is returned so the user can top up the same address.
5. **Confirmation Tracking:** Invoices in `'mempool'` state continue to be polled periodically until `confirmedGrains >= requiredGrains`, updating `status = 'confirmed'` and `confirmed_at`.
6. **On-Demand Status Refresh:** `GET /api/status/:pubkey` triggers a per-address debounced (minimum `2000ms` interval) `checkDeposits([addr])` check when an invoice is `'pending'` so UI polling detects mempool txs within ~2 seconds.
7. **Abuse Prevention:** In-memory IP rate limit on `POST /api/invoice` (20 requests / minute / IP -> `429 rate_limited`).

### 5.3 Pluggable `AddressAllocator` & `PaymentBackend` Interfaces

Defined in `packages/shared/src/payment.ts` (aligned 1:1 with `docs/scruple-chain.md` §4):

```ts
export type ScrupleNetwork = 'mainnet' | 'testnet' | 'devnet';
export type PaymentBackendMode = 'rpc' | 'explorer' | 'mock';
export type AddressAllocatorMode = 'pool' | 'cli-wallet' | 'mock';

export const GRAINS_PER_XSL = 100_000_000n;
export const DEFAULT_MIN_PAYMENT_GRAINS = 5_000n; // 0.00005 XSL (Scruple DUST_FLOOR)

export interface AllocatedDepositAddress {
  /** Canonical BIP-350 Bech32m address (xsl1p..., txsl1p..., dxsl1p...) */
  address: string;
  /** Legacy address string (xsl1:<64-hex>) */
  legacyAddress: string;
  /** 64-char lowercase hex 32-byte BLAKE3 address hash */
  addrHash: string;
  addrVersion: 1 | 2;
  network: ScrupleNetwork;
  hdIndex?: number;
}

export interface DetectedTxOutput {
  txid: string;
  outIndex: number;
  amountGrains: bigint;
  confirmations: number; // 0 = in mempool, >= 1 = confirmed
  inMempool: boolean;
  doubleSpendDetected: boolean;
  blockHeight: number | null;
}

export interface DepositCheckResult {
  addrHash: string;
  /** Total valid (non-double-spent) grains received across mempool + confirmed */
  totalReceivedGrains: bigint;
  confirmedGrains: bigint;
  mempoolGrains: bigint;
  doubleSpendDetected: boolean;
  txid: string | null;
  confirmations: number;
  outputs: DetectedTxOutput[];
}

export interface ChainHealthStatus {
  mode: PaymentBackendMode;
  network: ScrupleNetwork;
  reachable: boolean;
  height?: number;
  mempoolLen?: number;
  dustFloorGrains?: number;
  error?: string;
}

export interface AddressAllocator {
  readonly mode: AddressAllocatorMode;
  allocateAddress(pubkeyHex: string): Promise<AllocatedDepositAddress>;
}

export interface PaymentBackend {
  readonly mode: PaymentBackendMode;
  readonly network: ScrupleNetwork;
  allocateAddress(pubkeyHex: string): Promise<AllocatedDepositAddress>;
  checkDeposits(
    addresses: Array<{ addrHash: string; address: string }>
  ): Promise<Map<string, DepositCheckResult>>;
  getHealth(): Promise<ChainHealthStatus>;
  /** Implemented ONLY by MockPaymentBackend for local dev & E2E tests */
  simulateDeposit?(params: {
    addressOrHash: string;
    amountGrains: bigint;
    confirmations?: number;
    txid?: string;
    doubleSpendDetected?: boolean;
  }): Promise<DepositCheckResult>;
}
```

- **Address Allocators (`packages/payment/src/allocators/`):**
  1. `pool` (Production recommended): Imports newline-delimited pre-derived watch-only addresses from `SCRUPLE_ADDRESS_POOL_FILE` into SQLite `deposit_address_pool` and atomically claims the next unused row per new `npub`. Zero private keys on the server.
  2. `cli-wallet`: Serializes `scruple wallet new --wallet <SCRUPLE_WALLET_PATH>` through an async mutex, parses `[<index>] xsl1:<64-hex>`, and encodes canonical BIP-350 Bech32m.
  3. `mock`: Derives deterministic `addrHash = SHA-256("scruple-talk-mock-v1:" || pubkeyHex)` and encodes valid BIP-350 Bech32m (`dxsl1p...` / configured network HRP).
- **Chain Watchers (`packages/payment/src/backends/`):**
  1. `rpc`: Talks to Scruple Node's custom JSON-RPC (`{ method, params }` with dynamic `.cookie` auth via `X-Scruple-Cookie`). Uses fast two-stage batch polling: `seen_addresses` (O(1) pre-filter) -> `address_history(include_mempool: true)` + `dsproofs`.
  2. `explorer`: Talks to `scruple-explorer` REST API (`https://explorer.scruple.money/api/address/<addr>` + `/api/tx/<txid>` for 0-conf `double_spend_detected` check).
  3. `mock`: In-memory/SQLite simulated mempool ledger wired to `POST /api/dev/simulate-payment` when `ENABLE_DEV_PAYMENT_SIMULATOR=true` (default `true` only when `SCRUPLE_PAYMENT_BACKEND=mock` and `NODE_ENV !== 'production'`).

### 5.4 HTTP REST API Contract (`/api/*`)

All responses use `Content-Type: application/json`. Error responses use `{ error: string, message: string }`.

| Method & Path | Request | Success Response | Error Codes |
|---|---|---|---|
| `GET /api/config` | — | `200 AppConfigResponse` | `500` |
| `POST /api/invoice` | `{ pubkey: string }` (`npub1...` or 64-hex) | `201` (new) or `200` (existing/whitelisted) `InvoiceStatusResponse` | `400 invalid_pubkey`, `429 rate_limited`, `502 backend_error`, `503 pool_exhausted` |
| `GET /api/status/:pubkey` | `:pubkey` (`npub1...` or 64-hex) | `200 InvoiceStatusResponse` | `400 invalid_pubkey` |
| `GET /api/health` | — | `200 { ok: true, chain: ChainHealthStatus, whitelistedCount: number, pendingInvoices: number }` | `500` |
| `POST /api/dev/simulate-payment` *(dev + mock only)* | `{ address: string, grains: number, confirmations?: number, txid?: string, doubleSpendDetected?: boolean }` | `200 InvoiceStatusResponse` | `403 forbidden`, `400 invalid_input`, `404 not_found` |

---

## 6. Shared TypeScript Contracts (`packages/shared`)

All packages import these exact types from `@scruple-talk/shared`.

### 6.1 Nostr & Forum Types (`packages/shared/src/nostr.ts`)

```ts
export const NOSTR_KINDS = {
  METADATA: 0,
  DELETION: 5,
  REACTION: 7,
  FORUM_TOPIC: 11,
  FORUM_REPLY: 1111,
  AUTH: 22242,
} as const;

export const PROTECTED_TAG: readonly [string] = ['-'] as const;

export interface NostrEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

export interface UnsignedEventTemplate {
  kind: number;
  created_at: number;
  tags: string[][];
  content: string;
}

export interface NostrFilter {
  ids?: string[];
  authors?: string[];
  kinds?: number[];
  since?: number;
  until?: number;
  limit?: number;
  [tagFilter: `#${string}`]: string[] | undefined;
}

export interface ForumCategory {
  slug: string;
  name: string;
  description: string;
  order: number;
}

export interface UserProfile {
  pubkey: string;
  npub: string;
  name?: string;
  displayName?: string;
  picture?: string;
  nip05?: string;
  about?: string;
  lud16?: string;
  updatedAt: number; // event created_at or 0 if not found
}

// Helper function signatures exported from @scruple-talk/shared:
export declare function normalizePubkey(input: string): string | null; // npub or hex -> 64-char lowercase hex
export declare function pubkeyToNpub(pubkeyHex: string): string;
export declare function normalizeRelayUrl(raw: string): string | null;
export declare function hasProtectedTag(event: Pick<NostrEvent, 'tags'>): boolean;
export declare function ensureProtectedTag(tags: string[][]): string[][];
export declare function buildTopicTemplate(input: {
  title: string;
  categorySlug: string;
  content: string;
  extraTags?: string[][];
}): UnsignedEventTemplate;
export declare function buildReplyTemplate(input: {
  topicId: string;
  topicAuthorPubkey: string;
  parentId: string;
  parentAuthorPubkey: string;
  parentKind: 11 | 1111;
  categorySlug: string;
  relayUrl: string;
  content: string;
  extraTags?: string[][];
}): UnsignedEventTemplate;
export declare function buildReactionTemplate(input: {
  targetId: string;
  targetAuthorPubkey: string;
  targetKind: 11 | 1111;
  topicId: string;
  relayUrl: string;
  emoji: string;
}): UnsignedEventTemplate;
export declare function buildDeletionTemplate(input: {
  targetIds: string[];
  targetKind?: number;
  reason?: string;
}): UnsignedEventTemplate;
```

### 6.2 API DTOs (`packages/shared/src/api.ts`)

```ts
export interface ApiError {
  error: string;
  message: string;
}

export interface AppConfigResponse {
  relayUrl: string;
  requiredGrains: number;
  grainsPerXsl: number; // 100_000_000
  currencyName: string; // "Scruple"
  ticker: string;       // "XSL"
  symbol: string;       // "℈"
  unitName: string;     // "grains"
  network: ScrupleNetwork;
  paymentBackend: PaymentBackendMode;
  devSimulateEnabled: boolean;
  categories: ForumCategory[];
  profileRelays: string[];
}

export type InvoiceStatus = 'pending' | 'mempool' | 'confirmed';

export interface InvoiceDTO {
  id: string;
  pubkey: string;
  npub: string;
  /** Canonical BIP-350 Bech32m deposit address (xsl1p... / txsl1p... / dxsl1p...) */
  depositAddress: string;
  legacyAddress: string;
  addrHash: string;
  network: ScrupleNetwork;
  requiredGrains: number;
  receivedGrains: number;
  confirmedGrains: number;
  remainingGrains: number;
  confirmations: number;
  doubleSpendDetected: boolean;
  status: InvoiceStatus;
  txid: string | null;
  createdAt: number;
  paidAt: number | null;
  confirmedAt: number | null;
}

export interface InvoiceStatusResponse {
  pubkey: string;
  npub: string;
  whitelisted: boolean;
  whitelistedAt: number | null;
  grantReason: 'payment' | 'seed' | 'admin' | null;
  invoice: InvoiceDTO | null;
}

export interface CreateInvoiceRequest {
  pubkey: string;
}

export interface SimulatePaymentRequest {
  address: string;
  grains: number;
  confirmations?: number;
  txid?: string;
  doubleSpendDetected?: boolean;
}
```

### 6.3 Server Module Glue Interfaces (`packages/shared/src/payment.ts`)

```ts
import type { IncomingMessage, ServerResponse } from 'node:http';

export type HttpHandler = (
  req: IncomingMessage,
  res: ServerResponse
) => Promise<boolean>; // returns true if request was handled

export interface WhitelistEntry {
  pubkey: string;
  grantedAt: number;
  grantReason: 'payment' | 'seed' | 'admin';
  invoiceId: string | null;
  paidGrains: number;
  txid: string | null;
}

export interface WhitelistStore {
  isWhitelisted(pubkey: string): boolean;
  hasAnyWhitelisted(pubkeys: Iterable<string>): boolean;
  getWhitelistEntry(pubkey: string): WhitelistEntry | null;
  seedPubkeys(pubkeys: string[]): void;
  count(): number;
}
```

---

## 7. SQLite Database Schema (`packages/shared/src/db.ts`)

Single SQLite database opened via `node:sqlite` (`new DatabaseSync(dbPath)`) with:
```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
```

```sql
CREATE TABLE IF NOT EXISTS deposit_address_pool (
  addr_hash         TEXT PRIMARY KEY,         -- 64-char lowercase hex BLAKE3 hash
  bech32m_address   TEXT NOT NULL UNIQUE,     -- xsl1p... / txsl1p... / dxsl1p...
  legacy_address    TEXT NOT NULL,            -- xsl1:<64-hex>
  network           TEXT NOT NULL,            -- mainnet | testnet | devnet
  claimed_by_pubkey TEXT UNIQUE,              -- NULL while unassigned
  claimed_at        INTEGER
);

CREATE INDEX IF NOT EXISTS idx_pool_unclaimed ON deposit_address_pool(network, claimed_by_pubkey) WHERE claimed_by_pubkey IS NULL;

CREATE TABLE IF NOT EXISTS invoices (
  id                    TEXT PRIMARY KEY,
  pubkey                TEXT NOT NULL,
  deposit_address       TEXT NOT NULL UNIQUE, -- Canonical BIP-350 Bech32m
  legacy_address        TEXT NOT NULL,        -- xsl1:<64-hex>
  addr_hash             TEXT NOT NULL UNIQUE, -- 64-char lowercase hex BLAKE3 hash
  network               TEXT NOT NULL DEFAULT 'devnet',
  required_grains       INTEGER NOT NULL,
  received_grains       INTEGER NOT NULL DEFAULT 0,
  confirmed_grains      INTEGER NOT NULL DEFAULT 0,
  confirmations         INTEGER NOT NULL DEFAULT 0,
  double_spend_detected INTEGER NOT NULL DEFAULT 0,
  status                TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'mempool', 'confirmed')),
  txid                  TEXT,
  backend_meta          TEXT,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL,
  paid_at               INTEGER,
  confirmed_at          INTEGER
);

CREATE INDEX IF NOT EXISTS idx_invoices_pubkey ON invoices(pubkey);
CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices(status);

CREATE TABLE IF NOT EXISTS whitelist (
  pubkey       TEXT PRIMARY KEY,
  granted_at   INTEGER NOT NULL,
  grant_reason TEXT NOT NULL DEFAULT 'payment' CHECK (grant_reason IN ('payment', 'seed', 'admin')),
  invoice_id   TEXT REFERENCES invoices(id),
  paid_grains  INTEGER NOT NULL DEFAULT 0,
  txid         TEXT
);

CREATE TABLE IF NOT EXISTS events (
  id         TEXT PRIMARY KEY,
  pubkey     TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  kind       INTEGER NOT NULL,
  d_tag      TEXT,
  tags_json  TEXT NOT NULL,
  content    TEXT NOT NULL,
  sig        TEXT NOT NULL,
  raw_json   TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_created_at ON events(created_at DESC, id ASC);
CREATE INDEX IF NOT EXISTS idx_events_kind_created ON events(kind, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_pubkey_kind ON events(pubkey, kind, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_addressable ON events(pubkey, kind, d_tag) WHERE d_tag IS NOT NULL;

CREATE TABLE IF NOT EXISTS event_tags (
  event_id   TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  tag_name   TEXT NOT NULL COLLATE BINARY,
  tag_value  TEXT NOT NULL COLLATE BINARY
);

CREATE INDEX IF NOT EXISTS idx_event_tags_lookup ON event_tags(tag_name, tag_value, event_id);
CREATE INDEX IF NOT EXISTS idx_event_tags_event ON event_tags(event_id);

CREATE TABLE IF NOT EXISTS deleted_events (
  target_id     TEXT PRIMARY KEY,
  author_pubkey TEXT NOT NULL,
  deletion_id   TEXT NOT NULL,
  deleted_at    INTEGER NOT NULL
);
```

> **Case-Sensitivity Note:** `event_tags.tag_name` uses `COLLATE BINARY` explicitly so NIP-22 uppercase root tags (`E`, `K`, `P`) and lowercase parent tags (`e`, `k`, `p`) are strictly distinct in SQL queries.

---

## 8. Web Forum Client Architecture (`packages/client`)

### 8.1 Authentication & Signer Layer (`src/lib/signer.ts`)

Unified interface:
```ts
export type SignerMode = 'nip07' | 'nip46';

export interface NostrSigner {
  readonly mode: SignerMode;
  getPublicKey(): Promise<string>;
  signEvent(template: UnsignedEventTemplate): Promise<NostrEvent>;
  disconnect(): Promise<void>;
}
```

1. **NIP-07 (`window.nostr`):**
   - Checks `typeof window.nostr?.getPublicKey === 'function'`.
   - Calls `window.nostr.getPublicKey()` and `window.nostr.signEvent(template)`.
   - Persists `{ mode: 'nip07' }` in `localStorage` for silent session restore on reload; cleared on Logout.
2. **NIP-46 (`bunker://` Remote Signer):**
   - Uses `parseBunkerInput(uri)` + `BunkerSigner.fromBunker(clientSecretKey, pointer, { pool })` from `nostr-tools/nip46`.
   - Generates a client ephemeral secret key (`generateSecretKey()`) and stores `{ mode: 'nip46', bunkerUri, clientSecretKeyHex }` in `sessionStorage` (or `localStorage` if "Remember session" is checked; wiped on Logout).
   - Calls `await bunker.connect()`, then `await bunker.getPublicKey()`.
   - Signs **both** NIP-42 `kind: 22242` AUTH events and all forum events (`11`, `1111`, `7`, `5`) via `bunker.signEvent(template)`.
   - Handles `onauth` URL challenges and shows an inline "Approve in your remote signer…" indicator with a 60s timeout.

### 8.2 Access States & Onboarding UX

The client visual design follows `docs/design-spec.md` strictly: warm archival rag-paper ledger aesthetic (`#f3efe4` paper, `#17140d` ink, `#a83a1e` rust primary accent, `#59613f` olive verified/whitelisted, `#a8863a` gold pending/mempool, zero border-radius `0px`, 1px hairline grids, hard offset shadows, and zero sans-serif fonts — using Instrument Serif, Newsreader, JetBrains Mono, and Noto Serif Display for `℈`).

The client explicitly models four UI states:
1. **Unauthenticated (`no signer`):**
   - Shows branded Scruple Talk landing / paywall gateway with:
     - **Sign In** (NIP-07 extension button + `bunker://` URI input).
     - **Get Whitelisted (Pay 5,000 grains / 0.00005 ℈)** — works even *before* connecting a signer by entering an `npub1...` or hex pubkey to generate a unique Bech32m deposit address + QR code + live mempool Admission Receipt.
2. **Authenticating (`signing NIP-42 challenge`):**
   - Connects WebSocket to `config.relayUrl`, receives `["AUTH", challenge]`, signs `kind: 22242`, sends `["AUTH", signedEvent]`.
3. **Authenticated — Not Whitelisted (`relay returns restricted:`):**
   - Displays the **Payment Gate / Admission Receipt** pre-filled with the signed-in user's `npub` + automatically fetches/displays their unique Scruple Bech32m deposit address (`xsl1p...` / `txsl1p...` / `dxsl1p...`), QR code, amount (`5,000 grains / 0.00005 ℈`, or remaining balance if partially paid), copy button, double-spend warning if flagged, and live mempool status polling (`GET /api/status/:pubkey` every 3s).
   - In dev/mock mode (`config.devSimulateEnabled === true`), shows a clearly labeled **Dev Mode: Simulate 5,000 Grain Mempool Payment** button calling `POST /api/dev/simulate-payment`.
   - As soon as `whitelisted === true` is detected, immediately calls `relayClient.retrySubscriptions()` and transitions directly into the Forum without requiring page reload!
4. **Authenticated — Whitelisted (`full forum access`):**
   - Full access to Forum Index, Category Topic Lists, Topic Thread Views, New Topic Composer, Reply/Quote Composer, Emoji Reactions, Author Post Deletion, and Profile Badges.

### 8.3 External Profile Hydration (`src/lib/profile-pool.ts`)

- Default outside relays (provided via `GET /api/config` -> `profileRelays`):
  - `wss://purplepag.es`
  - `wss://relay.damus.io`
  - `wss://nos.lol`
  - `wss://relay.nostr.band`
- Strategy:
  - Debounced batching (`100ms` window) collecting visible pubkeys -> single `{ kinds: [0], authors: [...] }` query across external relays via `nostr-tools` `SimplePool` with `4000ms` timeout.
  - Keeps newest `created_at` event per pubkey; safely parses `name`, `display_name`, `picture`, `nip05`, `about`.
  - Two-tier cache: in-memory `Map` + `localStorage` (`30m` TTL for hits, `5m` TTL for misses).
  - Non-blocking & resilient: external relay errors never block forum rendering; missing profiles render shortened `npub1xxxx…yyyy` + deterministic SVG geometric identicon seeded from pubkey hex.

### 8.4 Rich Content Rendering (`src/lib/content.ts`)

All user-authored `content` is rendered safely to React elements (**zero `dangerouslySetInnerHTML`**):
- **Markdown:** Headings (rendered as `h3`/`h4`), **bold**, *italic*, ~~strikethrough~~, bullet/numbered lists, blockquotes (`>`), inline code, and fenced code blocks (```` ```lang ... ``` ```` with copy button).
- **Safe URLs:** Strict allowlist `http:` / `https:` only (rejects `javascript:`, `data:`, etc.). Clickable external links use `target="_blank" rel="noopener noreferrer nofollow"`.
- **Inline Image Auto-Detection:** URLs ending in `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.avif` (ignoring query strings) render inline `<img loading="lazy" referrerPolicy="no-referrer" />` with max dimensions, click-to-zoom modal, and graceful link fallback on load error.
- **Nostr Mentions (`NIP-19`/`NIP-21`):**
  - `nostr:npub1...` / `nostr:nprofile1...` -> hydrated `@DisplayName` pill.
  - `nostr:note1...` / `nostr:nevent1...` -> inline reference/quote card (hydrates content if present in thread store).
- **Emoji Reactions & Picker:**
  - Curated Unicode emoji picker popover (Quick bar + categorized tabs: Popular, Finance/Gold, Faces, Objects, Symbols).
  - Clicking an emoji publishes `kind: 7` (with `["-"]`); clicking your own active reaction publishes `kind: 5` deletion (with `["-"]`) to toggle it off.

---

## 9. Environment Variables (`.env.example`)

| Variable | Default | Description |
|---|---|---|
| `NODE_ENV` | `development` | `development` \| `production` \| `test` |
| `HOST` | `127.0.0.1` | HTTP/WS bind host |
| `PORT` | `3001` | HTTP/WS listen port |
| `DATABASE_PATH` | `./data/scruple-talk.sqlite` | Path to SQLite database file |
| `RELAY_PUBLIC_URL` | `ws://localhost:3001` | Canonical WebSocket URL verified in NIP-42 `relay` tag & returned in `/api/config` |
| `RELAY_NAME` | `Scruple Talk` | NIP-11 relay name |
| `RELAY_DESCRIPTION` | `Exclusive NIP-42 + NIP-70 Nostr relay for Scruple holders.` | NIP-11 description |
| `RELAY_PUBKEY` | `""` | Optional operator 64-hex pubkey for NIP-11 |
| `RELAY_CONTACT` | `""` | Optional contact URI for NIP-11 |
| `AUTH_WINDOW_SECONDS` | `600` | Max ±seconds skew allowed on NIP-42 `created_at` |
| `SCRUPLE_NETWORK` | `devnet` (mock) / `mainnet` (live) | `mainnet` \| `testnet` \| `devnet` (sets Bech32m HRP `xsl`/`txsl`/`dxsl`) |
| `SCRUPLE_MIN_PAYMENT_GRAINS` | `5000` | Minimum Scruple grains required for whitelist admission (`5000` = `0.00005 XSL` = `DUST_FLOOR`) |
| `SCRUPLE_PAYMENT_BACKEND` | `mock` | `rpc` \| `explorer` \| `mock` (see `docs/scruple-chain.md`) |
| `SCRUPLE_POLL_INTERVAL_MS` | `5000` | Background mempool poller interval in ms |
| `SCRUPLE_RPC_URL` | `http://127.0.0.1:18332` | Live Scruple node custom JSON-RPC endpoint (`rpc` mode) |
| `SCRUPLE_COOKIE_FILE` | `""` | Path to node `.cookie` file (re-read dynamically on each call / 401) |
| `SCRUPLE_DATA_DIR` | `""` | Alternative to `SCRUPLE_COOKIE_FILE` (reads `<dir>/.cookie`) |
| `SCRUPLE_COOKIE` | `""` | Explicit 64-hex cookie override (highest precedence) |
| `SCRUPLE_EXPLORER_URL` | `https://explorer.scruple.money` | Scruple block explorer REST API base URL (`explorer` mode; use `.../testnet` for testnet) |
| `SCRUPLE_ADDRESS_ALLOCATOR` | auto (`pool` > `cli-wallet` > `mock`) | `pool` \| `cli-wallet` \| `mock` |
| `SCRUPLE_ADDRESS_POOL_FILE` | `""` | Newline-delimited pre-derived watch-only Scruple addresses (`pool` mode) |
| `SCRUPLE_WALLET_PATH` | `""` | Local wallet JSON file for `scruple wallet new` derivation (`cli-wallet` mode) |
| `SCRUPLE_BIN` | `scruple` | Path to `scruple` CLI binary |
| `SCRUPLE_PASSPHRASE` | `""` | Optional wallet passphrase passed via child process env |
| `ENABLE_DEV_PAYMENT_SIMULATOR` | `true` in mock non-prod, else `false` | Enables `POST /api/dev/simulate-payment` for local dev & E2E tests |
| `WHITELIST_SEED_PUBKEYS` | `""` | Comma-separated `npub` or hex pubkeys pre-whitelisted at startup |
| `CORS_ORIGIN` | `*` | Allowed CORS origin for `/api/*` |
| `PROFILE_RELAYS` | `wss://purplepag.es,wss://relay.damus.io,wss://nos.lol,wss://relay.nostr.band` | Comma-separated external relays for `kind: 0` hydration |

---

## 10. Verification & Acceptance Test Matrix

The test suite validates these exact scenarios:

1. **NIP-42 Auth Gate (Read & Write):**
   - Unauthenticated `REQ` -> receives `CLOSED` with `auth-required:` prefix.
   - Unauthenticated `EVENT` -> receives `OK false` with `auth-required:` prefix.
   - `AUTH` with wrong challenge, mismatched relay URL, stale `created_at` (>600s), wrong kind, or bad sig -> receives `OK false` with `invalid:`.
   - Valid `AUTH` from non-whitelisted pubkey -> receives `OK true`, then `REQ` returns `CLOSED` `restricted:` and `EVENT` returns `OK false` `restricted:`.
2. **NIP-70 Protected Events Enforcement:**
   - Whitelisted & authenticated user publishes valid event **missing** `["-"]` -> rejected with `OK false` and exact message `blocked: only protected events ("-" tag) are accepted`.
   - Whitelisted user A publishes valid protected event authored/signed by whitelisted user B -> rejected with `OK false` `restricted:`.
   - Whitelisted user A publishes valid protected event authored/signed by A with `["-"]` -> accepted (`OK true`), persisted, and broadcast live to subscribed whitelisted peers.
3. **Payment & 0-Conf Mempool Whitelisting:**
   - `POST /api/invoice` normalizes `npub` and hex, allocates a valid BIP-350 Bech32m deposit address (`xsl1p...` / `txsl1p...` / `dxsl1p...`), and is idempotent on repeat calls.
   - Partial payment (`2,500` grains) keeps `status = 'pending'`, `whitelisted = false`, `remainingGrains = 2500`.
   - 0-conf payment with `doubleSpendDetected: true` does **not** whitelist on 0-conf and surfaces `doubleSpendDetected: true` in status response.
   - Clean mempool payment reaching `>= 5,000` grains (`confirmations = 0`, `doubleSpendDetected = false`) immediately inserts pubkey into `whitelist`, sets `status = 'mempool'`, and unlocks `REQ`/`EVENT` on an already-authenticated WebSocket without re-auth.
4. **NIP-09 Deletions, Replaceables, & NIP-11:**
   - Author deletes own event via protected `kind: 5` -> event removed, tombstone blocks re-submission; attempt to delete another author's event is ignored.
   - `GET /` with `Accept: application/nostr+json` returns valid NIP-11 JSON advertising `auth_required: true`, `payment_required: true`, `fees.admission: [{ amount: 5000, unit: "grains" }]`, and `supported_nips: [1, 9, 11, 22, 25, 42, 70]`.
5. **Client End-to-End Flow:**
   - NIP-07 (`window.nostr`) and NIP-46 (`bunker://`) login both sign NIP-42 `22242` AUTH events and protected forum events.
   - Unwhitelisted user sees Payment Gate -> simulated 5,000-grain payment -> forum auto-unlocks -> create topic (`kind: 11`), post reply & quote-reply (`kind: 1111`), react/un-react (`kind: 7` / `kind: 5`), render markdown/code/images/links/mentions, and display hydrated external `kind: 0` profiles with identicon fallback.
