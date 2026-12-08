import { nip19 } from 'nostr-tools';

export type InlineNode =
  | { type: 'text'; text: string }
  | { type: 'bold'; children: InlineNode[] }
  | { type: 'italic'; children: InlineNode[] }
  | { type: 'strike'; children: InlineNode[] }
  | { type: 'code'; code: string }
  | { type: 'link'; url: string; label: string }
  | { type: 'image'; url: string; alt: string }
  | {
      type: 'nostr_profile';
      raw: string;
      pubkey: string;
      bech32: string;
    }
  | {
      type: 'nostr_event';
      raw: string;
      eventId: string;
      bech32: string;
    };

export type ContentBlock =
  | { type: 'heading'; level: 3 | 4; children: InlineNode[] }
  | { type: 'paragraph'; children: InlineNode[] }
  | { type: 'codeblock'; lang: string; code: string }
  | { type: 'blockquote'; blocks: ContentBlock[] }
  | { type: 'list'; ordered: boolean; items: InlineNode[][] }
  | { type: 'image'; url: string; alt: string };

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|avif)$/i;

export function isSafeHttpLink(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function isImageUrl(raw: string): boolean {
  if (!isSafeHttpLink(raw)) return false;
  try {
    const parsed = new URL(raw.trim());
    return IMAGE_EXT_RE.test(parsed.pathname);
  } catch {
    return false;
  }
}

function stripTrailingPunctuation(url: string): { clean: string; trailing: string } {
  let clean = url;
  let trailing = '';
  while (clean.length > 0) {
    const last = clean[clean.length - 1];
    if (last === '.' || last === ',' || last === ';' || last === ':' || last === '!' || last === '?') {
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
    } else {
      break;
    }
  }
  return { clean, trailing };
}

function decodeNostrEntity(raw: string): InlineNode | null {
  const bech32 = raw.replace(/^nostr:/i, '');
  try {
    const decoded = nip19.decode(bech32);
    if (decoded.type === 'npub') {
      return { type: 'nostr_profile', raw, pubkey: decoded.data, bech32 };
    }
    if (decoded.type === 'nprofile') {
      return { type: 'nostr_profile', raw, pubkey: decoded.data.pubkey, bech32 };
    }
    if (decoded.type === 'note') {
      return { type: 'nostr_event', raw, eventId: decoded.data, bech32 };
    }
    if (decoded.type === 'nevent') {
      return { type: 'nostr_event', raw, eventId: decoded.data.id, bech32 };
    }
    return null;
  } catch {
    return null;
  }
}

// Combined inline tokenizer: inline code, markdown images, markdown links, nostr: URIs, raw http(s) URLs, bold, strike, italic
const INLINE_TOKEN_SOURCE =
  '(`[^`\\n]+`)|(!\\[([^\\]]*)\\]\\(([^)\\n]+)\\))|(\\[([^\\]]+)\\]\\(([^)\\n]+)\\))|(nostr:(?:npub1|nprofile1|note1|nevent1)[023456789acdefghjklmnpqrstuvwxyz]+)|(https?:\\/\\/[^\\s<>"]+)|(\\*\\*([^*\\n]+)\\*\\*)|(~~([^~\\n]+)~~)|(\\*([^*\\n]+)\\*)';

export function parseInline(text: string): InlineNode[] {
  if (!text) return [];
  const nodes: InlineNode[] = [];
  const tokenRe = new RegExp(INLINE_TOKEN_SOURCE, 'gi');
  let lastIndex = 0;

  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push({ type: 'text', text: text.slice(lastIndex, match.index) });
    }

    if (match[1]) {
      // `inline code`
      nodes.push({ type: 'code', code: match[1].slice(1, -1) });
    } else if (match[2]) {
      // ![alt](url)
      const alt = match[3] ?? '';
      const url = (match[4] ?? '').trim();
      if (isSafeHttpLink(url)) {
        nodes.push({ type: 'image', url, alt });
      } else {
        nodes.push({ type: 'text', text: alt });
      }
    } else if (match[5]) {
      // [label](url)
      const label = match[6] ?? '';
      const url = (match[7] ?? '').trim();
      if (isSafeHttpLink(url)) {
        if (isImageUrl(url) && label === url) {
          nodes.push({ type: 'image', url, alt: '' });
        } else {
          nodes.push({ type: 'link', url, label });
        }
      } else {
        // Unsafe scheme (e.g. javascript:, data:) -> render inert label text only
        nodes.push({ type: 'text', text: label });
      }
    } else if (match[8]) {
      // nostr:...
      const raw = match[8];
      const entity = decodeNostrEntity(raw);
      if (entity) {
        nodes.push(entity);
      } else {
        nodes.push({ type: 'text', text: raw });
      }
    } else if (match[9]) {
      // Raw http(s) URL
      const { clean, trailing } = stripTrailingPunctuation(match[9]);
      if (isImageUrl(clean)) {
        nodes.push({ type: 'image', url: clean, alt: '' });
      } else if (isSafeHttpLink(clean)) {
        nodes.push({ type: 'link', url: clean, label: clean });
      } else {
        nodes.push({ type: 'text', text: clean });
      }
      if (trailing) {
        nodes.push({ type: 'text', text: trailing });
      }
    } else if (match[10]) {
      // **bold**
      nodes.push({ type: 'bold', children: parseInline(match[11] ?? '') });
    } else if (match[12]) {
      // ~~strike~~
      nodes.push({ type: 'strike', children: parseInline(match[13] ?? '') });
    } else if (match[14]) {
      // *italic*
      nodes.push({ type: 'italic', children: parseInline(match[15] ?? '') });
    }

    lastIndex = tokenRe.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push({ type: 'text', text: text.slice(lastIndex) });
  }

  return nodes;
}

/**
 * Safely parses user-authored Markdown + Nostr content into a pure AST.
 * Produces zero raw HTML; every string is rendered via React text nodes.
 */
export function parseContent(rawContent: string): ContentBlock[] {
  const normalized = rawContent.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const blocks: ContentBlock[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    // Skip empty lines
    if (line.trim() === '') {
      i += 1;
      continue;
    }

    // Fenced code block ```lang
    const fenceMatch = line.match(/^```([a-zA-Z0-9_+-]*)\s*$/);
    if (fenceMatch) {
      const lang = fenceMatch[1] ?? '';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length && /^```\s*$/.test(lines[i])) {
        i += 1;
      }
      blocks.push({ type: 'codeblock', lang, code: codeLines.join('\n') });
      continue;
    }

    // Headings (#, ##, ###)
    const headingMatch = line.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      const level: 3 | 4 = headingMatch[1].length <= 2 ? 3 : 4;
      blocks.push({ type: 'heading', level, children: parseInline(headingMatch[2].trim()) });
      i += 1;
      continue;
    }

    // Blockquote (> ...)
    if (/^>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push({ type: 'blockquote', blocks: parseContent(quoteLines.join('\n')) });
      continue;
    }

    // Unordered list (- or * )
    if (/^[-*]\s+/.test(line)) {
      const items: InlineNode[][] = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i])) {
        items.push(parseInline(lines[i].replace(/^[-*]\s+/, '')));
        i += 1;
      }
      blocks.push({ type: 'list', ordered: false, items });
      continue;
    }

    // Ordered list (1. )
    if (/^\d+\.\s+/.test(line)) {
      const items: InlineNode[][] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i])) {
        items.push(parseInline(lines[i].replace(/^\d+\.\s+/, '')));
        i += 1;
      }
      blocks.push({ type: 'list', ordered: true, items });
      continue;
    }

    // Standalone image URL or markdown image on its own line
    const trimmed = line.trim();
    if (isImageUrl(trimmed)) {
      blocks.push({ type: 'image', url: trimmed, alt: '' });
      i += 1;
      continue;
    }
    const mdImgOnly = trimmed.match(/^!\[([^\]]*)\]\(([^)\s]+)\)$/);
    if (mdImgOnly && isSafeHttpLink(mdImgOnly[2])) {
      blocks.push({ type: 'image', url: mdImgOnly[2], alt: mdImgOnly[1] });
      i += 1;
      continue;
    }

    // Paragraph: collect contiguous normal lines
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^```/.test(lines[i]) &&
      !/^#{1,3}\s+/.test(lines[i]) &&
      !/^>\s?/.test(lines[i]) &&
      !/^[-*]\s+/.test(lines[i]) &&
      !/^\d+\.\s+/.test(lines[i]) &&
      !isImageUrl(lines[i].trim())
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }

    const joined = paraLines.join('\n');
    blocks.push({ type: 'paragraph', children: parseInline(joined) });
  }

  return blocks;
}

/** Extract unique pubkeys referenced via `nostr:npub1...` / `nostr:nprofile1...` for profile hydration. */
export function extractReferencedPubkeys(content: string): string[] {
  const pubkeys = new Set<string>();
  const re = /nostr:(?:npub1|nprofile1)[023456789acdefghjklmnpqrstuvwxyz]+/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(content)) !== null) {
    const node = decodeNostrEntity(match[0]);
    if (node && node.type === 'nostr_profile') {
      pubkeys.add(node.pubkey);
    }
  }
  return Array.from(pubkeys);
}
