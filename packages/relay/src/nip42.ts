import { randomBytes, timingSafeEqual } from 'node:crypto';
import { getEventHash, verifyEvent } from 'nostr-tools';
import { NOSTR_KINDS, normalizeRelayUrl, type NostrEvent } from '@scruple-talk/shared';

export { normalizeRelayUrl } from '@scruple-talk/shared';

const LOWER_HEX_64_RE = /^[0-9a-f]{64}$/;
const LOWER_HEX_128_RE = /^[0-9a-f]{128}$/;

export const DEFAULT_AUTH_WINDOW_SECONDS = 600;

/**
 * Generate a cryptographically secure 32-byte random NIP-42 challenge
 * encoded as 64 lowercase hex characters.
 */
export function generateAuthChallenge(): string {
  return randomBytes(32).toString('hex');
}

/**
 * Constant-time UTF-8 string comparison using `crypto.timingSafeEqual`.
 */
export function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

/**
 * Validate strict NIP-01 structural shape of a Nostr event object.
 */
export function isValidNostrEventShape(value: unknown): value is NostrEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const ev = value as Record<string, unknown>;
  if (typeof ev.id !== 'string' || !LOWER_HEX_64_RE.test(ev.id)) {
    return false;
  }
  if (typeof ev.pubkey !== 'string' || !LOWER_HEX_64_RE.test(ev.pubkey)) {
    return false;
  }
  if (typeof ev.sig !== 'string' || !LOWER_HEX_128_RE.test(ev.sig)) {
    return false;
  }
  if (typeof ev.created_at !== 'number' || !Number.isSafeInteger(ev.created_at)) {
    return false;
  }
  if (
    typeof ev.kind !== 'number' ||
    !Number.isSafeInteger(ev.kind) ||
    ev.kind < 0 ||
    ev.kind > 65535
  ) {
    return false;
  }
  if (typeof ev.content !== 'string') {
    return false;
  }
  if (!Array.isArray(ev.tags)) {
    return false;
  }
  for (const tag of ev.tags) {
    if (!Array.isArray(tag)) {
      return false;
    }
    for (const entry of tag) {
      if (typeof entry !== 'string') {
        return false;
      }
    }
  }
  return true;
}

/**
 * Verify that a Nostr event's `id` matches its canonical SHA-256 serialization
 * and that `sig` is a valid BIP-340 Schnorr signature over `id` by `pubkey`.
 */
export function verifyEventSignature(event: NostrEvent): boolean {
  try {
    if (getEventHash(event) !== event.id) {
      return false;
    }
    return verifyEvent(event) === true;
  } catch {
    return false;
  }
}

export interface VerifyAuthOptions {
  expectedChallenge: string;
  expectedRelayUrl: string;
  additionalAllowedRelayUrls?: readonly string[];
  authWindowSeconds?: number;
  nowSeconds?: number;
}

export type AuthVerificationResult =
  | {
      ok: true;
      eventId: string;
      pubkey: string;
      event: NostrEvent;
    }
  | {
      ok: false;
      eventId: string;
      reason: string;
    };

function extractCandidateId(value: unknown): string {
  if (value && typeof value === 'object' && typeof (value as { id?: unknown }).id === 'string') {
    return (value as { id: string }).id;
  }
  return '';
}

/**
 * Strictly verify a NIP-42 `kind: 22242` client authentication event:
 * - Valid NIP-01 event shape
 * - `kind === 22242`
 * - `created_at` within `±authWindowSeconds` (default ±600s)
 * - `["challenge", ...]` matches `expectedChallenge` via `timingSafeEqual`
 * - `["relay", ...]` normalizes to `expectedRelayUrl` (or one of `additionalAllowedRelayUrls`)
 * - Valid canonical SHA-256 event `id` and BIP-340 Schnorr signature
 */
export function verifyAuthEvent(
  rawEvent: unknown,
  options: VerifyAuthOptions,
): AuthVerificationResult {
  const candidateId = extractCandidateId(rawEvent);

  if (!isValidNostrEventShape(rawEvent)) {
    return {
      ok: false,
      eventId: candidateId,
      reason: 'invalid: malformed auth event',
    };
  }

  if (rawEvent.kind !== NOSTR_KINDS.AUTH) {
    return {
      ok: false,
      eventId: rawEvent.id,
      reason: 'invalid: auth event must be kind 22242',
    };
  }

  const nowSec = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const windowSec = options.authWindowSeconds ?? DEFAULT_AUTH_WINDOW_SECONDS;
  if (Math.abs(nowSec - rawEvent.created_at) > windowSec) {
    return {
      ok: false,
      eventId: rawEvent.id,
      reason: `invalid: auth event created_at outside ±${windowSec}s window`,
    };
  }

  const challengeMatched = rawEvent.tags.some(
    (tag) =>
      tag.length >= 2 &&
      tag[0] === 'challenge' &&
      timingSafeStringEqual(tag[1], options.expectedChallenge),
  );
  if (!challengeMatched) {
    return {
      ok: false,
      eventId: rawEvent.id,
      reason: 'invalid: challenge tag missing or does not match connection challenge',
    };
  }

  const allowedRelayUrls = new Set<string>();
  const primaryNormalized = normalizeRelayUrl(options.expectedRelayUrl);
  if (primaryNormalized) {
    allowedRelayUrls.add(primaryNormalized);
  }
  if (options.additionalAllowedRelayUrls) {
    for (const extra of options.additionalAllowedRelayUrls) {
      const normalized = normalizeRelayUrl(extra);
      if (normalized) {
        allowedRelayUrls.add(normalized);
      }
    }
  }

  const relayMatched = rawEvent.tags.some((tag) => {
    if (tag.length < 2 || tag[0] !== 'relay') {
      return false;
    }
    const normalizedTagUrl = normalizeRelayUrl(tag[1]);
    return normalizedTagUrl !== null && allowedRelayUrls.has(normalizedTagUrl);
  });
  if (!relayMatched) {
    return {
      ok: false,
      eventId: rawEvent.id,
      reason: 'invalid: relay tag missing or does not match relay URL',
    };
  }

  if (!verifyEventSignature(rawEvent)) {
    return {
      ok: false,
      eventId: rawEvent.id,
      reason: 'invalid: bad event id or signature',
    };
  }

  return {
    ok: true,
    eventId: rawEvent.id,
    pubkey: rawEvent.pubkey,
    event: rawEvent,
  };
}
