import { SimplePool, type Event as ToolsEvent } from 'nostr-tools';
import {
  buildPublicNip10ReplyTemplate,
  buildPublicNip22CommentTemplate,
  buildPublicNoteTemplate,
  buildPublicReactionTemplate,
  DEFAULT_PUBLIC_SEED_RELAYS,
  normalizeRelayUrl,
  type NostrEvent,
  type NostrPublicProfileDTO,
  type UnsignedEventTemplate,
} from '@scruple-talk/shared';
import { fetchNostrProfileDetail, ingestPublicNostrEvent } from './nostr-api';
import { profilePool } from './profile-pool';
import type { NostrSigner } from './signer';

const PUBLISH_TIMEOUT_MS = 6500;
const FALLBACK_PUBLISH_RELAYS = DEFAULT_PUBLIC_SEED_RELAYS.slice(0, 5);

let sharedPool: SimplePool | null = null;
const cachedWriteRelaysByPubkey = new Map<string, { relays: string[]; fetchedAt: number }>();

function getPool(): SimplePool {
  if (!sharedPool) {
    sharedPool = new SimplePool();
  }
  return sharedPool;
}

/** Push server-cached public Nostr profiles directly into the shared client `profilePool` so avatars/names resolve instantly without hammering relays. */
export function hydratePublicProfilesIntoPool(
  profiles: Record<string, NostrPublicProfileDTO> | undefined,
): void {
  if (!profiles) return;
  for (const p of Object.values(profiles)) {
    if (!p || !p.pubkey) continue;
    if (!p.name && !p.displayName && !p.picture && !p.nip05 && !p.about) continue;
    profilePool.setProfile({
      pubkey: p.pubkey,
      npub: p.npub,
      name: p.name ?? undefined,
      displayName: p.displayName ?? undefined,
      picture: p.picture ?? undefined,
      nip05: p.nip05 ?? undefined,
      about: p.about ?? undefined,
      lud16: p.lud16 ?? undefined,
      updatedAt: p.updatedAt,
    });
  }
}

async function getAuthorWriteRelays(pubkey: string): Promise<string[]> {
  const key = pubkey.toLowerCase();
  const cached = cachedWriteRelaysByPubkey.get(key);
  if (cached && Date.now() - cached.fetchedAt < 10 * 60 * 1000) {
    return cached.relays;
  }
  try {
    const detail = await fetchNostrProfileDetail(key);
    const writes = detail?.nip65?.writeRelays ?? [];
    cachedWriteRelaysByPubkey.set(key, { relays: writes, fetchedAt: Date.now() });
    return writes;
  } catch {
    return [];
  }
}

function mergeRelayTargets(...lists: Array<readonly (string | null | undefined)[]>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    for (const raw of list) {
      if (!raw) continue;
      const norm = normalizeRelayUrl(raw);
      if (norm && norm.startsWith('wss://') && !seen.has(norm)) {
        seen.add(norm);
        out.push(norm);
      }
    }
  }
  return out.slice(0, 10);
}

export interface PublicPublishOutcome {
  event: NostrEvent;
  relaysAttempted: number;
  relaysSucceeded: number;
  succeededRelays: string[];
  localIngested: boolean;
}

/**
 * Sign a public Nostr event client-side, fan it out to outbox + inbox + seed relays,
 * and immediately submit it to our local SQLite DB via `POST /api/nostr/events/ingest`.
 */
export async function signAndPublishPublicEvent(params: {
  signer: NostrSigner;
  authorPubkey: string;
  template: UnsignedEventTemplate;
  targetRelays?: readonly string[];
  forceFeed?: boolean;
}): Promise<PublicPublishOutcome> {
  const signed = await params.signer.signEvent(params.template);
  const myWrites = await getAuthorWriteRelays(params.authorPubkey);
  const relays = mergeRelayTargets(myWrites, params.targetRelays ?? [], FALLBACK_PUBLISH_RELAYS);

  const pool = getPool();
  const publishResults = await Promise.allSettled(
    relays.map(async (relayUrl) => {
      const promises = pool.publish([relayUrl], signed as unknown as ToolsEvent);
      await Promise.race([
        Promise.any(promises),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Publish timeout')), PUBLISH_TIMEOUT_MS),
        ),
      ]);
      return relayUrl;
    }),
  );

  const succeededRelays: string[] = [];
  for (const r of publishResults) {
    if (r.status === 'fulfilled') {
      succeededRelays.push(r.value);
    }
  }

  let localIngested = false;
  try {
    const res = await ingestPublicNostrEvent(signed, Boolean(params.forceFeed));
    localIngested = res.ok;
  } catch {
    // Non-fatal if relay already accepted; local indexer will also pick it up
  }

  if (succeededRelays.length === 0 && !localIngested) {
    throw new Error('Could not deliver event to any public Nostr relay or local index.');
  }

  return {
    event: signed,
    relaysAttempted: relays.length,
    relaysSucceeded: succeededRelays.length,
    succeededRelays,
    localIngested,
  };
}

export async function publishPublicScrupleNote(params: {
  signer: NostrSigner;
  authorPubkey: string;
  content: string;
  includeScrupleTag?: boolean;
}): Promise<PublicPublishOutcome> {
  const trimmed = params.content.trim();
  if (!trimmed) throw new Error('Note content cannot be empty.');
  const template = buildPublicNoteTemplate({
    content: trimmed,
    hashtags: params.includeScrupleTag === false ? [] : ['scruple'],
  });
  return signAndPublishPublicEvent({
    signer: params.signer,
    authorPubkey: params.authorPubkey,
    template,
    forceFeed: true,
  });
}

export async function publishPublicReply(params: {
  signer: NostrSigner;
  authorPubkey: string;
  replyKind: 1 | 1111;
  rootId: string;
  rootKind: number;
  rootPubkey: string;
  parentId: string;
  parentKind: number;
  parentPubkey: string;
  relayHint?: string | null;
  targetRelays?: readonly string[];
  content: string;
}): Promise<PublicPublishOutcome> {
  const trimmed = params.content.trim();
  if (!trimmed) throw new Error('Reply content cannot be empty.');

  // Enforce NIP-22 rule: replies to kind:1111 or non-kind:1 roots MUST be kind:1111
  const effectiveKind: 1 | 1111 =
    params.parentKind === 1111 || params.rootKind !== 1 ? 1111 : params.replyKind;

  const template =
    effectiveKind === 1
      ? buildPublicNip10ReplyTemplate({
          rootId: params.rootId,
          rootPubkey: params.rootPubkey,
          parentId: params.parentId,
          parentPubkey: params.parentPubkey,
          relayHint: params.relayHint,
          content: trimmed,
        })
      : buildPublicNip22CommentTemplate({
          rootId: params.rootId,
          rootKind: params.rootKind,
          rootPubkey: params.rootPubkey,
          parentId: params.parentId,
          parentKind: params.parentKind,
          parentPubkey: params.parentPubkey,
          relayHint: params.relayHint,
          content: trimmed,
        });

  return signAndPublishPublicEvent({
    signer: params.signer,
    authorPubkey: params.authorPubkey,
    template,
    targetRelays: params.targetRelays,
  });
}

export async function publishPublicReaction(params: {
  signer: NostrSigner;
  authorPubkey: string;
  targetId: string;
  targetPubkey: string;
  targetKind: number;
  emoji: string;
  relayHint?: string | null;
  targetRelays?: readonly string[];
}): Promise<PublicPublishOutcome> {
  const template = buildPublicReactionTemplate({
    targetId: params.targetId,
    targetPubkey: params.targetPubkey,
    targetKind: params.targetKind,
    emoji: params.emoji,
    relayHint: params.relayHint,
  });
  return signAndPublishPublicEvent({
    signer: params.signer,
    authorPubkey: params.authorPubkey,
    template,
    targetRelays: params.targetRelays,
  });
}

/** Publish a NIP-09 kind:5 deletion request for a public reaction or reply. */
export async function publishPublicDeletion(params: {
  signer: NostrSigner;
  authorPubkey: string;
  targetId: string;
  targetKind: number;
  targetRelays?: readonly string[];
}): Promise<PublicPublishOutcome> {
  const template: UnsignedEventTemplate = {
    kind: 5,
    created_at: Math.floor(Date.now() / 1000),
    tags: [
      ['e', params.targetId],
      ['k', String(params.targetKind)],
    ],
    content: '',
  };
  return signAndPublishPublicEvent({
    signer: params.signer,
    authorPubkey: params.authorPubkey,
    template,
    targetRelays: params.targetRelays,
  });
}
