import { hasProtectedTag, type NostrEvent } from '@scruple-talk/shared';

export const PROTECTED_TAG_REQUIRED_MESSAGE =
  'blocked: only protected events ("-" tag) are accepted';

export const PROTECTED_AUTHOR_MISMATCH_MESSAGE =
  'restricted: protected event pubkey must match authenticated pubkey';

export const PROTECTED_AUTHOR_NOT_WHITELISTED_MESSAGE =
  'restricted: event author pubkey is not whitelisted';

export type Nip70ValidationResult =
  | { ok: true }
  | { ok: false; message: string };

/**
 * Strict NIP-70 protected-event enforcement:
 * 1. Event MUST include an exact `["-"]` tag; otherwise rejected with
 *    `blocked: only protected events ("-" tag) are accepted`.
 * 2. Event author `event.pubkey` MUST match an authenticated pubkey on the
 *    current connection (preventing publishing events authored by another pubkey).
 * 3. If an `isAuthorWhitelisted` predicate is provided, `event.pubkey` itself
 *    MUST be whitelisted.
 */
export function validateNip70Event(
  event: Pick<NostrEvent, 'pubkey' | 'tags'>,
  authedPubkeys: ReadonlySet<string> | string,
  isAuthorWhitelisted?: (pubkey: string) => boolean,
): Nip70ValidationResult {
  if (!hasProtectedTag(event)) {
    return {
      ok: false,
      message: PROTECTED_TAG_REQUIRED_MESSAGE,
    };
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
