import { nip19 } from 'nostr-tools';
import { isSafeHttpLink } from './content';

export type ProfileAboutToken =
  | { type: 'text'; text: string }
  | { type: 'url'; raw: string; href: string; label: string }
  | { type: 'nostr_profile'; raw: string; pubkey: string; bech32: string };

export const DEFAULT_PROFILE_ABOUT_MAX_CHARS = 280;
export const DEFAULT_PROFILE_ABOUT_MAX_LINES = 4;

/** Approximate visible character budget consumed by a rendered `@displayName` chip. */
const NOSTR_MENTION_DISPLAY_WEIGHT = 18;

const HEX_64_RE = /^[0-9a-f]{64}$/i;

// Match NIP-21 nostr:npub1 / nostr:nprofile1 URIs, http(s) URLs, or bare www. URLs.
const ABOUT_TOKEN_SOURCE =
  '(nostr:(?:npub1|nprofile1)[023456789acdefghjklmnpqrstuvwxyz]+)|(https?:\\/\\/[^\\s<>"]+)|(www\\.[^\\s<>"]+)';

function stripUrlTrailingPunctuation(rawUrl: string): { clean: string; trailing: string } {
  let clean = rawUrl;
  let trailing = '';

  while (clean.length > 0) {
    const last = clean[clean.length - 1];
    if (
      last === '.' ||
      last === ',' ||
      last === ';' ||
      last === ':' ||
      last === '!' ||
      last === '?' ||
      last === "'" ||
      last === '"'
    ) {
      clean = clean.slice(0, -1);
      trailing = last + trailing;
    } else if (last === ')') {
      const opens = (clean.match(/\(/g) ?? []).length;
      const closes = (clean.match(/\)/g) ?? []).length;
      if (closes > opens) {
        clean = clean.slice(0, -1);
        trailing = last + trailing;
      } else {
        break;
      }
    } else if (last === ']') {
      const opens = (clean.match(/\[/g) ?? []).length;
      const closes = (clean.match(/\]/g) ?? []).length;
      if (closes > opens) {
        clean = clean.slice(0, -1);
        trailing = last + trailing;
      } else {
        break;
      }
    } else {
      break;
    }
  }

  return { clean, trailing };
}

function decodeNostrProfileToken(raw: string): ProfileAboutToken | null {
  const bech32 = raw.replace(/^nostr:/i, '');
  try {
    const decoded = nip19.decode(bech32.toLowerCase());
    if (decoded.type === 'npub' && HEX_64_RE.test(decoded.data)) {
      return {
        type: 'nostr_profile',
        raw,
        pubkey: decoded.data.toLowerCase(),
        bech32: bech32.toLowerCase(),
      };
    }
    if (decoded.type === 'nprofile' && HEX_64_RE.test(decoded.data.pubkey)) {
      return {
        type: 'nostr_profile',
        raw,
        pubkey: decoded.data.pubkey.toLowerCase(),
        bech32: bech32.toLowerCase(),
      };
    }
    return null;
  } catch {
    return null;
  }
}

function pushTextToken(tokens: ProfileAboutToken[], text: string): void {
  if (!text) return;
  const prev = tokens[tokens.length - 1];
  if (prev && prev.type === 'text') {
    prev.text += text;
  } else {
    tokens.push({ type: 'text', text });
  }
}

/**
 * Parse a Nostr profile `about` string into safe plain-text, URL, and
 * `nostr:npub1…` / `nostr:nprofile1…` profile reference tokens.
 */
export function parseProfileAbout(raw: string): ProfileAboutToken[] {
  const normalized = raw.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return [];

  const tokens: ProfileAboutToken[] = [];
  const tokenRe = new RegExp(ABOUT_TOKEN_SOURCE, 'gi');
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(normalized)) !== null) {
    if (match.index > lastIndex) {
      pushTextToken(tokens, normalized.slice(lastIndex, match.index));
    }

    if (match[1]) {
      const entity = decodeNostrProfileToken(match[1]);
      if (entity) {
        tokens.push(entity);
      } else {
        pushTextToken(tokens, match[1]);
      }
    } else if (match[2]) {
      const { clean, trailing } = stripUrlTrailingPunctuation(match[2]);
      if (isSafeHttpLink(clean)) {
        tokens.push({ type: 'url', raw: clean, href: clean, label: clean });
      } else {
        pushTextToken(tokens, clean);
      }
      if (trailing) {
        pushTextToken(tokens, trailing);
      }
    } else if (match[3]) {
      // Only linkify bare `www.` domains when not preceded by email/path/word chars.
      const prevChar = match.index > 0 ? normalized[match.index - 1] : '';
      const validBoundary = !prevChar || !/[\w@./-]/.test(prevChar);
      const { clean, trailing } = stripUrlTrailingPunctuation(match[3]);
      const candidateHref = `https://${clean}`;
      const hasDotAfterWww = /^www\.[^.\s]+\.[^.\s]+/i.test(clean);
      if (validBoundary && hasDotAfterWww && isSafeHttpLink(candidateHref)) {
        tokens.push({ type: 'url', raw: clean, href: candidateHref, label: clean });
      } else {
        pushTextToken(tokens, clean);
      }
      if (trailing) {
        pushTextToken(tokens, trailing);
      }
    }

    lastIndex = tokenRe.lastIndex;
  }

  if (lastIndex < normalized.length) {
    pushTextToken(tokens, normalized.slice(lastIndex));
  }

  return tokens;
}

/** Extract unique hex pubkeys referenced via `nostr:npub1…` / `nostr:nprofile1…`. */
export function extractProfileAboutPubkeys(tokens: readonly ProfileAboutToken[]): string[] {
  const pubkeys = new Set<string>();
  for (const token of tokens) {
    if (token.type === 'nostr_profile') {
      pubkeys.add(token.pubkey);
    }
  }
  return Array.from(pubkeys);
}

function hasVisibleContentAfter(
  tokens: readonly ProfileAboutToken[],
  startIndex: number,
  remainingTextInCurrent = '',
): boolean {
  if (remainingTextInCurrent.trim().length > 0) return true;
  for (let i = startIndex; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type !== 'text' || t.text.trim().length > 0) {
      return true;
    }
  }
  return false;
}

function trimTrailingWhitespaceTokens(tokens: ProfileAboutToken[]): void {
  while (tokens.length > 0) {
    const last = tokens[tokens.length - 1];
    if (last.type !== 'text') break;
    const trimmed = last.text.replace(/\s+$/, '');
    if (trimmed.length === 0) {
      tokens.pop();
    } else {
      last.text = trimmed;
      break;
    }
  }
}

export interface TruncateProfileAboutOptions {
  maxChars?: number;
  maxLines?: number;
}

export interface TruncatedProfileAboutResult {
  tokens: ProfileAboutToken[];
  truncated: boolean;
}

/**
 * Truncate parsed profile-about tokens cleanly at word, line, and token boundaries
 * without splitting URLs or `nostr:` profile references mid-token.
 */
export function truncateProfileAboutTokens(
  tokens: readonly ProfileAboutToken[],
  options: TruncateProfileAboutOptions = {},
): TruncatedProfileAboutResult {
  const maxChars = options.maxChars ?? DEFAULT_PROFILE_ABOUT_MAX_CHARS;
  const maxLines = options.maxLines ?? DEFAULT_PROFILE_ABOUT_MAX_LINES;

  if (tokens.length === 0) {
    return { tokens: [], truncated: false };
  }

  const out: ProfileAboutToken[] = [];
  let usedChars = 0;
  let lineCount = 1;
  let truncated = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];

    if (token.type === 'text') {
      const lines = token.text.split('\n');
      let emittedText = '';
      let stopped = false;

      for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
        if (lineIdx > 0) {
          if (lineCount >= maxLines) {
            const restOfToken = lines.slice(lineIdx).join('\n');
            if (hasVisibleContentAfter(tokens, i + 1, restOfToken)) {
              truncated = true;
            }
            stopped = true;
            break;
          }
          lineCount += 1;
          emittedText += '\n';
        }

        const seg = lines[lineIdx];
        if (usedChars + seg.length <= maxChars) {
          emittedText += seg;
          usedChars += seg.length;
        } else {
          const remaining = Math.max(0, maxChars - usedChars);
          const rawSlice = seg.slice(0, remaining);
          const restAfterSlice =
            seg.slice(remaining) +
            (lineIdx + 1 < lines.length ? `\n${lines.slice(lineIdx + 1).join('\n')}` : '');

          let cut = rawSlice;
          const nextChar = seg[remaining] ?? '';
          const splitMidWord =
            remaining > 0 &&
            nextChar.length > 0 &&
            !/\s/.test(nextChar) &&
            !/\s$/.test(rawSlice);
          if (splitMidWord) {
            const lastSpace = rawSlice.search(/\s+\S*$/);
            if (lastSpace >= 0 && (usedChars > 0 || lastSpace >= Math.floor(remaining / 2))) {
              cut = rawSlice.slice(0, lastSpace);
            }
          }

          emittedText += cut;
          usedChars += cut.length;
          if (hasVisibleContentAfter(tokens, i + 1, restAfterSlice) || cut.length < rawSlice.length) {
            truncated = true;
          }
          stopped = true;
          break;
        }
      }

      if (emittedText) {
        pushTextToken(out, emittedText);
      }
      if (stopped) {
        break;
      }
    } else if (token.type === 'url') {
      const weight = token.label.length;
      if (usedChars + weight <= maxChars) {
        out.push(token);
        usedChars += weight;
      } else if (usedChars === 0) {
        // First token is itself a single oversized URL: keep href intact, cap displayed label.
        out.push({
          ...token,
          label: token.label.slice(0, maxChars),
        });
        truncated = true;
        break;
      } else {
        truncated = true;
        break;
      }
    } else if (token.type === 'nostr_profile') {
      const weight = NOSTR_MENTION_DISPLAY_WEIGHT;
      if (usedChars === 0 || usedChars + weight <= maxChars) {
        out.push(token);
        usedChars += weight;
      } else {
        truncated = true;
        break;
      }
    }
  }

  if (truncated) {
    trimTrailingWhitespaceTokens(out);
  }

  return { tokens: out, truncated };
}
