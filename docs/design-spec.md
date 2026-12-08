# Scruple Talk — Design System & UI Specification

**Source Reference:** Live inspection of `https://scruple.money` (HTML, SvelteKit stylesheets `0.C8Og0Ky3.css`, `2.DZ5j3w_T.css`, `DocToc.y-iPBRkG.css`, `4.DBq4_5oP.css`, `/whitepaper/`, `/spec/`, SVGs, and rendered screenshot).  
**Note on `explorer.scruple.money`:** The block explorer uses a separate dark navy/cyan mempool.space-style utility theme (`#11131f` / `#00ddff`). **Scruple Talk follows the flagship `scruple.money` brand identity** — warm archival parchment, deep ink, terracotta-rust accents, high-contrast display serifs, tabular monospace metadata, and crisp 0px architectural rules.

---

## 1. Visual Identity & Aesthetic Summary

`scruple.money` looks like a **modern numismatic / archival ledger printed on warm rag paper** — authoritative, unhurried, and engineered for clarity rather than crypto-hype neon:

- **Warm archival paper surfaces** (`#f3efe4` base, `#faf7ef` elevated cards, `#e9e2d1` recessed bands) overlaid with a subtle fixed SVG fractal-noise paper grain.
- **Zero border-radius architecture** (`0px` corners on buttons, cards, panels, tables, tabs, inputs, and badges; circles are reserved strictly for the `℈` coin medallion, user avatars, and tiny status dots).
- **Hairline grids & hard offset shadows** (`1px solid` warm-ink hairlines and flat offset paper shadows like `8px 8px rgba(23, 20, 13, 0.06)` instead of soft blurred drop shadows).
- **Zero sans-serif typography**: editorial display serif (`Instrument Serif`) + readable book serif (`Newsreader`) + uppercase tracked monospace (`JetBrains Mono`) + dedicated serif glyph font (`Noto Serif Display`) for the apothecary scruple symbol **`℈`** (U+2108).
- **Signature accent system**: Terracotta rust (`#a83a1e`) for emphasis, active indicators, italic display highlights, eyebrow hairlines, and ledger stamps; muted sage green (`#78A47B`) in the official `℈` medallion; olive (`#59613f`) for positive/verified states.

---

## 2. Color Palette & CSS Custom Properties

All exact values extracted directly from `scruple.money` CSS and brand SVGs, plus semantic extensions needed for a live Nostr forum and payment gate.

### Core Brand Tokens (Exact from `scruple.money`)

| Token | Value | Usage |
|---|---|---|
| `--paper` | `#f3efe4` | Primary page canvas background, sticky header base |
| `--paper-hi` | `#faf7ef` | Elevated cards, panels, tables, receipts, light text on dark buttons/headers |
| `--paper-lo` | `#e9e2d1` | Recessed banners, secondary dividers, body text on dark `--ink` surfaces |
| `--ink` | `#17140d` | Primary text, headings, solid buttons, table headers, code blocks, footer background |
| `--ink-2` | `#3d392c` | Secondary body copy, prose paragraphs, nav links, table cell text |
| `--muted` | `#6f6959` | Timestamps, secondary metadata, captions, placeholder text |
| `--line` | `rgba(23, 20, 13, 0.16)` | Hairline borders, table cell dividers, subtle vertical/horizontal rules |
| `--line-strong` | `rgba(23, 20, 13, 0.42)` | Card/panel frames, section top rules, table outer borders, dashed receipt rules |
| `--rust` | `#a83a1e` | Primary accent: italic headline emphasis, eyebrow lines/labels, button hover fill, active tab bar, stamps, markers, error/attention |
| `--rust-deep` | `#7d2a15` | Underlined inline prose links, inline code accent text (higher contrast on parchment) |
| `--olive` | `#59613f` | Positive / verified / whitelisted / checkmarks (`✓`), NIP-05 verified badge |
| `--gold` | `#a8863a` | Warm amber/ochre accent; pending/mempool-unconfirmed status on light paper |
| `--gold-dark-bg` | `#d49b4b` | Gold/amber highlight when rendered on dark `--ink` surfaces |
| `--sage` | `#78a47b` | Official Scruple `℈` medallion circle fill (from `scruple-logo.svg` & `scruple-icon.svg`) |
| `--wordmark-ink` | `#1e2a21` | Official "Scruple" serif wordmark fill on light background (`scruple-logo.svg`) |

### Tints, Overlays & Interactive States (Exact from `scruple.money`)

| Purpose | Value | Notes |
|---|---|---|
| Sticky header frosted glass | `rgba(243, 239, 228, 0.90)` (`#f3efe4e6`) | Paired with `backdrop-filter: blur(14px)` |
| Alternating band / tab strip bg | `rgba(23, 20, 13, 0.03)` (`#17140d07` / `#17140d08`) | `.alt` sections, tab headers |
| Table even-row zebra / footer bar | `rgba(23, 20, 13, 0.024)` (`#17140d06`) | Subtle striping without visual noise |
| Card hover surface | `#ffffff` | Crisp paper lift on interactive cards/rows |
| Row / tab hover tint | `rgba(23, 20, 13, 0.04)` (`#17140d0a`) | Hover feedback on subtle controls |
| Rust soft fill (blockquotes, CTA, active reaction) | `rgba(168, 58, 30, 0.055)` (`#a83a1e0e`) | Paired with `var(--rust)` border |
| Rust badge fill | `rgba(168, 58, 30, 0.12)` (`#a83a1e1f`) | Paired with `1px solid rgba(168, 58, 30, 0.35)` |
| Olive soft fill (whitelisted / verified badge) | `rgba(89, 97, 63, 0.12)` | Paired with `1px solid rgba(89, 97, 63, 0.38)` |
| Gold soft fill (mempool pending / 0-conf) | `rgba(168, 134, 58, 0.14)` | Paired with `1px solid rgba(168, 134, 58, 0.42)` |
| Inline `<code>` bg (prose) | `rgba(23, 20, 13, 0.07)` (`#17140d12`) | Or `#a83a1e12` for command highlights |
| Text `::selection` | bg `var(--rust)`, text `var(--paper-hi)` | Signature warm terracotta highlight |
| Focus ring (`:focus-visible`) | `outline: 2px solid var(--rust); outline-offset: 3px;` | Applied to all interactive elements |
| Dark surface borders (`--ink` bg) | `rgba(243, 239, 228, 0.18)` to `0.30` | Footer, code blocks, dark callouts |
| Dark surface muted text | `rgba(243, 239, 228, 0.55)` (`#f3efe48c`) | Secondary text inside footer/terminals |

### Drop-In `:root` CSS Token Sheet

```css
:root {
  /* Core paper & ink */
  --paper: #f3efe4;
  --paper-hi: #faf7ef;
  --paper-lo: #e9e2d1;
  --ink: #17140d;
  --ink-2: #3d392c;
  --muted: #6f6959;
  --line: rgba(23, 20, 13, 0.16);
  --line-strong: rgba(23, 20, 13, 0.42);

  /* Brand & semantic accents */
  --rust: #a83a1e;
  --rust-deep: #7d2a15;
  --rust-soft: rgba(168, 58, 30, 0.06);
  --rust-badge: rgba(168, 58, 30, 0.12);
  --rust-line: rgba(168, 58, 30, 0.35);

  --olive: #59613f;
  --olive-soft: rgba(89, 97, 63, 0.11);
  --olive-line: rgba(89, 97, 63, 0.38);

  --gold: #a8863a;
  --gold-soft: rgba(168, 134, 58, 0.13);
  --gold-line: rgba(168, 134, 58, 0.42);

  --sage: #78a47b;
  --wordmark-ink: #1e2a21;

  /* Surfaces & shadows */
  --surface-tint: rgba(23, 20, 13, 0.03);
  --surface-hover: #ffffff;
  --shadow-card: 7px 7px 0 rgba(23, 20, 13, 0.06);
  --shadow-panel: 10px 10px 0 rgba(23, 20, 13, 0.06);
  --shadow-dark: 10px 10px 0 rgba(23, 20, 13, 0.10);

  /* Typography */
  --display: "Instrument Serif", "Newsreader Variable", "Newsreader", Georgia, serif;
  --serif: "Newsreader Variable", "Newsreader", "Noto Serif Display", Georgia, "Times New Roman", serif;
  --mono: "JetBrains Mono Variable", "JetBrains Mono", ui-monospace, "SFMono-Regular", Menlo, monospace;
  --glyph: "Noto Serif Display", "Newsreader Variable", Georgia, serif;

  /* Layout */
  --gutter: clamp(1.15rem, 4vw, 4.5rem);
  --max: 1320px;
  --header-h: 72px;
}
```

**Contrast verification:** `--ink` on `--paper` (~15.4:1 AAA), `--ink-2` on `--paper-hi` (~10.5:1 AAA), `--muted` on `--paper-hi` (~5.1:1 AA), `--rust-deep` on `--paper-hi` (~8.1:1 AAA), `--rust` on `--paper-hi` (~5.8:1 AA), `--olive` on `--paper-hi` (~6.1:1 AA).

---

## 3. Typography System

`scruple.money` self-hosts four Fontsource variable/static fonts (all freely available on Google Fonts as well).

### Font Loading

**Option A — Google Fonts `<link>` (verified HTTP 200):**
```html
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link
  href="https://fonts.googleapis.com/css2?family=Instrument+Serif:ital@0;1&family=JetBrains+Mono:wght@400;500;600;700&family=Newsreader:ital,opsz,wght@0,6..72,300..700;1,6..72,300..700&family=Noto+Serif+Display:wght@400;500&display=swap"
  rel="stylesheet"
/>
```

**Option B — Self-hosted via npm (identical to `scruple.money`):**
`@fontsource/instrument-serif`, `@fontsource-variable/newsreader`, `@fontsource-variable/jetbrains-mono`, `@fontsource-variable/noto-serif-display`.

### Type Scale & Roles

| Role | Font Family | Weight | Size | Line-Height | Letter-Spacing | Case / Features |
|---|---|---|---|---|---|---|
| **Display Hero `h1`** | `--display` (Instrument Serif) | `400` (italic `<em>` in `--rust`) | `clamp(2.8rem, 5.5vw, 4.8rem)` (homepage uses up to `7.4rem`) | `0.90–0.98` | `-0.024em` to `-0.018em` | Sentence case |
| **Page / Thread Title `h1`/`h2`** | `--display` (Instrument Serif) | `400` | `clamp(2.0rem, 4vw, 3.2rem)` | `0.98–1.04` | `-0.018em` | Sentence case; italic emphasis in `--rust` |
| **Category / Card Title `h3`** | `--display` (Instrument Serif) | `400` | `1.5rem–1.9rem` | `1.02–1.10` | `-0.015em` | Sentence case |
| **Lede / Intro Copy** | `--serif` (Newsreader) | `360–400` | `clamp(1.1rem, 1.5vw, 1.32rem)` | `1.50` | `0` | `font-optical-sizing: auto` |
| **Body & Forum Post Prose** | `--serif` (Newsreader) | `380–400` (`600–620` bold) | `1.0625rem` (`17px`) | `1.62–1.68` | `0` | `max-width: 72ch`; `font-optical-sizing: auto` |
| **Compact Body / Descriptions** | `--serif` (Newsreader) | `400` | `0.9375rem` (`15px`) | `1.52–1.56` | `0` | Topic excerpts, descriptions |
| **Small / Helper Text** | `--serif` (Newsreader) | `400` | `0.875rem` (`14px`) | `1.50` | `0` | `--muted` |
| **UI Labels / Eyebrows / Buttons (`.mono`)** | `--mono` (JetBrains Mono) | `500` (`600` buttons/th) | `0.6875rem` (`11px`) | `1.3` | `0.12em–0.16em` | `text-transform: uppercase; font-feature-settings: "tnum" 1;` |
| **Nav Links / Table Headers / Micro Tags** | `--mono` (JetBrains Mono) | `500–600` | `0.58rem–0.625rem` (`9.5–10px`) | `1.3` | `0.10em–0.13em` | `text-transform: uppercase; font-feature-settings: "tnum" 1;` |
| **Hashes / npubs / Addresses / Code** | `--mono` (JetBrains Mono) | `400–500` | `0.78rem–0.85rem` | `1.60–1.75` | `0` | `text-transform: none; font-feature-settings: "tnum" 1;` |
| **Scruple Currency Glyph (`℈`)** | `--glyph` (Noto Serif Display) | `400` | `1em–1.05em` inline; oversized watermark `clamp(4rem, 9vw, 8rem)` | `0.85–1.0` | `0` | Dedicated fallback so `℈` (U+2108) always renders cleanly |

### Typography Rules for Scruple Talk
1. **No sans-serif fonts** in the UI chrome — use `JetBrains Mono` (uppercase tracked) for navigation, controls, metadata, counts, and badges, and `Newsreader` for readable text, topic titles in dense lists, and post bodies.
2. **Use `Instrument Serif` generously for structural landmarks** (page titles, category titles, thread headings, large numeric stat counters) — never below `1.25rem` where thin strokes lose legibility.
3. **Tabular numerals everywhere** (`font-feature-settings: "tnum" 1`) for reply counts, grain balances, timestamps, and block/mempool indicators.

---

## 4. Visual Motifs, Textures & Component Primitives

### 4.1 Paper Grain Overlay (Signature Texture)
Applied site-wide via `body::before` so every surface feels like tactile cotton paper:
```css
body::before {
  content: "";
  position: fixed;
  inset: 0;
  z-index: 9999;
  pointer-events: none;
  opacity: 0.32;
  mix-blend-mode: multiply;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='220' height='220'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.82' numOctaves='4' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='220' height='220' filter='url(%23n)' opacity='.5'/%3E%3C/svg%3E");
}
```

### 4.2 Architectural Grids & Hairlines
- **12-column vertical hero grid** (used on top mastheads / payment gate header):
  ```css
  background-image: linear-gradient(to right, var(--line) 1px, transparent 1px);
  background-size: calc(100% / 12) 100%;
  opacity: 0.42;
  ```
- **88px square blueprint grid** (`.grid-lines`):
  ```css
  background-image:
    linear-gradient(to right, var(--line) 1px, transparent 1px),
    linear-gradient(to bottom, var(--line) 1px, transparent 1px);
  background-size: 88px 88px;
  ```
- **Eyebrow**: `26px` horizontal `1px` rust bar (`::before`) + `0.7rem` gap + uppercase `--mono` label in `--rust`.
- **Numbered Section Header (`.sec-head`)**: `border-top: 1px solid var(--line-strong)`, `padding-top: 1rem`, left rust index (`01 / FORUMS`), right `Instrument Serif` title with optional italic `--rust` phrase.
- **Middot Meta List**: Horizontal metadata items prefixed with `· ` in `--rust` (`content: "· "; color: var(--rust);`).

### 4.3 Buttons
- **Primary (`.btn`)**: `min-height: 44px–48px`, `padding: 0 1.25rem`, `border: 1px solid var(--ink)`, `background: var(--ink)`, `color: var(--paper-hi)`, `border-radius: 0`, uppercase `--mono` `0.6875rem` weight `600`, `letter-spacing: 0.12em`.
  - Hover: `background: var(--rust); border-color: var(--rust); color: var(--paper-hi);`
  - Active: `transform: translateY(1px);`
- **Ghost / Secondary (`.btn-ghost`)**: `background: transparent; color: var(--ink); border: 1px solid var(--ink);`
  - Hover: inverts to `background: var(--ink); color: var(--paper-hi);`
- **Compact (`.btn-sm`)**: `min-height: 36px–38px; padding: 0 0.9rem; font-size: 0.625rem;`
- **Subtle / Inline Action**: `border: 1px solid var(--line-strong); background: var(--paper-hi); color: var(--ink-2);` hover `border-color: var(--rust); color: var(--rust);`.
- Directional Unicode arrows inside buttons (`→`, `↗`, `↓`, `↑`, `+`) in `--mono` with `letter-spacing: 0`.

### 4.4 Cards, Panels & Stamped Ledger Receipts
- **Standard Panel (`.panel`)**: `border: 1px solid var(--line-strong); background: var(--paper-hi); border-radius: 0;`
- **Elevated Panel / Modal / Payment Receipt**: adds hard offset shadow `box-shadow: 8px 8px 0 rgba(23, 20, 13, 0.06);`
- **Stamped Receipt Card (`.receipt` — directly from `scruple.money`'s Genesis Verification card)**:
  - `position: relative; border: 1px solid var(--line-strong); background: var(--paper-hi); padding: clamp(1.1rem, 2.5vw, 1.5rem); box-shadow: 7px 7px 0 rgba(23, 20, 13, 0.06);`
  - **Angled Ink Stamp (`.stamp`)**: `position: absolute; top: -16px; right: 16px; transform: rotate(-6deg); border: 2px solid var(--rust); color: var(--rust); background: var(--paper-hi); font-family: var(--mono); font-size: 0.64rem; font-weight: 700; letter-spacing: 0.14em; text-transform: uppercase; padding: 0.35rem 0.6rem;` (Switch color/border to `var(--olive)` for `WHITELISTED ✓` and `var(--gold)` for `MEMPOOL SEEN`.)
  - **Dashed Ledger Rows**: `<dl>` rows separated by `border-bottom: 1px dashed var(--line-strong)` with `--muted` uppercase mono `<dt>` on the left and tabular `--mono` `<dd>` right-aligned.
- **Bordered Zero-Gap Grid (`.cards`)**: `border: 1px solid var(--line-strong);` with internal `1px solid var(--line-strong)` column/row dividers, `--paper-hi` cell bg transitioning to `#ffffff` on hover.

### 4.5 Tables & Segmented Tabs
- **Editorial Data Table**:
  - `width: 100%; border-collapse: collapse; background: var(--paper-hi);`
  - `thead th`: `background: var(--ink); color: var(--paper-hi); border: 1px solid var(--ink); font-family: var(--mono); font-size: 0.6rem; font-weight: 600; letter-spacing: 0.11em; text-transform: uppercase; padding: 0.75rem 0.95rem;`
  - `tbody td`: `border-bottom: 1px solid var(--line); padding: 0.85rem 0.95rem; color: var(--ink-2);` (outer frame `1px solid var(--line-strong)`).
  - Hover row: `background: #ffffff;` with subtle left rust accent or title color shift to `--rust-deep`.
- **Segmented Tabs (`.os-tabs` pattern)**:
  - Horizontal bar with `border-bottom: 1px solid var(--line-strong); background: rgba(23, 20, 13, 0.03);`
  - Each tab separated by `1px solid var(--line);`
  - Active tab: `background: var(--paper-hi); box-shadow: inset 0 -3px 0 var(--rust); color: var(--ink);`

### 4.6 Badges, Inputs & Code Blocks
- **Badges**: Sharp `0px` rectangles, `padding: 0.18rem 0.45rem`, `--mono` `0.58rem` uppercase `letter-spacing: 0.12em`:
  - Rust (default/attention/OP): `background: var(--rust-badge); color: var(--rust); border: 1px solid var(--rust-line);`
  - Olive (whitelisted/verified/NIP-70): `background: var(--olive-soft); color: var(--olive); border: 1px solid var(--olive-line);`
  - Gold (mempool/0-conf/pending): `background: var(--gold-soft); color: var(--gold); border: 1px solid var(--gold-line);`
  - Neutral (category/tag): `background: rgba(23, 20, 13, 0.05); color: var(--ink-2); border: 1px solid var(--line);`
- **Text Inputs & Textareas**: `border: 1px solid var(--line-strong); background: var(--paper-hi); color: var(--ink); border-radius: 0; padding: 0.65rem 0.85rem;` Focus: `border-color: var(--rust); outline: none; box-shadow: inset 0 0 0 1px var(--rust);`
- **Dark Code / Terminal Blocks**: `background: var(--ink); color: var(--paper-lo); border: 1px solid var(--ink);` Optional chrome bar with three `8px` circles (first dot `var(--rust)`, others `#f3efe447`), mono label, and outline `COPY` button.

### 4.7 Logo, Favicon & Numismatic Seal Assets
- **Official Scruple Medallion (`scruple-icon.svg`)**: `circle` filled `#78A47B` (sage green) with white `#FFFFFF` apothecary **`℈`** glyph path:
  ```svg
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" aria-hidden="true">
    <circle cx="128" cy="128" r="128" fill="#78A47B"/>
    <path d="M114.28 200.00Q96.23 200.00 85.64 195.88Q75.04 191.76 70.33 185.29Q65.63 178.81 65.63 171.36Q65.63 162.92 71.02 158.11Q76.42 153.31 85.64 153.31Q86.81 168.02 93.78 177.73Q100.74 187.44 114.87 187.44Q126.05 187.44 133.31 180.48Q140.57 173.51 144.30 161.45Q148.02 149.38 148.42 133.69L102.31 133.69L102.31 121.92L148.42 121.92Q147.83 96.22 141.35 82.39Q134.88 68.56 118.99 68.56Q109.57 68.56 104.08 72.97Q98.58 77.38 96.23 83.96Q93.88 90.53 93.88 97.20Q82.69 97.20 75.83 93.57Q68.96 89.94 68.96 81.31Q68.96 75.03 73.77 69.24Q78.57 63.46 89.17 59.73Q99.76 56.00 117.22 56.00Q139.19 56.00 153.42 64.53Q167.64 73.07 174.51 88.37Q181.37 103.67 181.37 124.27Q181.37 147.81 173.43 164.78Q165.48 181.75 150.48 190.88Q135.47 200.00 114.28 200.00Z" fill="#FFFFFF"/>
  </svg>
  ```
- **Scruple Talk Header Brand Lockup**: Render the `32px` sage `℈` medallion + `Scruple` wordmark (`Instrument Serif` / bold serif in `#1E2A21`, `1.55rem`, tight tracking) + vertical hairline divider `1px × 20px var(--line-strong)` + `TALK` in uppercase `--mono` (`0.6875rem`, `letter-spacing: 0.16em`, `color: var(--rust)`).
- **Favicon (`favicon.svg` from `scruple.money`)**: `64×64` `#17140d` square, outer `#f3efe4` circle (`r="27"`), inner `#a83a1e` circle (`r="23"`), centered serif `℈` in `#f3efe4`.
- **Precision Seal Motif (Optional decorative watermark on Onboarding / Hero)**: Simplified concentric-ring SVG (`--paper-hi` fill, `--ink` outer ring, `--rust` inner ring, radial tick marks slowly rotating at `180s linear infinite`, disabled under `prefers-reduced-motion`).

---

## 5. Tone, Brand Voice & Domain Terminology

### Voice Principles from `scruple.money`
- **Plainspoken, calm, and exact**: Explains cryptographic and monetary mechanics in crisp everyday English with zero hype, exclamation marks, or marketing fluff.
- **Principled & transparent**: Emphasizes verifiability, fairness, and restraint (*"Simple money should stay simple."*, *"Run headless. Verify everything."*, *"Working software. Early days."*).
- **Numismatic / Apothecary heritage**: Celebrates the dictionary roots of *scruple* — both an apothecaries' weight of twenty grains ("a very small, exact unit of measure") and "a hesitation about doing something that feels wrong."

### Exact Scruple Terminology to Use Consistently
- **Currency name & ticker**: `Scruple` (`XSL`), symbol **`℈`** (Unicode `U+2108`).
- **Atomic unit**: **`grains`** — **`1 ℈ = 1 XSL = 100,000,000 grains`** (analogous to satoshis).
- **Admission threshold**: **`5,000 grains`** (`0.00005 ℈` / `0.00005000 XSL`). Importantly, **`5,000 grains` is Scruple's exact standard relay dust floor** (documented on `scruple.money/#economics`). Calling this out in the onboarding copy makes the paywall feel native and deeply thoughtful — *"One dust-floor stamp (5,000 grains) keeps the relay signal high and spam out."*
- **Protocol touchstones** (great for category descriptions & empty states): `RandomX` CPU mining, `SQIsign` post-quantum signatures, `BLAKE3`, `LWMA` difficulty, `Bech32m` addresses, `Dandelion++` relay, `redb` storage, `1 ℈ per block forever`, `0% premine`.
- **Nostr exclusivity terms**: Keep them crisp and transparent — `NIP-42 Authenticated`, `NIP-70 Protected ("−")`, `Exclusive Whitelist Relay`, `0-Conf Mempool Admission`.

### Sample Microcopy
- **Masthead Eyebrow**: `SCRUPLE TALK · EXCLUSIVE NOSTR FORUM`
- **Masthead Headline**: `Quiet discussion for` *`Scruple builders & miners.`*
- **Paywall CTA**: `JOIN RELAY · 5,000 GRAINS →`
- **Payment Gate Intro**: *"Access requires a one-time admission transfer of 5,000 grains (0.00005 ℈) — Scruple's standard dust floor. Your Nostr key is whitelisted the moment your transaction enters the mempool."*
- **Protected Event Hint in Composer**: `Signed as a NIP-70 protected event (["-"]) · Stays inside this relay.`
- **Empty Category State**: `No topics filed in this ledger yet. Start the first discussion.`

---

## 6. Concrete Layout Mapping for Scruple Talk

Every view sits inside `.container` (`max-width: 1320px`, `padding-inline: clamp(1.15rem, 4vw, 4.5rem)`) on `--paper` with the fixed grain overlay, a sticky `72px` header, and a compact `--ink` footer.

### 6.1 Header / Navigation Bar
Directly mirrors `scruple.money`'s `.site-header`:
- **Structure**: Sticky `top: 0; z-index: 100; height: var(--header-h)` (`72px` desktop, `62px` mobile), `background: rgba(243, 239, 228, 0.90); backdrop-filter: blur(14px); border-bottom: 1px solid var(--line);`.
- **Left (Brand)**: `[℈] Scruple | TALK` link back to `/` (categories index).
- **Center (Primary Nav)**: Uppercase `--mono` (`0.625rem`, `letter-spacing: 0.13em`), active route underlined `1px solid var(--rust)` with `--rust` text:
  - `FORUMS` (`/`)
  - `LATEST` (`/latest` or recent topics filter)
  - `ADMISSION` (`/access` — payment/auth status & relay info)
  - `SCRUPLE.MONEY ↗` & `EXPLORER ↗` (external links with rust `↗`, hidden on smaller widths if crowded)
- **Right (Auth Status / Profile Pill & CTA)**:
  - **Signed out**: Sharp `.btn-ghost.btn-sm` (`SIGN IN`) + solid `.btn.btn-sm` (`JOIN · 5,000 ℈` or `GET ACCESS →`).
  - **Authenticated, not yet whitelisted**: Rectangular bordered pill (`border: 1px solid var(--rust-line); background: var(--rust-badge)`) showing tiny circular avatar + truncated name/npub + rust status dot `UNPAID` -> clicking opens the Admission Gate.
  - **Authenticated & Whitelisted**: Rectangular profile control (`border: 1px solid var(--line-strong); background: var(--paper-hi); min-height: 38px; padding: 0 0.75rem`) showing `22px` circular avatar, hydrated display name (or `npub1...` mono fallback), an `olive` live dot (`NIP-42 ✓`), and a clean dropdown/button to copy npub, view relay connection status, or sign out.
- **Mobile (`<= 1080px`)**: `MENU` uppercase mono toggle with the exact two-hairline animated icon (`.menu-icon`), expanding a full-width `--paper` drawer with large `Instrument Serif` `2rem` nav links numbered `01`, `02`, `03` in `--rust`.

### 6.2 Top-Level Forum Categories Index (`/`)
Translates `scruple.money`'s editorial masthead + stat strip + bordered card/table cadence into a classic forum home:
- **Compact Masthead** (with faint 12-column vertical hairline grid behind it, compact padding `clamp(1.6rem, 3.5vw, 3rem) 0`):
  - Eyebrow: `— SCRUPLE TALK · EXCLUSIVE NOSTR RELAY`
  - Headline (`h1` Instrument Serif, `clamp(2.4rem, 5vw, 4rem)`): `The Scruple` *`community ledger.`*
  - Short lede (`Newsreader`, max `58ch`): 1–2 sentences noting NIP-42 authenticated access, NIP-70 protected posts, and 5,000-grain anti-spam admission.
  - **4-Column Horizontal Stat Strip** (`border-top` & `border-bottom: 1px solid var(--line-strong)`, vertical `--line` dividers):
    - `6` / `FORUM BOARDS`
    - `<N>` / `TOPICS`
    - `<N>` / `REPLIES`
    - `5,000` / `GRAINS ADMISSION (0-CONF)`
- **Categories Ledger (Table / Bordered List)**:
  - Section header: `01 / FORUMS` + `Choose a board` (plus a compact `NEW TOPIC +` solid button when whitelisted, or `UNLOCK ACCESS →` when not).
  - Full-width `.panel` (`1px solid var(--line-strong)`, `--paper-hi`, `box-shadow: var(--shadow-card)`).
  - Dark `--ink` column header strip (`BOARD`, `TOPICS`, `POSTS`, `LATEST ACTIVITY`) in uppercase `--mono` `0.58rem`.
  - Each category row (`border-bottom: 1px solid var(--line)`, hover `#ffffff`):
    - **Board cell**: Rust mono index (`01`, `02`, `03`...) + `Instrument Serif` category name (`1.55rem`, hover turns `--rust`) + concise 1-line `Newsreader` description (`0.92rem`, `--ink-2`).
    - **Topics & Posts cells**: Right-aligned tabular `--mono` numbers (`0.88rem`, `--ink`).
    - **Latest Activity cell**: Truncated latest topic title (`Newsreader` `0.9rem`), below it small circular avatar + hydrated author name + relative timestamp (`--mono` `0.62rem`, `--muted`).
  - **Mobile (`<= 760px`)**: Collapse table header; render each category as a crisp stacked block inside the `.panel` with rust index, title, description, and a compact bottom `--mono` stats strip (`12 TOPICS · 48 POSTS · 4M AGO`).

### 6.3 Topic List View (`/forum/:categorySlug`)
Classic forum density dressed in archival print typography:
- **Breadcrumb & Category Header**:
  - Mono breadcrumb (`FORUMS / 02 TECHNICAL TALK`) with rust `/` separators.
  - Split header row: Left has `Instrument Serif` category `h1` (`clamp(2.1rem, 4.2vw, 3.2rem)`) + `Newsreader` description; Right has solid `.btn` (`NEW TOPIC +`) and relay status badge (`NIP-42 CONNECTED` in olive).
- **Sort / Filter Bar**:
  - Uses `scruple.money`'s segmented tab strip (`RECENT ACTIVITY` | `NEWEST` | `MOST REPLIED`) with `inset 0 -3px 0 var(--rust)` active indicator, plus an optional crisp `0px`-radius search input on the right (`Filter topics…`).
- **Topic List Table**:
  - `.panel` container with dark `--ink` mono header (`TOPIC`, `AUTHOR`, `REPLIES`, `ACTIVITY`).
  - Each row (`padding: 0.9rem 1rem`, `border-bottom: 1px solid var(--line)`, hover `#ffffff` with subtle `inset 3px 0 0 var(--rust)` hover highlight):
    - **Topic cell**: Title in `Newsreader` `1.06rem` weight `500` (`--ink`, shifts to `--rust-deep` on hover), optional pinned/locked/image indicator badges in tiny `--mono`, and compact preview snippet or inline emoji reaction summary (`🔥 4 · ⚡ 2`) beneath in `--muted`.
    - **Author cell**: `26px` circular avatar (with deterministic monochrome/sage/rust SVG monogram fallback while hydrating from external relays) + display name (`Newsreader` `0.9rem`, `--ink-2`) + optional tiny olive `✓` for verified NIP-05 or truncated `npub1…` in `--mono`.
    - **Replies cell**: Tabular `--mono` count (`0.85rem`, `--ink`), zero replies in `--muted`.
    - **Last Activity cell**: Relative time (`2h ago`, `Dec 8`) in `--mono` `0.72rem` `--muted` + last replier name underneath.
- **Empty / Locked States**:
  - If the viewer is not whitelisted (since relay `REQ` is also whitelist-only!), smoothly present a compact `.panel` callout explaining that reading & posting are exclusive to whitelisted members, with a direct CTA into the **Auth + Payment Onboarding Gate** (or inline embedded gate).

### 6.4 Topic Thread View (`/topic/:eventId`)
Designed for long-form, deeply readable technical conversation (leveraging `scruple.money`'s `.doc` whitepaper typography):
- **Thread Masthead**:
  - Mono breadcrumb: `FORUMS / 02 TECHNICAL TALK / TOPIC`
  - Large `Instrument Serif` topic title (`clamp(2rem, 4vw, 3.1rem)`, `line-height: 1.02`).
  - Metadata strip separated by rust middots: `· STARTED BY <AUTHOR> · 14 REPLIES · 2H AGO · NIP-70 PROTECTED`
- **Original Post (OP) Frame**:
  - Elevated `.panel` (`border: 1px solid var(--line-strong); background: var(--paper-hi); box-shadow: var(--shadow-card);`).
  - **Post Author Header Bar** (`border-bottom: 1px solid var(--line); background: rgba(23, 20, 13, 0.025); padding: 0.85rem 1.25rem`):
    - Left: `36px` circular avatar (`1px solid var(--line-strong)` ring), hydrated display name (`Newsreader` `1rem` `font-weight: 600`), NIP-05 handle (`--mono` `0.65rem`, `--olive`) or truncated `npub1…` (`--muted`) with click-to-copy button, and a sharp rust `OP` badge.
    - Right: Exact timestamp (`--mono` `0.65rem`, `--muted`) + `#1` post index + subtle `QUOTE` button.
  - **Post Body** (`padding: 1.4rem 1.5rem`, following `scruple.money`'s `.doc` rules):
    - `Newsreader` `1.0625rem`, `line-height: 1.66`, `max-width: 74ch`, `--ink-2`.
    - Links: `--rust-deep`, `1px` underline, `text-underline-offset: 3px`, hover `--rust`.
    - Inline code: `--mono` `0.82em`, `#17140d12` bg, `1px solid var(--line)` border.
    - Fenced code blocks: `--ink` dark surface, `--paper-lo` text, horizontal scroll, copy button.
    - Blockquotes / Quoted replies: `border-left: 3px solid var(--rust); background: var(--rust-soft); padding: 0.85rem 1.1rem;`.
    - **Inline Images**: Auto-detected image URLs rendered inside a sharp `1px solid var(--line-strong)` frame (`border-radius: 0`, `max-height: 520px`, `object-fit: contain`, `--paper-lo` backdrop), with caption link below and click-to-zoom modal.
    - **Nostr Mentions / Link Chips**: Inline `nostr:npub1…` / `nostr:nevent1…` rendered as subtle bordered mono chips (`background: var(--rust-soft); border: 1px solid var(--rust-line); color: var(--rust-deep)`).
  - **Reactions & Action Footer** (`border-top: 1px solid var(--line); padding: 0.7rem 1.25rem`):
    - Sharp `0px` reaction pills (`[👍 4]`, `[🔥 2]`, `[℈ 3]`): `border: 1px solid var(--line); background: var(--paper); padding: 0.25rem 0.55rem; font-family: var(--mono); font-size: 0.72rem;`.
    - User's active reaction: `border-color: var(--rust); background: var(--rust-badge); color: var(--rust-deep);`.
    - `+ REACT` button opens a compact sharp-cornered `.panel` emoji picker (`box-shadow: var(--shadow-card)`) with curated quick reactions + full emoji grid/search.
    - Right side: `REPLY ↵` and `COPY LINK` mono ghost actions.
- **Replies Stream**:
  - Section divider: `02 / REPLIES (14)` with `border-top: 1px solid var(--line-strong)`.
  - Each reply rendered in a clean `.panel` (flat `border: 1px solid var(--line)` on `--paper-hi`, `margin-bottom: 1rem`) with sequential index `#2`, `#3`, etc.
  - If replying to a specific post, show a compact top **reply-context bar** (`border-left: 2px solid var(--rust); padding: 0.35rem 0.75rem; background: var(--surface-tint);`) showing `Replying to @author (#3): "excerpt…"` clickable to scroll/highlight the parent post.
- **Reply Composer**:
  - Anchored below replies inside an elevated `.panel` (`1px solid var(--line-strong)`, `box-shadow: var(--shadow-card)`).
  - Top segmented tab bar: `WRITE` | `PREVIEW` (active tab gets `inset 0 -3px 0 var(--rust)`), with a right-aligned compact markdown/media toolbar (`B`, `I`, `</>`, `""`, `IMG`, `☺`) in `--mono`.
  - If replying to a specific post, show a dismissible rust-tinted `Replying to @author (#3) ×` banner above the textarea.
  - `Newsreader` textarea (`min-height: 140px`, `--paper-hi`), clean focus border `--rust`.
  - Footer row: Left shows olive/muted mono note `NIP-70 Protected (["-"]) · Markdown & image URLs supported`; Right shows solid `.btn` (`PUBLISH REPLY →`), displaying a crisp loading state while awaiting NIP-07 / `bunker://` signature.

### 6.5 Auth + Payment Onboarding Gate (`/access` or Gated View)
This is the signature centerpiece of Scruple Talk, directly modeled on `scruple.money`'s **2-column split + Stamped Genesis Receipt**:
- **Layout**: `grid-template-columns: minmax(0, 1.05fr) minmax(0, 0.95fr); gap: clamp(1.8rem, 4vw, 3.8rem);` (stacks to 1 column `<= 960px`) atop a faint vertical 12-column grid background.
- **Left Column — Identity & Steps**:
  - Eyebrow: `— EXCLUSIVE ACCESS · ONE-TIME ADMISSION`
  - Headline (`Instrument Serif`): `Prove a scruple.` *`Join the relay.`*
  - Lede: Explains the two-part gate: (1) authenticate a Nostr key via NIP-07 or NIP-46 `bunker://`, (2) send **`5,000 grains` (`0.00005 ℈`)** to your dedicated deposit address — unlocked immediately upon 0-conf mempool detection.
  - **Authentication & Pubkey Panel (`.panel`)**:
    - Segmented tabs (`NIP-07 EXTENSION` | `BUNKER:// SIGNER` | `ENTER NPUB`):
      - **NIP-07 Extension**: Detects `window.nostr`, offers solid `.btn` (`CONNECT EXTENSION →`), auto-populates pubkey & initiates NIP-42 AUTH.
      - **Remote Signer (`bunker://`)**: Sharp mono input for `bunker://<pubkey>?relay=...&secret=...`, clear connection status feedback, and `CONNECT BUNKER →` button (persisting session securely).
      - **Enter npub (Pay First)**: Lets a user paste their `npub1…` (or hex pubkey) to immediately generate a Scruple deposit address and pay before connecting their signer.
  - **3-Step Horizontal / Vertical Progress Checklist** (styled like `scruple.money`'s `.status-col` with `✓` olive for completed, `→` rust for active, `·` muted for pending):
    - `01` Identify your Nostr public key (`npub`)
    - `02` Send `>= 5,000 grains` to your unique Scruple address
    - `03` Authenticate via NIP-42 & enter the forum
- **Right Column — Stamped Admission Receipt (`.receipt`)**:
  - Elevated `--paper-hi` card (`1px solid var(--line-strong)`, `box-shadow: var(--shadow-panel)`), topped with the signature rotated **`-6deg` stamp**:
    - Idle / Pending: `--rust` border & text — `AWAITING 5,000 GRAINS`
    - Mempool / Confirmed: `--olive` border & text — `WHITELISTED ✓`
    - Partial amount received: `--gold` border & text — `PARTIAL · SEND REMAINDER`
  - **Header**: Mono rust label `SCRUPLE ADMISSION LEDGER · 0-CONF MEMPOOL`
  - **QR Code Block**: Centered `200×200px` sharp-edged QR code rendered in `#17140d` modules on `#faf7ef` inside a `1px solid var(--line-strong)` frame with a subtle `12px` quiet zone (encodes the Scruple address / URI).
  - **Dashed Key-Value Ledger (`<dl>` with `1px dashed var(--line-strong)` dividers)**:
    - `REQUIRED AMOUNT`: `5,000 grains (0.00005 ℈)`
    - `DEPOSIT ADDRESS`: Full `Bech32m` address in `--mono` with inline sharp `COPY` button (`COPIED ✓` in `--olive`)
    - `BOUND PUBKEY`: Truncated `npub1…`
    - `RECEIVED`: `0 / 5,000 grains` (updates live with tabular numerals)
    - `MEMPOOL STATUS`: Pulsing status dot (`--gold` listening / `--olive` detected in mempool / confirmed) + `Polling mempool every 5s` + manual `CHECK NOW` button
    - `TXID` (shown once detected): Monospace hash linked to `https://explorer.scruple.money` (`↗`)
  - **Receipt Footer**:
    - While waiting: Muted helper note explaining that 0-conf mempool detection unlocks access immediately (plus a subtle `Simulate payment` button **only when dev/mock mode is explicitly enabled by the server**, clearly badged `DEV MODE`).
    - Once whitelisted: Full-width solid `.btn` (`ENTER SCRUPLE TALK →` or `COMPLETE NIP-42 SIGN IN →` if they paid via raw npub before connecting NIP-07/bunker).

---

## 7. Responsive Breakpoints, Motion & Accessibility

- **Breakpoints** (matching `scruple.money`):
  - `<= 1080px`: Collapse desktop nav into `MENU` drawer; stack 2-column split layouts (`onboarding`, `thread + sidebar` if any).
  - `<= 900px`: Reduce `--header-h` from `72px` to `62px`; slightly tighten `.doc` body size (`1.02rem`).
  - `<= 760px`: 4-column stat strip becomes `2×2` grid; forum category and topic tables switch to stacked editorial cards.
  - `<= 620px`: Compact brand wordmark (`32px`), stack form action rows full-width.
- **Motion**:
  - Subtle `0.14s–0.16s ease` transitions on button fills, link underlines, and card backgrounds.
  - Respect `@media (prefers-reduced-motion: reduce)` by disabling seal rotation, mempool pulse animations, and smooth scrolling.
- **Accessibility**:
  - Include `Skip to content` `.skip` link (`--ink` bg, `--paper` text, `--mono`) matching `scruple.money`.
  - Keep `2px solid var(--rust)` with `outline-offset: 3px` on `:focus-visible` for all links, buttons, tabs, and inputs.
  - Announce live mempool payment status changes and NIP-42 auth errors via `aria-live="polite"`.
