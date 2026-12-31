import { blake3 } from '@noble/hashes/blake3.js';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  parseScashToken,
  type DecodedScashToken,
  type ScashCompactNote,
} from './ecash.js';
import {
  normalizePubkey,
  normalizeRelayUrl,
  type NostrEvent,
} from './nostr.js';

/** Replaceable Scruple Tip configuration event kind (NIP PR #2579 Appendix A). */
export const SCRUPLE_TIP_CONFIG_KIND = 10022;
/** Regular Scruple Tip event kind carrying a P2PK-locked `scashA...` token (Appendix B). */
export const SCRUPLE_TIP_KIND = 9322;
/** NIP-65 Relay List Metadata kind. */
export const NIP65_RELAY_LIST_KIND = 10002;

/** SQIsign Round-3 Level 1 public key size (83 bytes = 166 lowercase hex chars). */
export const SQISIGN_PK_BYTES = 83;
export const SQISIGN_PK_HEX_LEN = 166;

/** SIP-0002 lock descriptor wire tag bytes. */
export const LOCK_TAG_P2PK = 0x01;
export const LOCK_TAG_HTLC = 0x02;
export const LOCK_TAG_HTLC_SHA256 = 0x03;

const TEXT_ENCODER = new TextEncoder();
const DOMAIN_NOTE_ID = TEXT_ENCODER.encode('scruple-ecash-noteid-v1');
const DOMAIN_COMMITMENT = TEXT_ENCODER.encode('scruple-ecash-cm-v1');
const DOMAIN_NULLIFIER = TEXT_ENCODER.encode('scruple-ecash-nf-v1');
const DOMAIN_P2PK = TEXT_ENCODER.encode('scruple-ecash-p2pk-v1');
const DOMAIN_HTLC = TEXT_ENCODER.encode('scruple-ecash-htlc-v1');
const DOMAIN_HTLC_SHA256 = TEXT_ENCODER.encode('scruple-ecash-htlc-sha256-v1');
const DOMAIN_CONTEXT = TEXT_ENCODER.encode('scruple-ecash-context-v1');
const DOMAIN_TIP_CONTEXT = TEXT_ENCODER.encode('scruple-nostr-tip-v1');
const BEARER_LOCK_HASH = new Uint8Array(32);

const HEX_LOWER_RE = /^[0-9a-f]+$/;

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array | null {
  const clean = hex.trim().toLowerCase();
  if (clean.length % 2 !== 0 || !HEX_LOWER_RE.test(clean)) return null;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function u32LeBytes(val: number): Uint8Array {
  const buf = new Uint8Array(4);
  const view = new DataView(buf.buffer);
  view.setUint32(0, val >>> 0, true);
  return buf;
}

function u64LeBytes(val: bigint): Uint8Array {
  const buf = new Uint8Array(8);
  const view = new DataView(buf.buffer);
  view.setBigUint64(0, val, true);
  return buf;
}

function readU64Le(bytes: Uint8Array, offset: number): bigint {
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 8);
  return view.getBigUint64(0, true);
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export interface ScrupleMintEntry {
  fedId: string; // 64 lowercase hex
  url: string;
}

export interface ScrupleTipConfig {
  pubkey: string; // Nostr author pubkey (64 hex)
  activeSqisignPk: string; // 166 lowercase hex
  prevSqisignPks: string[];
  mints: ScrupleMintEntry[];
  relays: string[];
  updatedAt: number;
  eventId: string;
  source: 'kind10022' | 'kind0';
}

export interface ParsedNip65RelayList {
  pubkey: string;
  readRelays: string[];
  writeRelays: string[];
  allRelays: string[];
  updatedAt: number;
  eventId: string;
}

export interface ParsedKind0Metadata {
  pubkey: string;
  name: string | null;
  displayName: string | null;
  about: string | null;
  picture: string | null;
  banner: string | null;
  nip05: string | null;
  lud16: string | null;
  legacyScruplePk: string | null;
  legacyScrupleMints: ScrupleMintEntry[];
  updatedAt: number;
  eventId: string;
}

export type DecodedLockDescriptor =
  | {
      type: 'p2pk';
      receiverPkHex: string;
      locktime: bigint;
      refundPkHex: string;
      lockHash: Uint8Array;
      lockHashHex: string;
    }
  | {
      type: 'htlc';
      htlcDigestHex: string;
      receiverPkHex: string;
      locktime: bigint;
      refundPkHex: string;
      lockHash: Uint8Array;
      lockHashHex: string;
    }
  | {
      type: 'htlc_sha256';
      htlcDigestHex: string;
      receiverPkHex: string;
      locktime: bigint;
      refundPkHex: string;
      lockHash: Uint8Array;
      lockHashHex: string;
    };

export interface InspectedScashNote {
  index: number;
  treeId: number;
  leafIndex: number;
  amount: bigint;
  secret: Uint8Array;
  lock: DecodedLockDescriptor | null;
  lockHashHex: string;
  commitmentHex: string; // canonical `cm` (64 lowercase hex)
  nullifierHex: string; // canonical `nf` (64 lowercase hex)
}

export interface InspectedScashToken {
  raw: DecodedScashToken;
  notes: InspectedScashNote[];
  totalAmountGrains: bigint;
}

export interface ParsedScrupleTip {
  eventId: string;
  senderPubkey: string;
  createdAt: number;
  token: string;
  recipientPubkey: string;
  fedId: string;
  fedUrl: string | null;
  declaredAmountGrains: number | null;
  targetEventId: string | null;
  targetRelayHint: string | null;
  targetATag: string | null;
  targetKind: number | null;
  message: string;
  salt: string | null;
}

export type TipValidationStatus =
  | 'verified'
  | 'pending_config'
  | 'mismatch'
  | 'refundable_only'
  | 'invalid_token';

export interface ValidatedTipNote {
  index: number;
  cm: string;
  nf: string;
  fedId: string;
  treeId: number;
  leafIndex: number;
  amountGrains: number;
  receiverPk: string;
  locktime: number;
  isClaimableNow: boolean;
}

export interface TipValidationResult {
  status: TipValidationStatus;
  reason: string | null;
  tokenValid: boolean;
  p2pkValid: boolean;
  recipientPkMatch: boolean | null;
  mintAccepted: boolean | null;
  saltVerified: boolean | null;
  decodedAmountGrains: number;
  claimableGrains: number;
  notes: ValidatedTipNote[];
  tokenGatewayUrl: string | null;
}

/** Validate a 166-char lowercase hex SQIsign Round-3 L1 public key. */
export function parseSqisignPubkey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toLowerCase();
  if (clean.length !== SQISIGN_PK_HEX_LEN || !HEX_LOWER_RE.test(clean)) {
    return null;
  }
  return clean;
}

/** Known Scruple testnet & local devnet federation IDs excluded from mainnet tracking. */
export const KNOWN_TESTNET_FEDERATION_IDS: ReadonlySet<string> = new Set([
  'b5786e95336b32259468f7fd2ccf0dfed3619d51896bffcddd17a5f4f0028d5f', // testmint.scruple.money
  'fb6ad303b4a401a293c90c922315918c139ad1cd8506509170921c63ef931ca3', // testmint.scruple.money (legacy)
  'fa40c88c779fbf7f9336b9925d319a9ad68948002fd0295b581447558ace7576', // local devnet test harness
  'ba25bbd01c57d5a27381addf6a678af596b3506bfc16d877efd68e18889ea317', // local devnet test harness
]);

const NON_MAINNET_MINT_HOST_RE =
  /^(?:test|testnet|testmint|devnet|devmint|regtest|staging|sandbox)[.-]|(?:\.|-)test(?:net|mint)?\.|(?:\.|-)dev(?:net|mint)?\.|(?:\.|-)regtest\./i;

const PRIVATE_OR_LOCAL_HOST_RE =
  /^(?:localhost|0\.0\.0\.0|::1|\[::1\]|127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[0-1])\.)|\.(?:local|internal|localhost)$/i;

/** Returns true if a mint federation ID or gateway URL belongs to testnet, devnet, or localhost. */
export function isTestnetOrLocalMint(input: {
  fedId?: string | null;
  url?: string | null;
}): boolean {
  const fed = typeof input.fedId === 'string' ? input.fedId.trim().toLowerCase() : '';
  if (fed && KNOWN_TESTNET_FEDERATION_IDS.has(fed)) return true;

  const rawUrl = typeof input.url === 'string' ? input.url.trim() : '';
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (!host) return true;
    if (PRIVATE_OR_LOCAL_HOST_RE.test(host) || /^\d+\.\d+\.\d+\.\d+$/.test(host)) {
      return true;
    }
    if (NON_MAINNET_MINT_HOST_RE.test(host)) {
      return true;
    }
    if (/^\/(?:testnet|devnet|regtest)(?:\/|$)/i.test(parsed.pathname)) {
      return true;
    }
    if (parsed.protocol === 'http:' && !host.endsWith('.onion')) {
      return true;
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return true;
    }
    return false;
  } catch {
    return true;
  }
}

/** Validate a mainnet SIP-0002 mint gateway URL (public https:// or .onion; rejects testnet/devnet/local). */
export function isValidScrupleMintUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const url = raw.trim().replace(/\/+$/, '');
  if (!url) return false;
  if (isTestnetOrLocalMint({ url })) return false;
  if (url.startsWith('https://')) {
    try {
      const parsed = new URL(url);
      return parsed.protocol === 'https:' && parsed.hostname.includes('.');
    } catch {
      return false;
    }
  }
  if (url.startsWith('http://')) {
    try {
      const parsed = new URL(url);
      return parsed.hostname.endsWith('.onion') && parsed.hostname.length > '.onion'.length;
    } catch {
      return false;
    }
  }
  return false;
}

function isSafeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return trimmed;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Strictly decode a SIP-0002 `LockDescriptor` binary blob carried inside a `CompactNote`.
 * Supports P2PK (`0x01`), BLAKE3 HTLC (`0x02`), and SHA-256 HTLC (`0x03`).
 */
export function decodeLockDescriptor(bytes: Uint8Array): DecodedLockDescriptor | null {
  if (bytes.length === 0) return null;
  const tag = bytes[0];

  if (tag === LOCK_TAG_P2PK) {
    // 1 + 83 + 8 + 83 = 175 bytes exact
    const expectedLen = 1 + SQISIGN_PK_BYTES + 8 + SQISIGN_PK_BYTES;
    if (bytes.length !== expectedLen) return null;
    const receiverPk = bytes.slice(1, 1 + SQISIGN_PK_BYTES);
    const locktimeOffset = 1 + SQISIGN_PK_BYTES;
    const locktime = readU64Le(bytes, locktimeOffset);
    const refundPk = bytes.slice(locktimeOffset + 8, expectedLen);
    const lockHash = blake3(
      concatBytes(DOMAIN_P2PK, receiverPk, u64LeBytes(locktime), refundPk),
    );
    return {
      type: 'p2pk',
      receiverPkHex: bytesToHex(receiverPk),
      locktime,
      refundPkHex: bytesToHex(refundPk),
      lockHash,
      lockHashHex: bytesToHex(lockHash),
    };
  }

  if (tag === LOCK_TAG_HTLC || tag === LOCK_TAG_HTLC_SHA256) {
    // 1 + 32 + 83 + 8 + 83 = 207 bytes exact
    const expectedLen = 1 + 32 + SQISIGN_PK_BYTES + 8 + SQISIGN_PK_BYTES;
    if (bytes.length !== expectedLen) return null;
    const htlcDigest = bytes.slice(1, 33);
    const receiverPk = bytes.slice(33, 33 + SQISIGN_PK_BYTES);
    const locktimeOffset = 33 + SQISIGN_PK_BYTES;
    const locktime = readU64Le(bytes, locktimeOffset);
    const refundPk = bytes.slice(locktimeOffset + 8, expectedLen);
    const domain = tag === LOCK_TAG_HTLC ? DOMAIN_HTLC : DOMAIN_HTLC_SHA256;
    const lockHash = blake3(
      concatBytes(domain, htlcDigest, receiverPk, u64LeBytes(locktime), refundPk),
    );
    return {
      type: tag === LOCK_TAG_HTLC ? 'htlc' : 'htlc_sha256',
      htlcDigestHex: bytesToHex(htlcDigest),
      receiverPkHex: bytesToHex(receiverPk),
      locktime,
      refundPkHex: bytesToHex(refundPk),
      lockHash,
      lockHashHex: bytesToHex(lockHash),
    };
  }

  return null;
}

/**
 * Encode a SIP-0002 P2PK `LockDescriptor` (`0x01`) for tests and tooling.
 */
export function encodeP2pkLockDescriptor(params: {
  receiverPkHex: string;
  locktime?: bigint;
  refundPkHex?: string;
}): Uint8Array {
  const receiver = hexToBytes(params.receiverPkHex);
  if (!receiver || receiver.length !== SQISIGN_PK_BYTES) {
    throw new Error(`receiverPkHex must be ${SQISIGN_PK_HEX_LEN} hex chars (${SQISIGN_PK_BYTES} bytes).`);
  }
  const refund = params.refundPkHex
    ? hexToBytes(params.refundPkHex)
    : new Uint8Array(SQISIGN_PK_BYTES);
  if (!refund || refund.length !== SQISIGN_PK_BYTES) {
    throw new Error(`refundPkHex must be ${SQISIGN_PK_HEX_LEN} hex chars (${SQISIGN_PK_BYTES} bytes).`);
  }
  return concatBytes(
    new Uint8Array([LOCK_TAG_P2PK]),
    receiver,
    u64LeBytes(params.locktime ?? 0n),
    refund,
  );
}

/**
 * Compute canonical SIP-0002 note commitment `cm` and spend nullifier `nf` for a decoded note.
 */
export function computeNoteHashes(
  fedIdBytes: Uint8Array,
  note: Pick<ScashCompactNote, 'treeId' | 'amount' | 'secret'>,
  lockHash: Uint8Array,
): { cm: Uint8Array; cmHex: string; nf: Uint8Array; nfHex: string } {
  const noteId = blake3(concatBytes(DOMAIN_NOTE_ID, note.secret));
  const cm = blake3(
    concatBytes(
      DOMAIN_COMMITMENT,
      fedIdBytes,
      u32LeBytes(note.treeId),
      u64LeBytes(note.amount),
      lockHash,
      noteId,
    ),
  );
  const nf = blake3(
    concatBytes(
      DOMAIN_NULLIFIER,
      fedIdBytes,
      u32LeBytes(note.treeId),
      cm,
      note.secret,
    ),
  );
  return {
    cm,
    cmHex: bytesToHex(cm),
    nf,
    nfHex: bytesToHex(nf),
  };
}

/**
 * Strictly decode a `scashA...` token, including lock descriptors, commitments (`cm`),
 * and spend nullifiers (`nf`) for every note.
 */
export function inspectScashToken(
  rawToken: string,
): { ok: true; token: InspectedScashToken } | { ok: false; error: string } {
  const parsed = parseScashToken(rawToken);
  if (!parsed.ok) {
    return { ok: false, error: parsed.error };
  }

  const notes: InspectedScashNote[] = [];
  for (let i = 0; i < parsed.token.notes.length; i += 1) {
    const n = parsed.token.notes[i];
    let lock: DecodedLockDescriptor | null = null;
    let lockHash: Uint8Array = BEARER_LOCK_HASH;
    if (n.lockDesc !== null) {
      lock = decodeLockDescriptor(n.lockDesc);
      if (!lock) {
        return { ok: false, error: `Malformed lock descriptor on note #${i}.` };
      }
      lockHash = lock.lockHash;
    }

    const hashes = computeNoteHashes(parsed.token.fedIdBytes, n, lockHash);
    notes.push({
      index: i,
      treeId: n.treeId,
      leafIndex: n.leafIndex,
      amount: n.amount,
      secret: n.secret,
      lock,
      lockHashHex: bytesToHex(lockHash),
      commitmentHex: hashes.cmHex,
      nullifierHex: hashes.nfHex,
    });
  }

  return {
    ok: true,
    token: {
      raw: parsed.token,
      notes,
      totalAmountGrains: parsed.token.totalAmountGrains,
    },
  };
}

/**
 * Compute the canonical NIP PR #2579 Appendix D `context_hash` (32 bytes / 64 hex):
 * `BLAKE3("scruple-nostr-tip-v1" || sender_32 || recipient_32 || u32_le(e.len) || e || u32_le(a.len) || a)`
 */
export function computeScrupleTipContextHash(params: {
  senderPubkey: string;
  recipientPubkey: string;
  targetEventId?: string | null;
  targetATag?: string | null;
}): Uint8Array {
  const sender = hexToBytes(params.senderPubkey);
  const recipient = hexToBytes(params.recipientPubkey);
  if (!sender || sender.length !== 32 || !recipient || recipient.length !== 32) {
    throw new Error('senderPubkey and recipientPubkey must be 64-char hex strings.');
  }
  const eBytes = TEXT_ENCODER.encode((params.targetEventId ?? '').trim().toLowerCase());
  const aBytes = TEXT_ENCODER.encode(params.targetATag ?? '');
  return blake3(
    concatBytes(
      DOMAIN_TIP_CONTEXT,
      sender,
      recipient,
      u32LeBytes(eBytes.length),
      eBytes,
      u32LeBytes(aBytes.length),
      aBytes,
    ),
  );
}

/**
 * Derive a SIP-0002 §3.7 context-bound note secret:
 * `BLAKE3("scruple-ecash-context-v1" || context_hash_32 || u32_le(note_index) || salt_32)`
 */
export function deriveContextNoteSecret(
  contextHash: Uint8Array,
  noteIndex: number,
  saltBytes: Uint8Array,
): Uint8Array {
  return blake3(concatBytes(DOMAIN_CONTEXT, contextHash, u32LeBytes(noteIndex), saltBytes));
}

/**
 * Verify `salt` attribution on every note of an inspected `scashA...` token per SIP-0002 §3.7
 * and NIP PR #2579 Appendix D.
 */
export function verifyScrupleTipSalt(
  token: InspectedScashToken,
  tip: Pick<ParsedScrupleTip, 'senderPubkey' | 'recipientPubkey' | 'targetEventId' | 'targetATag' | 'salt'>,
): boolean {
  if (!tip.salt) return false;
  const saltBytes = hexToBytes(tip.salt);
  if (!saltBytes || saltBytes.length !== 32) return false;
  if (token.notes.length === 0) return false;
  let contextHash: Uint8Array;
  try {
    contextHash = computeScrupleTipContextHash({
      senderPubkey: tip.senderPubkey,
      recipientPubkey: tip.recipientPubkey,
      targetEventId: tip.targetEventId,
      targetATag: tip.targetATag,
    });
  } catch {
    return false;
  }

  for (let i = 0; i < token.notes.length; i += 1) {
    const expected = deriveContextNoteSecret(contextHash, i, saltBytes);
    if (!bytesEqual(token.notes[i].secret, expected)) {
      return false;
    }
  }
  return true;
}

/** Parse a replaceable `kind:10022` Scruple Tip configuration event (Appendix A). */
export function parseScrupleTipConfigEvent(event: NostrEvent): ScrupleTipConfig | null {
  if (event.kind !== SCRUPLE_TIP_CONFIG_KIND) return null;
  const pubkey = normalizePubkey(event.pubkey);
  if (!pubkey || !Array.isArray(event.tags)) return null;

  let activePk: string | null = null;
  const prevPks: string[] = [];
  const prevSet = new Set<string>();
  const mints: ScrupleMintEntry[] = [];
  const mintSeen = new Set<string>();
  const relays: string[] = [];
  const relaySeen = new Set<string>();

  for (const tag of event.tags) {
    if (!Array.isArray(tag) || tag.length < 2) continue;
    const key = tag[0];
    if (key === 'pubkey' && !activePk) {
      activePk = parseSqisignPubkey(tag[1]);
    } else if (key === 'pubkey_prev') {
      const prev = parseSqisignPubkey(tag[1]);
      if (prev && !prevSet.has(prev)) {
        prevSet.add(prev);
        prevPks.push(prev);
      }
    } else if (key === 'mint' && tag.length >= 3) {
      const fedId = typeof tag[1] === 'string' ? tag[1].trim().toLowerCase() : '';
      const url = typeof tag[2] === 'string' ? tag[2].trim().replace(/\/+$/, '') : '';
      if (
        fedId.length === 64 &&
        HEX_LOWER_RE.test(fedId) &&
        isValidScrupleMintUrl(url) &&
        !isTestnetOrLocalMint({ fedId, url })
      ) {
        if (!mintSeen.has(fedId)) {
          mintSeen.add(fedId);
          mints.push({ fedId, url });
        }
      }
    } else if (key === 'relay') {
      const norm = normalizeRelayUrl(tag[1]);
      if (norm && !relaySeen.has(norm)) {
        relaySeen.add(norm);
        relays.push(norm);
      }
    }
  }

  if (!activePk || mints.length === 0) return null;

  return {
    pubkey,
    activeSqisignPk: activePk,
    prevSqisignPks: prevPks.filter((pk) => pk !== activePk),
    mints,
    relays,
    updatedAt: event.created_at,
    eventId: event.id,
    source: 'kind10022',
  };
}

/** Parse a `kind:0` metadata event including legacy `scruple_pk` and `scruple_mints` fields. */
export function parseKind0MetadataEvent(event: NostrEvent): ParsedKind0Metadata | null {
  if (event.kind !== 0) return null;
  const pubkey = normalizePubkey(event.pubkey);
  if (!pubkey) return null;

  let obj: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(event.content);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    obj = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  const pickStr = (k: string): string | null => {
    const v = obj[k];
    return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
  };

  const legacyScruplePk = parseSqisignPubkey(obj.scruple_pk);
  const legacyScrupleMints: ScrupleMintEntry[] = [];
  const mintSeen = new Set<string>();
  if (Array.isArray(obj.scruple_mints)) {
    for (const item of obj.scruple_mints) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const fedId = typeof rec.fed_id === 'string' ? rec.fed_id.trim().toLowerCase() : '';
      const url = typeof rec.url === 'string' ? rec.url.trim().replace(/\/+$/, '') : '';
      if (
        fedId.length === 64 &&
        HEX_LOWER_RE.test(fedId) &&
        isValidScrupleMintUrl(url) &&
        !isTestnetOrLocalMint({ fedId, url })
      ) {
        if (!mintSeen.has(fedId)) {
          mintSeen.add(fedId);
          legacyScrupleMints.push({ fedId, url });
        }
      }
    }
  }

  return {
    pubkey,
    name: pickStr('name'),
    displayName: pickStr('display_name') ?? pickStr('displayName'),
    about: pickStr('about'),
    picture: isSafeHttpUrl(obj.picture),
    banner: isSafeHttpUrl(obj.banner),
    nip05: pickStr('nip05'),
    lud16: pickStr('lud16'),
    legacyScruplePk,
    legacyScrupleMints,
    updatedAt: event.created_at,
    eventId: event.id,
  };
}

/** Parse a NIP-65 `kind:10002` relay list event into read (inbox) and write (outbox) relays. */
export function parseNip65RelayListEvent(event: NostrEvent): ParsedNip65RelayList | null {
  if (event.kind !== NIP65_RELAY_LIST_KIND) return null;
  const pubkey = normalizePubkey(event.pubkey);
  if (!pubkey || !Array.isArray(event.tags)) return null;

  const readRelays: string[] = [];
  const writeRelays: string[] = [];
  const allRelays: string[] = [];
  const seenRead = new Set<string>();
  const seenWrite = new Set<string>();
  const seenAll = new Set<string>();

  for (const tag of event.tags) {
    if (!Array.isArray(tag) || tag[0] !== 'r' || typeof tag[1] !== 'string') continue;
    const url = normalizeRelayUrl(tag[1]);
    if (!url) continue;
    const marker = typeof tag[2] === 'string' ? tag[2].trim().toLowerCase() : '';
    const isRead = marker === '' || marker === 'read';
    const isWrite = marker === '' || marker === 'write';
    if (!seenAll.has(url)) {
      seenAll.add(url);
      allRelays.push(url);
    }
    if (isRead && !seenRead.has(url)) {
      seenRead.add(url);
      readRelays.push(url);
    }
    if (isWrite && !seenWrite.has(url)) {
      seenWrite.add(url);
      writeRelays.push(url);
    }
  }

  return {
    pubkey,
    readRelays,
    writeRelays,
    allRelays,
    updatedAt: event.created_at,
    eventId: event.id,
  };
}

/** Parse a `kind:9322` Scruple Tip event (Appendix B). */
export function parseScrupleTipEvent(event: NostrEvent): ParsedScrupleTip | null {
  if (event.kind !== SCRUPLE_TIP_KIND) return null;
  const senderPubkey = normalizePubkey(event.pubkey);
  if (!senderPubkey || !Array.isArray(event.tags)) return null;

  let token: string | null = null;
  let recipientPubkey: string | null = null;
  let fedId: string | null = null;
  let fedUrl: string | null = null;
  let declaredAmountGrains: number | null = null;
  let targetEventId: string | null = null;
  let targetRelayHint: string | null = null;
  let targetATag: string | null = null;
  let targetKind: number | null = null;
  let salt: string | null = null;
  let hasSaltTag = false;

  for (const tag of event.tags) {
    if (!Array.isArray(tag) || tag.length < 2) continue;
    const k = tag[0];
    const v = typeof tag[1] === 'string' ? tag[1].trim() : '';
    if (!v) continue;

    if (k === 'scash' && !token && v.startsWith('scashA')) {
      token = v;
    } else if (k === 'p' && !recipientPubkey) {
      recipientPubkey = normalizePubkey(v);
    } else if (k === 'u' && !fedId) {
      const lower = v.toLowerCase();
      if (lower.length === 64 && HEX_LOWER_RE.test(lower)) {
        fedId = lower;
        if (typeof tag[2] === 'string' && tag[2].trim()) {
          fedUrl = tag[2].trim().replace(/\/+$/, '');
        }
      }
    } else if (k === 'amount' && declaredAmountGrains === null) {
      const parsed = Number.parseInt(v, 10);
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        declaredAmountGrains = parsed;
      }
    } else if (k === 'e' && !targetEventId) {
      const lower = v.toLowerCase();
      if (lower.length === 64 && HEX_LOWER_RE.test(lower)) {
        targetEventId = lower;
        if (typeof tag[2] === 'string') {
          targetRelayHint = normalizeRelayUrl(tag[2]);
        }
      }
    } else if (k === 'a' && !targetATag) {
      targetATag = v;
    } else if (k === 'k' && targetKind === null) {
      const parsed = Number.parseInt(v, 10);
      if (Number.isSafeInteger(parsed) && parsed >= 0) {
        targetKind = parsed;
      }
    } else if (k === 'salt' && !hasSaltTag) {
      hasSaltTag = true;
      const lower = v.toLowerCase();
      if (lower.length === 64 && HEX_LOWER_RE.test(lower)) {
        salt = lower;
      } else {
        // Explicit malformed salt tag invalidates the tip
        return null;
      }
    }
  }

  if (!token || !recipientPubkey || !fedId) return null;
  if (isTestnetOrLocalMint({ fedId, url: fedUrl })) return null;

  return {
    eventId: event.id,
    senderPubkey,
    createdAt: event.created_at,
    token,
    recipientPubkey,
    fedId,
    fedUrl,
    declaredAmountGrains,
    targetEventId,
    targetRelayHint,
    targetATag,
    targetKind,
    message: event.content ?? '',
    salt,
  };
}

/**
 * Mode-1 fast offline validation of a `kind:9322` Scruple Tip per NIP PR #2579 Appendix E:
 * - Strictly decodes `scashA...` token & verifies 4-byte BLAKE3 checksum.
 * - Verifies token `fed_id` matches `u` tag.
 * - Verifies every note uses a P2PK lock (`0x01`).
 * - Verifies optional `salt` attribution via `scruple-ecash-context-v1` when present.
 * - Checks receiver SQIsign pubkey against recipient's active + `pubkey_prev` keys and accepted mints
 *   when `recipientConfig` is known; otherwise marks `pending_config` so it auto-verifies once discovered.
 * - Excludes refundable notes (`locktime > 0`) from `claimableGrains` per Appendix E step 5.
 */
export function validateScrupleTipForObserver(
  tip: ParsedScrupleTip,
  recipientConfig: {
    validSqisignPks: ReadonlySet<string>;
    acceptedFedIds: ReadonlySet<string>;
  } | null,
): TipValidationResult {
  const inspected = inspectScashToken(tip.token);
  if (!inspected.ok) {
    return {
      status: 'invalid_token',
      reason: inspected.error,
      tokenValid: false,
      p2pkValid: false,
      recipientPkMatch: null,
      mintAccepted: null,
      saltVerified: null,
      decodedAmountGrains: 0,
      claimableGrains: 0,
      notes: [],
      tokenGatewayUrl: null,
    };
  }

  const token = inspected.token;
  const decodedAmountGrains =
    token.totalAmountGrains <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(token.totalAmountGrains)
      : Number.MAX_SAFE_INTEGER;

  if (token.raw.fedId !== tip.fedId) {
    return {
      status: 'mismatch',
      reason: 'Token federation_id does not match event u tag.',
      tokenValid: true,
      p2pkValid: false,
      recipientPkMatch: null,
      mintAccepted: false,
      saltVerified: null,
      decodedAmountGrains,
      claimableGrains: 0,
      notes: [],
      tokenGatewayUrl: token.raw.gatewayUrl || null,
    };
  }

  const validatedNotes: ValidatedTipNote[] = [];
  let claimableGrains = 0;

  for (const note of token.notes) {
    if (!note.lock || note.lock.type !== 'p2pk') {
      return {
        status: 'invalid_token',
        reason: `Note #${note.index} is not P2PK-locked.`,
        tokenValid: true,
        p2pkValid: false,
        recipientPkMatch: null,
        mintAccepted: null,
        saltVerified: null,
        decodedAmountGrains,
        claimableGrains: 0,
        notes: [],
        tokenGatewayUrl: token.raw.gatewayUrl || null,
      };
    }

    const amountNum =
      note.amount <= BigInt(Number.MAX_SAFE_INTEGER)
        ? Number(note.amount)
        : Number.MAX_SAFE_INTEGER;
    const locktimeNum =
      note.lock.locktime <= BigInt(Number.MAX_SAFE_INTEGER)
        ? Number(note.lock.locktime)
        : Number.MAX_SAFE_INTEGER;
    const isClaimableNow = note.lock.locktime === 0n;
    if (isClaimableNow) {
      claimableGrains += amountNum;
    }

    validatedNotes.push({
      index: note.index,
      cm: note.commitmentHex,
      nf: note.nullifierHex,
      fedId: token.raw.fedId,
      treeId: note.treeId,
      leafIndex: note.leafIndex,
      amountGrains: amountNum,
      receiverPk: note.lock.receiverPkHex,
      locktime: locktimeNum,
      isClaimableNow,
    });
  }

  let saltVerified: boolean | null = null;
  if (tip.salt !== null) {
    saltVerified = verifyScrupleTipSalt(token, tip);
    if (!saltVerified) {
      return {
        status: 'mismatch',
        reason: 'Attribution salt does not match note secrets (scruple-ecash-context-v1).',
        tokenValid: true,
        p2pkValid: true,
        recipientPkMatch: null,
        mintAccepted: null,
        saltVerified: false,
        decodedAmountGrains,
        claimableGrains: 0,
        notes: validatedNotes,
        tokenGatewayUrl: token.raw.gatewayUrl || null,
      };
    }
  }

  if (claimableGrains <= 0) {
    return {
      status: 'refundable_only',
      reason: 'All notes in token have locktime > 0 (refundable); excluded from observer tallies.',
      tokenValid: true,
      p2pkValid: true,
      recipientPkMatch: null,
      mintAccepted: null,
      saltVerified,
      decodedAmountGrains,
      claimableGrains: 0,
      notes: validatedNotes,
      tokenGatewayUrl: token.raw.gatewayUrl || null,
    };
  }

  if (!recipientConfig || recipientConfig.validSqisignPks.size === 0) {
    return {
      status: 'pending_config',
      reason: 'Recipient kind:10022 (or kind:0) Scruple tip config not yet discovered.',
      tokenValid: true,
      p2pkValid: true,
      recipientPkMatch: null,
      mintAccepted: null,
      saltVerified,
      decodedAmountGrains,
      claimableGrains,
      notes: validatedNotes,
      tokenGatewayUrl: token.raw.gatewayUrl || null,
    };
  }

  const mintAccepted =
    recipientConfig.acceptedFedIds.size === 0 || recipientConfig.acceptedFedIds.has(tip.fedId);
  const recipientPkMatch = validatedNotes.every((n) =>
    recipientConfig.validSqisignPks.has(n.receiverPk),
  );

  if (!recipientPkMatch) {
    return {
      status: 'mismatch',
      reason: 'Token P2PK receiver key does not match recipient advertised SQIsign pubkey.',
      tokenValid: true,
      p2pkValid: true,
      recipientPkMatch: false,
      mintAccepted,
      saltVerified,
      decodedAmountGrains,
      claimableGrains,
      notes: validatedNotes,
      tokenGatewayUrl: token.raw.gatewayUrl || null,
    };
  }

  if (!mintAccepted) {
    return {
      status: 'mismatch',
      reason: 'Token federation_id is not in recipient accepted mints list.',
      tokenValid: true,
      p2pkValid: true,
      recipientPkMatch: true,
      mintAccepted: false,
      saltVerified,
      decodedAmountGrains,
      claimableGrains,
      notes: validatedNotes,
      tokenGatewayUrl: token.raw.gatewayUrl || null,
    };
  }

  return {
    status: 'verified',
    reason: null,
    tokenValid: true,
    p2pkValid: true,
    recipientPkMatch: true,
    mintAccepted: true,
    saltVerified,
    decodedAmountGrains,
    claimableGrains,
    notes: validatedNotes,
    tokenGatewayUrl: token.raw.gatewayUrl || null,
  };
}

/** Convenience SHA-256 helper exported for server/client usage if needed. */
export function sha256Hex(input: string | Uint8Array): string {
  const bytes = typeof input === 'string' ? TEXT_ENCODER.encode(input) : input;
  return bytesToHex(sha256(bytes));
}

const TEXT_DECODER = new TextDecoder('utf-8', { fatal: false });

/** A Scruple eCash `scashA...` token decoded from a Unicode Variation Selector "peanut" payload. */
export interface DecodedPeanutToken {
  carrier: string;
  token: string;
  amountGrains: number;
  noteCount: number;
  fedId: string;
  gatewayUrl: string | null;
  memo: string | null;
  isP2pkLocked: boolean;
}

function variationSelectorToByte(cp: number): number | null {
  if (cp >= 0xfe00 && cp <= 0xfe0f) return cp - 0xfe00;
  if (cp >= 0xe0100 && cp <= 0xe01ef) return cp - 0xe0100 + 16;
  return null;
}

/**
 * Encode a `scashA...` token as a steganographic Unicode Variation Selector "peanut" attached to
 * a carrier emoji (e.g. `🌾`). Useful for tests and tooling.
 */
export function encodeStegoPeanut(carrier: string, token: string): string {
  const bytes = TEXT_ENCODER.encode(token);
  let out = carrier;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i];
    out += b < 16 ? String.fromCodePoint(0xfe00 + b) : String.fromCodePoint(0xe0100 + (b - 16));
  }
  return out;
}

/**
 * Detect and strictly decode any embedded Scruple eCash `scashA...` peanut tokens hidden inside
 * Unicode Variation Selector runs (e.g. `🌾` followed by U+FE00..U+FE0F / U+E0100..U+E01EF).
 */
export function extractStegoPeanutTokens(text: string): DecodedPeanutToken[] {
  if (!text) return [];
  const results: DecodedPeanutToken[] = [];
  const seenTokens = new Set<string>();
  let carrier = '🌾';
  let bytes: number[] = [];

  const flush = (): void => {
    if (bytes.length < 24) {
      bytes = [];
      return;
    }
    const decoded = TEXT_DECODER.decode(new Uint8Array(bytes)).trim();
    bytes = [];
    const idx = decoded.indexOf('scashA');
    if (idx === -1) return;
    const candidate = decoded.slice(idx).split(/\s+/)[0] ?? '';
    if (!candidate.startsWith('scashA') || seenTokens.has(candidate)) return;
    const inspected = inspectScashToken(candidate);
    if (!inspected.ok) return;
    if (
      isTestnetOrLocalMint({
        fedId: inspected.token.raw.fedId,
        url: inspected.token.raw.gatewayUrl || null,
      })
    ) {
      return;
    }
    seenTokens.add(candidate);
    const total = inspected.token.totalAmountGrains;
    const amountGrains =
      total <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(total) : Number.MAX_SAFE_INTEGER;
    const isP2pkLocked = inspected.token.notes.some((n) => n.lock !== null);
    results.push({
      carrier,
      token: candidate,
      amountGrains,
      noteCount: inspected.token.notes.length,
      fedId: inspected.token.raw.fedId,
      gatewayUrl: inspected.token.raw.gatewayUrl || null,
      memo: inspected.token.raw.memo || null,
      isP2pkLocked,
    });
  };

  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    const b = variationSelectorToByte(cp);
    if (b !== null) {
      bytes.push(b);
    } else {
      if (bytes.length > 0) flush();
      if (!/\s/.test(ch)) {
        carrier = ch;
      }
    }
  }
  if (bytes.length > 0) flush();

  return results;
}

/**
 * Strip long runs (>= 8) of invisible Unicode Variation Selectors (steganographic peanut payloads)
 * while preserving ordinary single-selector emoji modifiers (e.g. `☀️`, `⛏️`).
 */
export function stripVariationSelectorPayloads(text: string): string {
  if (!text) return '';
  let out = '';
  let run = '';
  let runLen = 0;

  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined && variationSelectorToByte(cp) !== null) {
      run += ch;
      runLen += 1;
    } else {
      if (runLen > 0 && runLen < 8) {
        out += run;
      }
      run = '';
      runLen = 0;
      out += ch;
    }
  }
  if (runLen > 0 && runLen < 8) {
    out += run;
  }
  return out;
}

/**
 * Produce a clean, Unicode-safe excerpt (never slicing mid-surrogate-pair and stripping hidden
 * variation selector steganographic payloads).
 */
export function safeExcerpt(text: string, maxChars = 180): string {
  const cleaned = stripVariationSelectorPayloads(text).replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  const cps = Array.from(cleaned);
  if (cps.length <= maxChars) return cleaned;
  return `${cps.slice(0, Math.max(1, maxChars - 1)).join('').trimEnd()}…`;
}
