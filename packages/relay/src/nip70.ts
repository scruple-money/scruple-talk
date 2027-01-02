import {
  hasProtectedTag,
  isNip29ChatroomEvent,
  NOSTR_KINDS,
  parseScashToken,
  type NostrEvent,
} from '@scruple-talk/shared';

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

export interface ValidateNip70Options {
  /**
   * When `true`, skip the mandatory NIP-70 `["-"]` tag check (e.g. NIP-09
   * deletions targeting NIP-29 chatroom events). NIP-42 authenticated pubkey
   * matching and whitelist enforcement STILL apply.
   */
  allowUnprotected?: boolean;
}

/**
 * Returns `true` for NIP-29 chatroom events whose single-relay scope is already
 * implied by the NIP-29 spec (`9`, `9000`–`9009`, `9021`, `9022`, `39000`–`39003`,
 * and `kind: 7` reactions carrying an `h` tag), so the NIP-70 `["-"]` tag is optional.
 */
export function isNip70ProtectedTagOptional(
  event: Pick<NostrEvent, 'tags'> & { kind?: number },
): boolean {
  if (typeof event.kind !== 'number') return false;
  return isNip29ChatroomEvent({ kind: event.kind, tags: event.tags });
}

/**
 * Strict NIP-70 protected-event enforcement:
 * 1. Event MUST include an exact `["-"]` tag — EXCEPT for NIP-29 chatroom events
 *    (whose single-relay confinement is implied by the NIP-29 spec) or when
 *    `options.allowUnprotected` is explicitly set (e.g. chatroom-scoped `kind: 5`
 *    deletions); otherwise rejected with `blocked: only protected events ("-" tag) are accepted`.
 * 2. For NIP-59/NIP-17 gift wraps (`kind: 1059`), `event.pubkey` is a one-time
 *    ephemeral keypair, so author-pubkey matching is replaced by verifying:
 *    - At least one valid 64-char lowercase hex `["p", recipientPubkey]` tag is present.
 *    - The connection has at least one authenticated pubkey (and whitelisted if predicate supplied).
 * 3. For Scruple Tips (`kind: 9322`), both authored tips (signed by the authenticated
 *    whitelisted member) and anonymous tips (signed by a fresh non-whitelisted ephemeral
 *    keypair from an authenticated whitelisted connection) are permitted, subject to:
 *    - At least one valid 64-char lowercase hex `["p", recipientPubkey]` tag.
 *    - At least one `["scash", token]` tag that passes strict SIP-0002 `parseScashToken` decoding.
 *    - Author-impersonation guard: if `event.pubkey` does not match an authenticated pubkey
 *      on the connection, `event.pubkey` MUST NOT belong to another whitelisted member.
 * 4. For all other event kinds (including NIP-29 chatroom events):
 *    - `event.pubkey` MUST match an authenticated pubkey on the current connection.
 *    - If an `isAuthorWhitelisted` predicate is provided, `event.pubkey` itself MUST be whitelisted.
 */
export function validateNip70Event(
  event: Pick<NostrEvent, 'pubkey' | 'tags'> & { kind?: number },
  authedPubkeys: ReadonlySet<string> | string,
  isAuthorWhitelisted?: (pubkey: string) => boolean,
  options?: ValidateNip70Options,
): Nip70ValidationResult {
  const requireProtectedTag =
    !options?.allowUnprotected && !isNip70ProtectedTagOptional(event);
  if (requireProtectedTag && !hasProtectedTag(event)) {
    return {
      ok: false,
      message: PROTECTED_TAG_REQUIRED_MESSAGE,
    };
  }

  const authedSet =
    typeof authedPubkeys === 'string'
      ? authedPubkeys.length > 0
        ? new Set([authedPubkeys])
        : new Set<string>()
      : authedPubkeys;

  if (event.kind === NOSTR_KINDS.GIFT_WRAP) {
    const hasRecipient = event.tags.some(
      (tag) => tag.length >= 2 && tag[0] === 'p' && LOWER_HEX_64_RE.test(tag[1]),
    );
    if (!hasRecipient) {
      return {
        ok: false,
        message: GIFT_WRAP_RECIPIENT_REQUIRED_MESSAGE,
      };
    }

    if (authedSet.size === 0) {
      return {
        ok: false,
        message: PROTECTED_AUTHOR_MISMATCH_MESSAGE,
      };
    }

    if (isAuthorWhitelisted && !Array.from(authedSet).some((pk) => isAuthorWhitelisted(pk))) {
      return {
        ok: false,
        message: PROTECTED_AUTHOR_NOT_WHITELISTED_MESSAGE,
      };
    }

    return { ok: true };
  }

  if (event.kind === NOSTR_KINDS.SCRUPLE_TIP) {
    const hasRecipient = event.tags.some(
      (tag) => tag.length >= 2 && tag[0] === 'p' && LOWER_HEX_64_RE.test(tag[1]),
    );
    const hasValidScash = event.tags.some(
      (tag) => tag.length >= 2 && tag[0] === 'scash' && parseScashToken(tag[1]).ok,
    );
    if (!hasRecipient || !hasValidScash) {
      return {
        ok: false,
        message: SCRUPLE_TIP_INVALID_MESSAGE,
      };
    }

    if (authedSet.size === 0) {
      return {
        ok: false,
        message: PROTECTED_AUTHOR_MISMATCH_MESSAGE,
      };
    }

    const authorMatches = authedSet.has(event.pubkey);
    if (authorMatches) {
      if (isAuthorWhitelisted && !isAuthorWhitelisted(event.pubkey)) {
        return {
          ok: false,
          message: PROTECTED_AUTHOR_NOT_WHITELISTED_MESSAGE,
        };
      }
      return { ok: true };
    }

    // Anonymous ephemeral tip: connection must be authenticated as a whitelisted member,
    // and the event pubkey must NOT impersonate/republish another whitelisted member.
    if (isAuthorWhitelisted) {
      if (!Array.from(authedSet).some((pk) => isAuthorWhitelisted(pk))) {
        return {
          ok: false,
          message: PROTECTED_AUTHOR_NOT_WHITELISTED_MESSAGE,
        };
      }
      if (isAuthorWhitelisted(event.pubkey)) {
        return {
          ok: false,
          message: PROTECTED_AUTHOR_MISMATCH_MESSAGE,
        };
      }
    }

    return { ok: true };
  }

  const authorMatches = authedSet.has(event.pubkey);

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
