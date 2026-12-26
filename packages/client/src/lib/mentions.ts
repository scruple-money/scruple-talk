import {
  normalizePubkey,
  pubkeyToNpub,
  truncateNpub,
  type UserProfile,
} from '@scruple-talk/shared';
import { getDisplayName } from './profile-pool';

/** Tracks an inserted `@DisplayName` span in the composer text mapped to its hex pubkey. */
export interface TrackedMention {
  start: number;
  end: number;
  pubkey: string;
}

export interface MentionTrigger {
  /** Index of the `@` character in the compose text. */
  startIndex: number;
  /** Characters typed after `@` up to the cursor (may be empty right after typing `@`). */
  query: string;
}

export interface MentionCandidate {
  pubkey: string;
  npub: string;
  displayName: string;
  handle?: string;
  nip05?: string;
  profile: UserProfile | null;
  postCount: number;
  isThreadParticipant: boolean;
}

/**
 * Detect whether the cursor is currently inside an active `@query` mention trigger.
 * Requires `@` to be at position 0 or preceded by whitespace or opening punctuation (`(`, `[`, `>`).
 */
export function detectMentionTrigger(text: string, cursorPos: number): MentionTrigger | null {
  if (!text || cursorPos <= 0 || cursorPos > text.length) return null;
  let atIndex = -1;
  for (let i = cursorPos - 1; i >= 0; i -= 1) {
    const ch = text[i];
    if (ch === '@') {
      if (i === 0 || /[\s([\]{}>]/.test(text[i - 1])) {
        atIndex = i;
      }
      break;
    }
    if (/\s/.test(ch)) {
      break;
    }
  }
  if (atIndex === -1) return null;
  return {
    startIndex: atIndex,
    query: text.slice(atIndex + 1, cursorPos),
  };
}

/**
 * Compute minimal edit delta `(editStart, oldEnd, newEnd)` between `oldText` and `newText`.
 */
function diffRange(oldText: string, newText: string): [number, number, number] {
  if (oldText === newText) return [-1, -1, -1];
  const maxPrefix = Math.min(oldText.length, newText.length);
  let prefix = 0;
  while (prefix < maxPrefix && oldText[prefix] === newText[prefix]) prefix += 1;

  let suffix = 0;
  const maxSuffix = Math.min(oldText.length - prefix, newText.length - prefix);
  while (
    suffix < maxSuffix &&
    oldText[oldText.length - 1 - suffix] === newText[newText.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  return [prefix, oldText.length - suffix, newText.length - suffix];
}

/**
 * Shift tracked mention ranges when the user edits text, dropping any mention
 * whose span was edited directly.
 */
export function shiftTrackedMentions(
  oldText: string,
  newText: string,
  mentions: readonly TrackedMention[],
): TrackedMention[] {
  if (mentions.length === 0 || oldText === newText) return [...mentions];
  const [editStart, oldEnd, newEnd] = diffRange(oldText, newText);
  if (editStart < 0) return [...mentions];
  const delta = newEnd - oldEnd;
  const next: TrackedMention[] = [];
  for (const m of mentions) {
    if (oldEnd <= m.start) {
      next.push({ start: m.start + delta, end: m.end + delta, pubkey: m.pubkey });
    } else if (editStart >= m.end) {
      next.push(m);
    }
    // Else: edit overlapped the mention token — drop so it becomes plain text
  }
  return next;
}

/**
 * Format a candidate's display label as a single `@Token` without whitespace
 * so mention detection never re-triggers inside a space-separated name.
 */
export function sanitizeMentionToken(displayName: string, pubkey: string): string {
  const cleaned = displayName.trim().replace(/^@+/, '').replace(/\s+/g, '_');
  if (cleaned.length > 0) return cleaned;
  return truncateNpub(pubkey, 8, 4);
}

/**
 * Replace `[triggerStart, cursorPos)` with `@DisplayName ` and record the tracked mention span.
 */
export function insertTrackedMention(
  text: string,
  cursorPos: number,
  triggerStart: number,
  candidate: MentionCandidate,
  mentions: readonly TrackedMention[],
): { nextText: string; nextCursor: number; nextMentions: TrackedMention[] } {
  const safeStart = Math.max(0, Math.min(triggerStart, text.length));
  const safeCursor = Math.max(safeStart, Math.min(cursorPos, text.length));
  const token = `@${sanitizeMentionToken(candidate.displayName, candidate.pubkey)}`;
  const before = text.slice(0, safeStart);
  const after = text.slice(safeCursor);
  const needsSpace = after.length === 0 || !/^\s/.test(after);
  const inserted = needsSpace ? `${token} ` : token;
  const nextText = `${before}${inserted}${after}`;
  const nextCursor = before.length + inserted.length;

  const replacedLen = safeCursor - safeStart;
  const delta = inserted.length - replacedLen;
  const shifted: TrackedMention[] = [];
  for (const m of mentions) {
    if (m.end <= safeStart) {
      shifted.push(m);
    } else if (m.start >= safeCursor) {
      shifted.push({ start: m.start + delta, end: m.end + delta, pubkey: m.pubkey });
    }
  }
  shifted.push({
    start: before.length,
    end: before.length + token.length,
    pubkey: candidate.pubkey,
  });

  return { nextText, nextCursor, nextMentions: shifted };
}

/**
 * Splice tracked `@Name` spans into canonical NIP-27 `nostr:npub1...` URIs
 * suitable for Markdown preview and Nostr event publishing.
 */
export function materializeTrackedMentions(
  text: string,
  mentions: readonly TrackedMention[],
): string {
  if (mentions.length === 0) return text;
  const valid = mentions
    .filter((m) => m.start >= 0 && m.end >= m.start && m.end <= text.length)
    .sort((a, b) => b.start - a.start);
  let out = text;
  for (const m of valid) {
    try {
      const uri = `nostr:${pubkeyToNpub(m.pubkey)}`;
      out = `${out.slice(0, m.start)}${uri}${out.slice(m.end)}`;
    } catch {
      // Skip invalid pubkey defensively
    }
  }
  return out;
}

export interface RankMentionCandidatesInput {
  query: string;
  memberPubkeys: Iterable<string>;
  getProfile: (pubkey: string) => UserProfile | null;
  postCountByAuthor?: ReadonlyMap<string, number>;
  priorityPubkeys?: ReadonlySet<string>;
  excludePubkey?: string | null;
  limit?: number;
}

/**
 * Filter and rank forum members for the `@` mention popout.
 * Ranks thread participants first, then prefix matches on name/displayName,
 * then substring matches (including nip05/npub), breaking ties by forum post count.
 */
export function rankMentionCandidates({
  query,
  memberPubkeys,
  getProfile,
  postCountByAuthor,
  priorityPubkeys,
  excludePubkey,
  limit = 8,
}: RankMentionCandidatesInput): MentionCandidate[] {
  const cleanQuery = query.trim().toLowerCase();
  const excluded = excludePubkey ? normalizePubkey(excludePubkey) : null;

  const uniquePubkeys = new Set<string>();
  if (priorityPubkeys) {
    for (const raw of priorityPubkeys) {
      const pk = normalizePubkey(raw);
      if (pk && pk !== excluded) uniquePubkeys.add(pk);
    }
  }
  for (const raw of memberPubkeys) {
    const pk = normalizePubkey(raw);
    if (pk && pk !== excluded) uniquePubkeys.add(pk);
  }

  interface ScoredCandidate {
    candidate: MentionCandidate;
    matchTier: number; // 0 = exact/prefix name, 1 = prefix nip05/npub, 2 = substring, 3 = empty query
  }

  const scored: ScoredCandidate[] = [];

  for (const pk of uniquePubkeys) {
    const profile = getProfile(pk);
    let npub: string;
    try {
      npub = pubkeyToNpub(pk);
    } catch {
      npub = pk;
    }
    const displayName = getDisplayName(pk, profile);
    const handle = profile?.name?.trim() || undefined;
    const nip05 = profile?.nip05?.trim() || undefined;
    const postCount = postCountByAuthor?.get(pk) ?? 0;
    const isThreadParticipant = priorityPubkeys?.has(pk) ?? false;

    let matchTier = 3;
    if (cleanQuery.length > 0) {
      const dnLower = displayName.toLowerCase();
      const handleLower = handle?.toLowerCase() ?? '';
      const nip05Lower = nip05?.toLowerCase() ?? '';
      const npubLower = npub.toLowerCase();

      if (dnLower.startsWith(cleanQuery) || handleLower.startsWith(cleanQuery)) {
        matchTier = 0;
      } else if (
        nip05Lower.startsWith(cleanQuery) ||
        npubLower.startsWith(cleanQuery) ||
        pk.startsWith(cleanQuery)
      ) {
        matchTier = 1;
      } else if (
        dnLower.includes(cleanQuery) ||
        handleLower.includes(cleanQuery) ||
        nip05Lower.includes(cleanQuery) ||
        npubLower.includes(cleanQuery)
      ) {
        matchTier = 2;
      } else {
        continue;
      }
    }

    scored.push({
      candidate: {
        pubkey: pk,
        npub,
        displayName,
        handle,
        nip05,
        profile,
        postCount,
        isThreadParticipant,
      },
      matchTier,
    });
  }

  scored.sort((a, b) => {
    if (a.matchTier !== b.matchTier) return a.matchTier - b.matchTier;
    if (a.candidate.isThreadParticipant !== b.candidate.isThreadParticipant) {
      return a.candidate.isThreadParticipant ? -1 : 1;
    }
    if (a.candidate.postCount !== b.candidate.postCount) {
      return b.candidate.postCount - a.candidate.postCount;
    }
    return a.candidate.displayName.localeCompare(b.candidate.displayName);
  });

  return scored.slice(0, limit).map((s) => s.candidate);
}
