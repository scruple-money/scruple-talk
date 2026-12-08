# Scruple (`XSL` / `℈`) Protocol & Payment Integration Reference

> Technical reference for **Scruple Talk**, verified against the Scruple v1.0 protocol specification, the reference Rust implementation (`github.com/scruple-money/scruple`), the Scruple block explorer (`explorer.scruple.money`), and live Mainnet/Testnet APIs.

---

## 1. Scruple Cryptocurrency Technical Overview

Scruple is **not** a Bitcoin Core / Litecoin fork. It is a clean-slate, minimalist, post-quantum, CPU-mined UTXO cryptocurrency written in pure Rust (`github.com/scruple-money/scruple`).

### 1.1 Frozen Consensus Parameters

| Parameter | Value | Notes |
| --- | --- | --- |
| Name / Ticker / Symbol | Scruple / `XSL` / `℈` (U+2108) | Base unit: `grains` |
| Atomic Unit Conversion | **`1 XSL = 100,000,000 grains` (`10^8`)** | All amounts are unsigned 64-bit integer grains (`u64`) |
| Block Subsidy (`BLOCK_REWARD`) | `100,000,000` grains (`1 XSL`) | Fixed tail emission forever; no halvings, 0% premine (~105,120 XSL/yr) |
| Target Block Time | `300` seconds (5 minutes) | Per-block 60-block LWMA difficulty adjustment |
| Proof of Work | **RandomX** | Automatic 2,048-block epoch seed rotation (64-block lag) |
| Signature Scheme | **SQIsign Round-3 Level 1** (post-quantum) | 83 B pubkey, 176 B compressed sig, 260 B tagged v1 auth |
| Hashing | **Domain-separated BLAKE3-256** | `BLAKE3(domain_ascii \|\| data)` |
| UTXO Reference (`OutPoint`) | Compact `(height, tx_index, out_index)` varints | Reorg-safe sighash binds spent UTXO `txid` + `Output` |
| Scripting / Smart Contracts | None | Zero Script VM, zero `OP_RETURN`, native v2 M-of-N multisig (up to 15 keys) |
| Max Block / Tx Size | `1,000,000` B / `100,000` B | 1:1 serialized bytes, no witness discount |
| Consensus Min Output | `1` grain (`0.00000001 XSL`) | Hard consensus floor |
| **Mempool / Wallet Dust Floor** | **`5,000` grains (`0.00005 XSL`)** | Non-consensus standard relay & wallet output floor (`DUST_FLOOR`) |
| Min Relay Fee Rate | `1` grain / serialized byte | Mempool anti-DoS floor (`MIN_RELAY_FEE_PER_BYTE`) |
| Node Storage | Embedded `redb` ACID store | Optional `--prune <N>` or `--txindex` (mutually exclusive) |

### 1.2 Grain Unit Verification (`5,000 grains`)

- **1 grain** is the smallest atomic base unit (`10^-8 XSL`), analogous to 1 satoshi in Bitcoin.
- **`5,000 grains` = `0.00005 XSL` (`0.00005 ℈`)**, which is **exactly Scruple's `DUST_FLOOR` (`5_000`)** — the minimum standard output accepted by the Scruple mempool and wallet transaction builder.
- **RPC & Explorer representation:**
  - Node JSON-RPC (`address_history`, `utxos`, `get_tx`, `info`) returns integer grains as JSON numbers (e.g., `"amount": 5000`, `"dust_floor": 5000`, `"block_reward": 100000000`).
  - Explorer REST API (`/api/address/<addr>`) returns aggregated balances (`received`, `balance`, `totalBalance`) as decimal strings in grains (e.g., `"received": "5000"`) and per-tx `history[].amount` / `wallet_outputs[].amount` as numbers in grains.
  - **Implementation rule:** Store and compare all Scruple amounts as integer **grains** (`bigint` or validated safe integer `>= 5000`, NEVER floating-point XSL!). Display both grains and XSL to users (e.g., `5,000 grains (0.00005 XSL)`).

### 1.3 Networks, Magic Bytes, Ports & Address Prefixes

| Network | P2P Magic | Default P2P | Default RPC | Bech32m HRP | v1 Single-Sig Prefix | v2 Multisig Prefix | Coinbase Maturity | Genesis Hash |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Mainnet** | `"XSL1"` (`58534c31`) | `18333` | `18332` | `xsl` | `xsl1p...` | `xsl1z...` | `24` (~2 hr) | `d8e64c7500b36853a63af1ce775ab29f8cd748670388ce232f5894d8590da512` |
| **Testnet** | `"XSLT"` (`58534c54`) | `28333` | `28332` | `txsl` | `txsl1p...` | `txsl1z...` | `6` (~30 min) | `a87510c9982f68cadc8afadd628eee851bc7ac21fb4907363bf01b583699f34b` |
| **Devnet** | `"XSLD"` (`58534c44`) | `18333` | `18332` | `dxsl` | `dxsl1p...` | `dxsl1z...` | `2` | Derived from `scruple-devnet-genesis-v1` + `1796256000` |

- DNS seeds: `seed{1,2,3}.scruple.money:18333` (mainnet), `seed{1,2,3}.testnet.scruple.money:28333` (testnet).
- Live Mainnet status (verified 2026-12-08 via `https://explorer.scruple.money/api/info`): active at height `1160+`, `txindex: true`, `dust_floor: 5000`, `block_reward: 100000000`.
- Live Testnet status (verified via `https://explorer.scruple.money/testnet/api/info`): active at height `78+`.

### 1.4 Address Format & BIP-350 Bech32m Encoding

Every Scruple address commits to a 32-byte domain-separated BLAKE3 digest (`addr_hash`):

- **v1 Single-Key (`addr_version = 1`):**
  ```text
  addr_hash = BLAKE3("scruple-addr-v1" || pubkey_83_bytes)
  ```
- **v2 Native M-of-N Multisig (`addr_version = 2`):**
  ```text
  addr_hash = BLAKE3("scruple-addr-v2" || u8(M) || u8(N) || pk_0 || ... || pk_{N-1})
  ```

Two string representations exist (both accepted by `scruple` CLI, node RPC, and explorer):

1. **Canonical User-Facing Format — BIP-350 Bech32m** (`BECH32M_CONST = 0x2bc830a3`, charset `qpzry9x8gf2tvdw0s3jn54khce6mua7l`):
   - Payload 5-bit words: `[addr_version & 31, ...convertBits(addr_hash_32bytes, 8, 5, pad=true)]`
   - 6-character BCH checksum over `(hrp_expand(hrp) || data || [0; 6]) ^ 0x2bc830a3`
   - Because charset index `1` is `'p'` and index `2` is `'z'`, v1 addresses always begin with `<hrp>1p...` (e.g., `xsl1pyx7mql8nw5ahq597v8qd2mglpuej6flkh36arulcfdtpa7ras9qqtyw5hs`, 63 chars on mainnet) and v2 multisig addresses begin with `<hrp>1z...`.
   - **Always display and QR-encode the Bech32m address** so wallet typos and cross-network sends are caught client-side.
2. **Legacy Hex Format:** `xsl1:<64-lowercase-hex>` or `xsl2:<64-lowercase-hex>` (unchecksummed, network-agnostic). Note that Scruple node JSON-RPC responses and `scruple wallet new` stdout emit the legacy `xsl1:<64-hex>` string alongside `addr_hash` — our TypeScript codec should parse both formats and normalize to canonical Bech32m + 64-char `addr_hash` hex.

> Reference implementations: pure-JS Bech32m codec in `scruple-explorer` (`src/lib/format.js`) and Rust implementation in `scruple` (`src/crypto.rs`).

---

## 2. Unique Deposit Address Generation (Per `npub`)

### Critical Post-Quantum Constraint: No Public-Only (`xpub`) HD Derivation

Scruple's HD wallet standard derives child keys from a 24-word BIP-39 64-byte master seed as:

```text
child_seed = BLAKE3("scruple-hd-v1" || master_seed_64 || index_u32_le)
(pk_83, sk) = sqisign_rs::generate(ChaCha20Rng::from_seed(child_seed))
```

- **Even indices (`0, 2, 4, ...`)** are external receiving addresses; **odd indices (`1, 3, 5, ...`)** are internal change addresses.
- Unlike secp256k1/BIP-32, **SQIsign has no public-only child key derivation (`xpub`)**. Deriving the next keypair requires either the HD master seed (via `scruple` CLI/Rust) or pre-derived public addresses.
- **Note on Node RPC:** The Scruple full node (`scruple node`) is strictly key-less — there is **no** `getnewaddress` RPC method. Wallets are managed via the `scruple` CLI / `scruple-gui` wallet file.

### Recommended Address Allocation Strategies (Pluggable)

Our server should support three clean allocation strategies behind a common interface, binding **one unique deposit address per Nostr pubkey** (idempotent: requesting an invoice again for the same pubkey returns its existing pending address):

1. **Watch-Only Pre-Derived Address Pool (`pool`) — Recommended for Production Security**
   - Operator generates a wallet offline and pre-derives a batch of receiving addresses (e.g., `scruple wallet recover --gap-limit 500` or repeated `scruple wallet new`, then `scruple wallet list --network mainnet`).
   - Server loads public addresses (Bech32m or `xsl1:<64-hex>`, one per line) from `SCRUPLE_ADDRESS_POOL_FILE` into SQLite (`deposit_address_pool`) and atomically claims the next unassigned address when a new `npub` requests an invoice.
   - **Zero private keys ever touch the web/relay server.**

2. **Local `scruple` CLI Wallet Derivation (`cli-wallet`) — Works Out-of-the-Box with `scruple` CLI**
   - When `SCRUPLE_WALLET_PATH` is configured, the server invokes:
     ```bash
     scruple wallet new --wallet <SCRUPLE_WALLET_PATH>
     ```
     (passing `SCRUPLE_PASSPHRASE` via environment variable if the wallet is encrypted; never via `--passphrase` CLI arg).
   - If the wallet file exists, `scruple wallet new` acquires an exclusive OS advisory lock (`<wallet>.lock`, mode `0600`), derives the next even HD receive index (`0, 2, 4, ...`), saves the wallet atomically, and prints:
     ```text
     Derived new SQIsign Level 1 address in <path>:
       [<index>] xsl1:<64-hex>
     ```
   - The server serializes CLI calls through an in-process async mutex, parses `xsl1:<64-hex>` + `[<index>]`, and encodes it into canonical Bech32m (`xsl1p...` / `txsl1p...` / `dxsl1p...`).

3. **Deterministic Mock Generator (`mock`) — For Local Development & Automated Tests**
   - Computes `addr_hash = SHA-256("scruple-talk-mock-v1:" || pubkey_hex)` (32 bytes) and encodes it with our real BIP-350 Bech32m encoder (default HRP `dxsl` or configured `SCRUPLE_NETWORK`).
   - Produces syntactically valid, checksummed Scruple addresses so QR codes, address validation, and UI flows behave identically to mainnet without needing a wallet or live funds.

---

## 3. Mempool & Confirmed Deposit Detection (`>= 5,000 grains`)

Scruple is uniquely well-suited for **0-conf mempool payment acceptance**:
- **Ownership-Proven FSS-RBF (`MSG_TX_BUMP`):** Fee-bumping an unconfirmed transaction *must* preserve all merchant outputs at `>=` their original amount unless the recipient themselves signs a shrink proof. A sender can never redirect or reduce a merchant's 0-conf output on honest nodes.
- **Zero-Conf Double-Spend Proofs (`MSG_DSPROOF`):** Honest nodes detect conflicting double-spend attempts immediately and expose them via the `dsproofs` RPC and `"double_spend_detected": true` on `get_tx`.

### 3.1 Backend Option A: Local Scruple Node JSON-RPC (`rpc`)

**Protocol Quirks (Important — NOT JSON-RPC 2.0!):**
- Transport: HTTP `POST` to `http://127.0.0.1:18332` (mainnet/devnet) or `http://127.0.0.1:28332` (testnet).
- Auth header: `X-Scruple-Cookie: <64-hex>` (or `Authorization: Basic base64("__cookie__:<64-hex>")`).
- **Cookie Rotation:** `<data-dir>/.cookie` (mode `0600`) is **regenerated with a fresh random 32-byte hex token on every node restart**. Always read `.cookie` dynamically from disk on each call (or re-read automatically on HTTP `401`/`403`).
- Request body: `{ "method": "<name>", "params": { ... } }` (no `jsonrpc` or `id` field; `Content-Length` required, no chunked `Transfer-Encoding`).
- Response body: `{ "ok": true, "result": <value> }` or `{ "ok": false, "error": "<message>" }`.

**Relevant RPC Methods (verified in `src/rpc.rs`):**

| Method | Params | Response Summary | Role in Payment Detection |
| --- | --- | --- | --- |
| `info` | `{}` | `{ network, height, mempool_len, dust_floor, block_reward, txindex, dsproof_count, ... }` | Health check & network validation |
| `seen_addresses` | `{ "addr_hashes": ["<64-hex>", ...] }` (max 1,000) | `["<64-hex>", ...]` (subset seen in chain OR mempool) | **O(1) fast batch pre-filter** across all pending invoices! |
| `address_history` | `{ "addr_hashes": ["<64-hex>", ...], "include_mempool": true, "limit": 100 }` | `AddressHistoryEntry[]` (`txid`, `direction`, `amount`, `confirmations`, `block_height`, `wallet_outputs: [{ out_index, addr_hash, amount }]`) | Exact mempool (0-conf) + confirmed deposit amounts |
| `dsproofs` | `{}` | `[{ outpoint, original_txid, conflicting_txid }]` | Reject/flag any 0-conf tx with an active double-spend proof |
| `utxos` | `{ "addr_hashes": ["<64-hex>", ...] }` | `SpendableUtxo[]` (confirmed UTXOs only) | Optional confirmation cross-check |
| `get_tx` | `{ "txid": "<64-hex>" }` | Decoded tx with `status: "mempool"\|"confirmed"`, `confirmations`, `double_spend_detected`, `outputs` | Per-tx verification |
| `mempool` | `{}` | `{ count, bytes, txs: [{ txid, fee, bytes, fee_per_byte, inputs, outputs }] }` | Mempool summary (no addresses) |

**Optimal Two-Stage RPC Polling Algorithm (Zero Heavy Chain Scans for Unpaid Invoices):**
1. Collect all pending deposit `addr_hash`es (batched in chunks of up to `1,000`).
2. Call `seen_addresses({ addr_hashes })`. Because `chain.rs` checks `redb`'s O(1) `seen_addrs` table **and** scans in-memory mempool outputs, unpaid addresses are filtered out in microseconds without touching historical blocks.
3. For the non-empty subset returned by `seen_addresses`, call `address_history({ addr_hashes: seen, include_mempool: true, limit: 100 })` and `dsproofs({})` in parallel.
4. Build a `Set` of double-spent txids from `dsproofs` (`original_txid` and `conflicting_txid`).
5. For each matching `AddressHistoryEntry` where `!(entry.confirmations === 0 && dsproofTxids.has(entry.txid))`:
   - Sum `out.amount` (as `BigInt`) over `entry.wallet_outputs` matching the invoice's `addr_hash`, deduplicating by `${entry.txid}:${out.out_index}`.
6. If total received `>= 5000n` grains: mark invoice **paid**, store `txid`, `received_grains`, `confirmations`, `in_mempool = confirmations === 0`, and immediately whitelist the bound Nostr pubkey!

### 3.2 Backend Option B: Public Scruple Explorer REST API (`explorer`)

For deployments without a local Scruple node, `scruple-explorer` exposes a live public JSON API (verified working 2026-12-08):

- **Mainnet Base URL:** `https://explorer.scruple.money`
- **Testnet Base URL:** `https://explorer.scruple.money/testnet`
- **Self-hosted:** any `scruple-explorer` URL via `SCRUPLE_EXPLORER_URL`.

**Endpoints:**
- `GET <base>/api/info` — chain height, `network`, `dust_floor`, `mempool_len`, `dsproof_count`.
- `GET <base>/api/address/<bech32m-or-legacy>` — returns:
  ```json
  {
    "bech32m": "xsl1p...",
    "legacy": "xsl1:<64-hex>",
    "hash": "<64-hex>",
    "network": "mainnet",
    "balance": "0",
    "received": "3068360",
    "pending": 1,
    "txCount": 1,
    "history": [
      {
        "txid": "<64-hex>",
        "direction": "received",
        "amount": 3068360,
        "confirmations": 0,
        "block_height": null,
        "wallet_outputs": [
          { "addr_hash": "<64-hex>", "amount": 3068360, "out_index": 0 }
        ]
      }
    ]
  }
  ```
- `GET <base>/api/tx/<txid>` — includes `"double_spend_detected": boolean` (check this for any 0-conf tx before unlocking!).
- `GET <base>/api/stream` — Server-Sent Events (`event: mempool`, `event: block`) for optional push-triggered immediate polling.

**Notes for Explorer Backend:**
- The explorer caches `/api/address/<addr>` for `10s`, and immediately invalidates the cache on mempool/block changes. Poll active pending invoices every `5–10s` (with modest concurrency, e.g., 4 in-flight requests, and backoff for stale invoices > 1 hour old).
- Always sum `wallet_outputs` matching `addr_hash` from `history` (verifying `GET /api/tx/<txid>` has `double_spend_detected !== true` when `confirmations === 0`), rather than blindly trusting top-level `received` alone.

### 3.3 Local Devnet & Mock Testing

- For live local chain testing without mainnet funds, you can install the `scruple` CLI from [`scruple-money/scruple`](https://github.com/scruple-money/scruple) and spin up a 1-node local Devnet (`scruple node --network devnet --data-dir <tmp>`) where blocks mine in `<0.5s` on CPU (`coinbase_maturity = 2`).
- For instant deterministic local development and automated test suites without a running node, use the built-in `mock` backend (`SCRUPLE_PAYMENT_BACKEND=mock`).

---

## 4. Proposed `PaymentBackend` Interface & Configuration

Separate **address allocation** and **chain deposit observation** behind a clean, pluggable TypeScript interface in `shared/` (implemented in the backend payment module):

```ts
export type ScrupleNetwork = 'mainnet' | 'testnet' | 'devnet';
export type PaymentBackendMode = 'rpc' | 'explorer' | 'mock';
export type AddressAllocatorMode = 'pool' | 'cli-wallet' | 'mock';

export const GRAINS_PER_XSL = 100_000_000n;
export const DEFAULT_MIN_PAYMENT_GRAINS = 5_000n; // 0.00005 XSL (DUST_FLOOR)

export interface AllocatedDepositAddress {
  /** Canonical BIP-350 Bech32m address (e.g. xsl1p..., txsl1p..., dxsl1p...) */
  address: string;
  /** Legacy address string (xsl1:<64-hex>) */
  legacyAddress: string;
  /** 64-char lowercase hex 32-byte BLAKE3 address hash */
  addrHash: string;
  /** Address version (1 = SQIsign v1 single-sig, 2 = v2 multisig) */
  addrVersion: 1 | 2;
  network: ScrupleNetwork;
  /** Optional HD derivation index if allocated via CLI wallet */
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
  /** Grains currently confirmed (confirmations >= 1) */
  confirmedGrains: bigint;
  /** Grains currently in mempool (confirmations === 0, not double-spent) */
  mempoolGrains: bigint;
  /** True if any 0-conf tx to this address has an active double-spend proof */
  doubleSpendDetected: boolean;
  /** Primary qualifying txid (newest or highest-amount valid deposit tx) */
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

  /** Allocate a fresh unique Scruple deposit address for a Nostr pubkey (hex). */
  allocateAddress(pubkeyHex: string): Promise<AllocatedDepositAddress>;

  /**
   * Batch-check mempool (0-conf) and confirmed deposits for a list of pending addresses.
   * Returns a map keyed by 64-char lowercase addrHash.
   */
  checkDeposits(
    addresses: Array<{ addrHash: string; address: string }>
  ): Promise<Map<string, DepositCheckResult>>;

  /** Report backend reachability and current chain tip / mempool stats. */
  getHealth(): Promise<ChainHealthStatus>;

  /**
   * Optional dev/test hook implemented ONLY by MockPaymentBackend.
   * Credits simulated mempool or confirmed grains to a deposit address.
   */
  simulateDeposit?(params: {
    addressOrHash: string;
    amountGrains: bigint;
    confirmations?: number;
    txid?: string;
    doubleSpendDetected?: boolean;
  }): Promise<DepositCheckResult>;
}
```

### Recommended Environment Variables

| Env Var | Default | Description |
| --- | --- | --- |
| `SCRUPLE_NETWORK` | `mainnet` (or `devnet` in mock mode) | `mainnet` \| `testnet` \| `devnet` (sets Bech32m HRP `xsl`/`txsl`/`dxsl`) |
| `SCRUPLE_PAYMENT_BACKEND` | `mock` (dev) / `explorer` or `rpc` (prod) | `rpc` \| `explorer` \| `mock` |
| `SCRUPLE_MIN_PAYMENT_GRAINS` | `5000` | Minimum deposit threshold in grains (`5000` = `0.00005 XSL`) |
| `SCRUPLE_POLL_INTERVAL_MS` | `5000` | Background poller cadence for active pending invoices |
| `SCRUPLE_RPC_URL` | `http://127.0.0.1:18332` | Node JSON-RPC URL (for `rpc` mode) |
| `SCRUPLE_COOKIE_FILE` | — | Path to node `.cookie` file (re-read dynamically) |
| `SCRUPLE_DATA_DIR` | — | Alternative to `SCRUPLE_COOKIE_FILE` (reads `<dir>/.cookie`) |
| `SCRUPLE_COOKIE` | — | Explicit 64-hex cookie override (highest precedence) |
| `SCRUPLE_EXPLORER_URL` | `https://explorer.scruple.money` | Explorer base URL (for `explorer` mode; use `.../testnet` for testnet) |
| `SCRUPLE_ADDRESS_ALLOCATOR` | auto (`pool` > `cli-wallet` > `mock`) | `pool` \| `cli-wallet` \| `mock` |
| `SCRUPLE_ADDRESS_POOL_FILE` | — | Newline-delimited pre-derived watch-only Scruple addresses |
| `SCRUPLE_WALLET_PATH` | — | Local wallet JSON file for `scruple wallet new` derivation |
| `SCRUPLE_BIN` | `scruple` | Path to `scruple` CLI binary |
| `SCRUPLE_PASSPHRASE` | — | Optional passphrase passed to `scruple` CLI env if wallet is encrypted |
| `ENABLE_DEV_PAYMENT_SIMULATOR` | `true` only when backend is `mock` | Enables `POST /api/dev/simulate-payment` for local dev & E2E tests |

---

## 5. Technology Stack & Testing Notes

**Unified TypeScript + Node.js (`>= 22.5`, tested on `v26`) + `pnpm` Workspace Monorepo:**

1. **Shared TypeScript Contracts:**
   - Sharing exact types, BIP-350 Scruple Bech32m address encoding/validation, grain formatting, Nostr event schemas (NIP-42, NIP-70 `["-"]`, forum kinds, NIP-25), and API contracts across **relay + payment service + web client** in `@scruple-talk/shared` keeps all packages in lockstep.
   - `nostr-tools` (v2.x) provides NIP-01 signing/verification, NIP-19 `npub` encoding/decoding, NIP-42 AUTH, and NIP-46 `BunkerSigner` (`bunker://`) support in both Node and the browser.
   - **Zero native SQLite compilation:** Uses Node's built-in `node:sqlite` (`DatabaseSync`) in WAL mode — no `node-gyp` / `better-sqlite3` C++ build dependencies.
2. **Backend (Relay + Payment/Whitelist HTTP API):**
   - Node.js + TypeScript (`tsx` in dev, `tsc` in production), `ws` (WebSocket Nostr relay), and a framework-free `node:http` server sharing a single port for `/api/*`, NIP-11 (`Accept: application/nostr+json`), WebSocket relay upgrades, and the built SPA client.
3. **Web Client:**
   - React + Vite + TypeScript with pure-TS SVG QR code rendering (`qrcode`) for Scruple Bech32m deposit addresses, plus NIP-07 (`window.nostr`) and NIP-46 (`nostr-tools/nip46` `BunkerSigner`).
4. **Testing:**
   - Unit & integration tests via **`vitest`** across all workspace packages, covering relay NIP-42/NIP-70 enforcement, Bech32m codec, RPC/Explorer/Mock payment backends, SQLite whitelist transitions, and client content/state logic.
