import { hasProtectedTag, NOSTR_KINDS, type NostrEvent } from '@scruple-talk/shared';

const LOWER_HEX_64_RE = /^[0-9a-f]{64}$/;

export const PROTECTED_TAG_REQUIRED_MESSAGE =
  'blocked: only protected events ("-" tag) are accepted';

export const PROTECTED_AUTHOR_MISMATCH_MESSAGE =
  'restricted: protected event pubkey must match authenticated pubkey';

export const PROTECTED_AUTHOR_NOT_WHITELISTED_MESSAGE =
  'restricted: event author pubkey is not whitelisted';

export const GIFT_WRAP_RECIPIENT_REQUIRED_MESSAGE =
  'invalid: gift wrap must specify a valid recipient p tag';

export const SCRUPLE_TIP_INVALID_MESSAGE =
  'invalid: scruple tip must specify a valid recipient p tag and scash token';

export type Nip70ValidationResult =
  | { ok: true }
  | { ok: false; message: string };

/**
 * Strict NIP-70 protected-event enforcement:
 * 1. Event MUST include an exact `["-"]` tag; otherwise rejected with
 *    `blocked: only protected events ("-" tag) are accepted`.
 * 2. For NIP-59/NIP-17 gift wraps (`kind: 1059`), `event.pubkey` is a one-time
 *    ephemeral keypair, so author-pubkey matching is replaced by verifying:
 *    - At least one valid 64-char lowercase hex `["p", recipientPubkey]` tag is present.
 *    - The connection has at least one authenticated pubkey (and whitelisted if predicate supplied).
 * 3. For all other event kinds:
 *    - `event.pubkey` MUST match an authenticated pubkey on the current connection.
 *    - If an `isAuthorWhitelisted` predicate is provided, `event.pubkey` itself MUST be whitelisted.
 */
export function validateNip70Event(
  event: Pick<NostrEvent, 'pubkey' | 'tags'> & { kind?: number },
  authedPubkeys: ReadonlySet<string> | string,
  isAuthorWhitelisted?: (pubkey: string) => boolean,
): Nip70ValidationResult {
  if (!hasProtectedTag(event)) {
    return {
      ok: false,
      message: PROTECTED_TAG_REQUIRED_MESSAGE,
    };
  }

  if (event.kind === NOSTR_KINDS.GIFT_WRAP || event.kind === NOSTR_KINDS.SCRUPLE_TIP) {
    const hasRecipient = event.tags.some(
      (tag) => tag.length >= 2 && tag[0] === 'p' && LOWER_HEX_64_RE.test(tag[1]),
    );
    if (!hasRecipient) {
      return {
        ok: false,
        message:
          event.kind === NOSTR_KINDS.GIFT_WRAP
            ? GIFT_WRAP_RECIPIENT_REQUIRED_MESSAGE
            : SCRUPLE_TIP_INVALID_MESSAGE,
      };
    }

    if (event.kind === NOSTR_KINDS.SCRUPLE_TIP) {
      const hasScash = event.tags.some(
        (tag) => tag.length >= 2 && tag[0] === 'scash' && tag[1].startsWith('scashA'),
      );
      if (!hasScash) {
        return {
          ok: false,
          message: SCRUPLE_TIP_INVALID_MESSAGE,
        };
      }
    }

    const authedList =
      typeof authedPubkeys === 'string'
        ? authedPubkeys.length > 0
          ? [authedPubkeys]
          : []
        : Array.from(authedPubkeys);

    if (authedList.length === 0) {
      return {
        ok: false,
        message: PROTECTED_AUTHOR_MISMATCH_MESSAGE,
      };
    }

    if (isAuthorWhitelisted && !authedList.some((pk) => isAuthorWhitelisted(pk))) {
      return {
        ok: false,
        message: PROTECTED_AUTHOR_NOT_WHITELISTED_MESSAGE,
      };
    }

    return { ok: true };
  }

  const authorMatches =
    typeof authedPubkeys === 'string'
      ? event.pubkey === authedPubkeys
      : authedPubkeys.has(event.pubkey);

  if (!authorMatches) {
    return {
      ok: false,
      message: PROTECTED_AUTHOR_MISMATCH_MESSAGE,
    };
  }

  if (isAuthorWhitelisted && !isAuthorWhitelisted(event.pubkey)) {
    return {
      ok: false,
      message: PROTECTED_AUTHOR_NOT_WHITELISTED_MESSAGE,
    };
  }

  return { ok: true };
}
