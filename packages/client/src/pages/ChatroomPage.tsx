import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactElement,
} from 'react';
import {
  DEFAULT_FORUM_CATEGORIES,
  NOSTR_KINDS,
  isValidGroupId,
  normalizePubkey,
  type ParsedChatMessage,
  type ParsedGroupReaction,
  type ParsedReaction,
  type ParsedReply,
  type ParsedTopic,
} from '@scruple-talk/shared';
import { AuthorName, ProfileLink } from '../components/AuthorName';
import { Avatar } from '../components/Avatar';
import { ContentRenderer } from '../components/ContentRenderer';
import { EmojiPicker } from '../components/EmojiPicker';
import {
  collectMissingDmPreviewIds,
  ForumPostPreviewCard,
} from '../components/ForumPostPreviewCard';
import { ImageLightbox } from '../components/ImageLightbox';
import { MediaUploader, type MediaUploaderHandle } from '../components/MediaUploader';
import { MentionAutocomplete } from '../components/MentionAutocomplete';
import { ReactionBar } from '../components/ReactionBar';
import { RelayAccessDeclined } from '../components/RelayAccessDeclined';
import { pastedImages } from '../lib/clipboard';
import { extractForumPostLinks } from '../lib/content';
import { formatExactTimestamp, formatRelativeTime } from '../lib/format';
import {
  detectMentionTrigger,
  insertTrackedMention,
  materializeTrackedMentions,
  rankMentionCandidates,
  shiftTrackedMentions,
  type MentionCandidate,
  type MentionTrigger,
  type TrackedMention,
} from '../lib/mentions';
import { getDisplayName, profilePool } from '../lib/profile-pool';
import type { ForumLinkParseOptions, ForumPostLinkRef } from '../lib/routes';
import { useAuth } from '../state/AuthContext';
import { useChatrooms, type ChatroomSummary } from '../state/ChatroomsContext';
import { useOptionalConfig } from '../state/ConfigContext';
import { useOptionalForum } from '../state/ForumContext';
import { useRelay } from '../state/RelayContext';
import { useHydrateProfiles, useProfile } from '../state/useProfile';

export interface ChatroomPageProps {
  groupId?: string;
  inviteCode?: string;
  onNavigate: (path: string) => void;
  onOpenAuth: () => void;
  onOpenCreateRoom: () => void;
  onOpenModRoom: (groupId: string) => void;
}

const EMPTY_TOPICS_MAP: ReadonlyMap<string, ParsedTopic> = new Map();
const EMPTY_REPLIES_MAP: ReadonlyMap<string, ParsedReply> = new Map();
const PREVIEW_DEBOUNCE_MS = 40;

function formatDateDivider(unixSeconds: number, nowMs = Date.now()): string {
  const date = new Date(unixSeconds * 1000);
  const now = new Date(nowMs);
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000);
  if (diffDays === 0) return 'TODAY';
  if (diffDays === 1) return 'YESTERDAY';
  return date
    .toLocaleDateString('en-US', {
      month: 'short',
      day: '2-digit',
      year: 'numeric',
    })
    .toUpperCase();
}

function dayBucketKey(unixSeconds: number): string {
  const d = new Date(unixSeconds * 1000);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

function formatShortTime(unixSeconds: number): string {
  const d = new Date(unixSeconds * 1000);
  return d.toLocaleTimeString('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function toReactionBarList(reactions: readonly ParsedGroupReaction[]): ParsedReaction[] {
  return reactions.map((r) => ({
    id: r.id,
    pubkey: r.pubkey,
    createdAt: r.createdAt,
    targetId: r.targetId,
    topicId: r.groupId,
    emoji: r.emoji,
    event: r.event,
  }));
}

interface QuotedMessagePreviewProps {
  replyToId: string;
  replyToPubkey: string | null;
  referencedMessage: ParsedChatMessage | null;
  onJump: (id: string) => void;
}

const QuotedMessagePreview: React.FC<QuotedMessagePreviewProps> = ({
  replyToId,
  replyToPubkey,
  referencedMessage,
  onJump,
}) => {
  const authorPubkey = referencedMessage?.pubkey ?? replyToPubkey;
  const authorProfile = useProfile(authorPubkey);
  const authorLabel = authorPubkey ? getDisplayName(authorPubkey, authorProfile) : 'Member';
  const excerpt = referencedMessage
    ? referencedMessage.content.replace(/\s+/g, ' ').trim().slice(0, 110)
    : `Message #${replyToId.slice(0, 8)}`;

  return (
    <button
      type="button"
      className="chat-quote-preview"
      data-testid={`chat-quote-preview-${replyToId}`}
      onClick={() => {
        if (referencedMessage) onJump(referencedMessage.id);
      }}
      disabled={!referencedMessage}
    >
      <span className="chat-quote-bar" aria-hidden="true" />
      <span className="chat-quote-body">
        <span className="chat-quote-author">↩ {authorLabel}</span>
        <span className="chat-quote-text">{excerpt || '(empty message)'}</span>
      </span>
    </button>
  );
};

interface ChatMessageItemProps {
  message: ParsedChatMessage;
  groupId: string;
  currentUserPubkey: string | null;
  isViewerAdmin: boolean;
  adminPubkeySet: ReadonlySet<string>;
  referencedMessage: ParsedChatMessage | null;
  reactions: readonly ParsedGroupReaction[];
  highlighted: boolean;
  onNavigate: (path: string) => void;
  onReply: (message: ParsedChatMessage) => void;
  onJumpToMessage: (messageId: string) => void;
  onImageClick: (url: string, alt?: string) => void;
  forumLinkOptions: ForumLinkParseOptions;
  renderForumPostPreview: (link: ForumPostLinkRef, key: string) => React.ReactNode;
  onToggleReaction: (emoji: string, existingId?: string | null) => Promise<void>;
  onDeleteOwn: (messageId: string) => Promise<void>;
  onModDelete: (messageId: string) => Promise<void>;
  onModBanUser: (targetPubkey: string) => Promise<void>;
}

const ChatMessageItem: React.FC<ChatMessageItemProps> = ({
  message,
  currentUserPubkey,
  isViewerAdmin,
  adminPubkeySet,
  referencedMessage,
  reactions,
  highlighted,
  onNavigate,
  onReply,
  onJumpToMessage,
  onImageClick,
  forumLinkOptions,
  renderForumPostPreview,
  onToggleReaction,
  onDeleteOwn,
  onModDelete,
  onModBanUser,
}) => {
  const profile = useProfile(message.pubkey);
  const displayName = getDisplayName(message.pubkey, profile);
  const isOwn = Boolean(currentUserPubkey && message.pubkey === currentUserPubkey);
  const isAuthorAdmin = adminPubkeySet.has(message.pubkey);

  const [busyAction, setBusyAction] = useState<'delete' | 'mod-delete' | 'ban' | null>(null);

  const mappedReactions = useMemo(() => toReactionBarList(reactions), [reactions]);

  const handleDeleteOwn = async () => {
    if (busyAction) return;
    setBusyAction('delete');
    try {
      await onDeleteOwn(message.id);
    } finally {
      setBusyAction(null);
    }
  };

  const handleModDelete = async () => {
    if (busyAction) return;
    setBusyAction('mod-delete');
    try {
      await onModDelete(message.id);
    } finally {
      setBusyAction(null);
    }
  };

  const handleModBan = async () => {
    if (busyAction) return;
    setBusyAction('ban');
    try {
      await onModBanUser(message.pubkey);
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <article
      id={`chat-msg-${message.id}`}
      data-testid={`chat-msg-${message.id}`}
      className={`chat-msg ${isOwn ? 'chat-msg--own' : ''} ${highlighted ? 'chat-msg--highlight' : ''}`}
    >
      <div className="chat-msg-avatar">
        <ProfileLink
          pubkey={message.pubkey}
          onNavigate={onNavigate}
          title={`View ${displayName}'s profile`}
        >
          <Avatar pubkey={message.pubkey} profile={profile} size={34} />
        </ProfileLink>
      </div>

      <div className="chat-msg-main">
        <div className="chat-msg-head">
          <div className="chat-msg-author-row">
            <span className="chat-msg-author-name">
              <AuthorName
                pubkey={message.pubkey}
                profile={profile}
                showCount={false}
                onNavigate={onNavigate}
              />
            </span>
            {isAuthorAdmin && (
              <span className="badge badge-rust" data-testid="msg-author-admin-badge">
                ADMIN
              </span>
            )}
            {isOwn && <span className="badge badge-neutral">YOU</span>}
            <time
              className="chat-msg-time"
              title={formatExactTimestamp(message.createdAt)}
            >
              {formatShortTime(message.createdAt)}
            </time>
          </div>

          <div className="chat-msg-actions">
            <button
              type="button"
              className="btn btn-xs btn-subtle"
              data-testid={`reply-msg-${message.id}`}
              onClick={() => onReply(message)}
            >
              REPLY
            </button>

            {isOwn && (
              <button
                type="button"
                className="btn btn-xs btn-rust-outline"
                data-testid={`delete-own-msg-${message.id}`}
                disabled={busyAction !== null}
                onClick={() => void handleDeleteOwn()}
              >
                {busyAction === 'delete' ? 'DELETING…' : 'DELETE'}
              </button>
            )}

            {isViewerAdmin && (
              <button
                type="button"
                className="btn btn-xs btn-rust-outline"
                data-testid={`mod-delete-msg-${message.id}`}
                disabled={busyAction !== null}
                onClick={() => void handleModDelete()}
              >
                {busyAction === 'mod-delete' ? 'REMOVING…' : 'MOD DELETE'}
              </button>
            )}

            {isViewerAdmin && !isAuthorAdmin && (
              <button
                type="button"
                className="btn btn-xs btn-rust-outline"
                data-testid={`mod-ban-user-${message.id}`}
                disabled={busyAction !== null}
                onClick={() => void handleModBan()}
              >
                {busyAction === 'ban' ? 'BANNING…' : 'REMOVE / BAN'}
              </button>
            )}
          </div>
        </div>

        {message.replyToId && (
          <QuotedMessagePreview
            replyToId={message.replyToId}
            replyToPubkey={message.replyToPubkey}
            referencedMessage={referencedMessage}
            onJump={onJumpToMessage}
          />
        )}

        <div className="chat-msg-body">
          <ContentRenderer
            content={message.content}
            onImageClick={onImageClick}
            onOpenTopic={(id) => onNavigate(`/t/${id}`)}
            onNavigate={onNavigate}
            forumLinkOptions={forumLinkOptions}
            renderForumPostPreview={renderForumPostPreview}
            enableUrlPreviews
          />
        </div>

        <div className="chat-msg-reactions">
          <ReactionBar
            reactions={mappedReactions}
            currentUserPubkey={currentUserPubkey}
            disabled={!currentUserPubkey}
            onNavigate={onNavigate}
            onToggleReaction={onToggleReaction}
          />
        </div>
      </div>
    </article>
  );
};

interface RoomAccessBadgesProps {
  room: ChatroomSummary;
}

const RoomAccessBadges: React.FC<RoomAccessBadgesProps> = ({ room }) => (
  <span className="chatroom-badges">
    <span className={`badge ${room.isPrivate ? 'badge-rust' : 'badge-olive'}`}>
      {room.isPrivate ? 'PRIVATE' : 'PUBLIC'}
    </span>
    {room.isRestricted && <span className="badge badge-gold">RESTRICTED</span>}
    {room.isClosed && <span className="badge badge-neutral">CLOSED</span>}
    {room.isHidden && <span className="badge badge-neutral">HIDDEN</span>}
  </span>
);

const DrawerLockIcon: React.FC = () => (
  <svg
    width="13"
    height="13"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    aria-hidden="true"
  >
    <rect x="3" y="7" width="10" height="7" />
    <path d="M5.25 7V5a2.75 2.75 0 0 1 5.5 0v2" />
  </svg>
);

const DrawerKeyIcon: React.FC = () => (
  <svg
    width="13"
    height="13"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    aria-hidden="true"
  >
    <circle cx="5.5" cy="8" r="2.75" />
    <path d="M8.25 8H14M12 8v2.25M14 8v1.75" />
  </svg>
);

function renderDrawerRoomPrefix(room: ChatroomSummary): React.ReactNode {
  if (room.isPrivate) return <DrawerLockIcon />;
  if (room.isClosed || room.isRestricted) return <DrawerKeyIcon />;
  return <span className="chatrooms-hash-glyph" aria-hidden="true">#</span>;
}

export function ChatroomPage({
  groupId,
  inviteCode,
  onNavigate,
  onOpenAuth,
  onOpenCreateRoom,
  onOpenModRoom,
}: ChatroomPageProps): ReactElement {
  const { pubkey } = useAuth();
  const optionalConfig = useOptionalConfig();
  const { isWhitelistedConnected, relayUrl, subscribe } = useRelay();
  const forum = useOptionalForum();
  const {
    isAdmin,
    adminPubkeySet,
    rooms,
    roomsById,
    messagesByGroup,
    reactionsByMessageId,
    membersByGroup,
    bannedPubkeysByGroup,
    pendingJoinRequestsByGroup,
    directoryLoading,
    roomLoading,
    setActiveGroupId,
    markGroupRead,
    sendMessage,
    toggleReaction,
    deleteOwnMessage,
    modDeleteMessage,
    removeUser,
    joinChatroom,
    leaveChatroom,
  } = useChatrooms();

  const normalizedPubkey = useMemo(
    () => (pubkey ? (normalizePubkey(pubkey) ?? pubkey) : null),
    [pubkey],
  );

  const validGroupId = groupId && isValidGroupId(groupId) ? groupId : null;
  const activeRoom = validGroupId ? (roomsById.get(validGroupId) ?? null) : null;

  // Keep ChatroomsContext focused on active room and mark read
  useEffect(() => {
    if (!pubkey || !isWhitelistedConnected) {
      setActiveGroupId(null);
      return;
    }
    setActiveGroupId(validGroupId);
    if (validGroupId) {
      markGroupRead(validGroupId);
    }
  }, [pubkey, isWhitelistedConnected, validGroupId, setActiveGroupId, markGroupRead]);

  useEffect(() => () => setActiveGroupId(null), [setActiveGroupId]);

  const [lobbyFilter, setLobbyFilter] = useState('');
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [lightbox, setLightbox] = useState<{ url: string; alt?: string } | null>(null);
  const [highlightedMsgId, setHighlightedMsgId] = useState<string | null>(null);

  // Composer state
  const [draftText, setDraftText] = useState('');
  const [replyTarget, setReplyTarget] = useState<ParsedChatMessage | null>(null);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [mediaUploading, setMediaUploading] = useState(false);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [trackedMentions, setTrackedMentions] = useState<TrackedMention[]>([]);
  const [mentionTrigger, setMentionTrigger] = useState<MentionTrigger | null>(null);
  const [mentionActiveIdx, setMentionActiveIdx] = useState(0);
  const [profileTick, setProfileTick] = useState(0);

  // Join / Leave state
  const [joinCodeInput, setJoinCodeInput] = useState(inviteCode ?? '');
  const [joinReasonInput, setJoinReasonInput] = useState('');
  const [membershipBusy, setMembershipBusy] = useState(false);
  const [membershipFeedback, setMembershipFeedback] = useState<string | null>(null);
  const [membershipError, setMembershipError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // Linked forum post preview hydration
  const topicsById = forum?.topicsById ?? EMPTY_TOPICS_MAP;
  const repliesById = forum?.repliesById ?? EMPTY_REPLIES_MAP;
  const ingestForumEvent = forum?.ingestEvent;
  const [settledPreviewIds, setSettledPreviewIds] = useState<ReadonlySet<string>>(() => new Set());

  const streamRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const uploaderRef = useRef<MediaUploaderHandle | null>(null);
  const emojiWrapRef = useRef<HTMLDivElement | null>(null);
  const selectionRef = useRef<{ start: number; end: number } | null>(null);
  const prevDraftRef = useRef(draftText);
  const topicsByIdRef = useRef(topicsById);
  topicsByIdRef.current = topicsById;
  const repliesByIdRef = useRef(repliesById);
  repliesByIdRef.current = repliesById;
  const requestedPreviewIdsRef = useRef<Set<string>>(new Set());
  const activePreviewUnsubsRef = useRef<Set<() => void>>(new Set());
  const previewReqSeqRef = useRef(0);

  // Sync URL inviteCode param & clear transient composer state when switching rooms
  useEffect(() => {
    setJoinCodeInput(inviteCode ?? '');
    setJoinReasonInput('');
    setReplyTarget(null);
    setSendError(null);
    setActionError(null);
    setMembershipFeedback(null);
    setMembershipError(null);
    setEmojiOpen(false);
    setMentionTrigger(null);
    setMobileDrawerOpen(false);
  }, [validGroupId, inviteCode]);

  // Sync tracked mention spans with draftText
  useEffect(() => {
    const prev = prevDraftRef.current;
    prevDraftRef.current = draftText;
    if (!draftText) {
      setTrackedMentions([]);
      setMentionTrigger(null);
      return;
    }
    if (prev !== draftText) {
      setTrackedMentions((curr) => shiftTrackedMentions(prev, draftText, curr));
    }
  }, [draftText]);

  // Close emoji picker on outside click or Escape
  useEffect(() => {
    if (!emojiOpen) return;
    const onOutside = (e: MouseEvent) => {
      if (emojiWrapRef.current && !emojiWrapRef.current.contains(e.target as Node)) {
        setEmojiOpen(false);
      }
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        setEmojiOpen(false);
        composerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onOutside);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onOutside);
      window.removeEventListener('keydown', onKey);
    };
  }, [emojiOpen]);

  // Close mobile drawer on Escape
  useEffect(() => {
    if (!mobileDrawerOpen) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') setMobileDrawerOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mobileDrawerOpen]);

  // Active room derived collections
  const activeMessages = useMemo(
    () => (validGroupId ? (messagesByGroup.get(validGroupId) ?? []) : []),
    [validGroupId, messagesByGroup],
  );

  const activeMessagesById = useMemo(() => {
    const map = new Map<string, ParsedChatMessage>();
    for (const m of activeMessages) map.set(m.id, m);
    return map;
  }, [activeMessages]);

  const activeMembers = useMemo(
    () => (validGroupId ? (membersByGroup.get(validGroupId) ?? []) : []),
    [validGroupId, membersByGroup],
  );

  const activeBannedSet = useMemo(
    () => (validGroupId ? bannedPubkeysByGroup.get(validGroupId) : undefined),
    [validGroupId, bannedPubkeysByGroup],
  );

  const activePendingRequests = useMemo(
    () => (validGroupId ? (pendingJoinRequestsByGroup.get(validGroupId) ?? []) : []),
    [validGroupId, pendingJoinRequestsByGroup],
  );

  const isMember = Boolean(
    normalizedPubkey && (isAdmin || activeMembers.includes(normalizedPubkey)),
  );
  const isBanned = Boolean(
    normalizedPubkey && !isAdmin && activeBannedSet?.has(normalizedPubkey),
  );
  const hasPendingJoinRequest = Boolean(
    normalizedPubkey && activePendingRequests.some((r) => r.pubkey === normalizedPubkey),
  );

  // Hydrate author profiles for messages in the room
  const messageAuthorPubkeys = useMemo(() => {
    const set = new Set<string>();
    for (const m of activeMessages) set.add(m.pubkey);
    for (const pk of activeMembers.slice(0, 50)) set.add(pk);
    return Array.from(set);
  }, [activeMessages, activeMembers]);
  useHydrateProfiles(messageAuthorPubkeys);

  // Mention candidates: room participants + room members + forum members
  const priorityPubkeys = useMemo(() => {
    const set = new Set<string>();
    for (const m of activeMessages.slice(-50)) set.add(m.pubkey);
    for (const pk of activeMembers) set.add(pk);
    return set;
  }, [activeMessages, activeMembers]);

  const allMentionMemberPubkeys = useMemo(() => {
    const set = new Set<string>(priorityPubkeys);
    for (const pk of forum?.memberPubkeys ?? []) set.add(pk);
    return Array.from(set);
  }, [priorityPubkeys, forum?.memberPubkeys]);

  useEffect(() => {
    if (!mentionTrigger) return;
    if (allMentionMemberPubkeys.length > 0) {
      profilePool.request(allMentionMemberPubkeys);
    }
    return profilePool.subscribe(() => setProfileTick((t) => t + 1));
  }, [mentionTrigger !== null, allMentionMemberPubkeys]);

  const mentionCandidates = useMemo<MentionCandidate[]>(() => {
    if (!mentionTrigger) return [];
    void profileTick;
    return rankMentionCandidates({
      query: mentionTrigger.query,
      memberPubkeys: allMentionMemberPubkeys,
      getProfile: (pk) => profilePool.getCached(pk),
      postCountByAuthor: forum?.postCountByAuthor,
      priorityPubkeys,
      excludePubkey: normalizedPubkey,
      limit: 8,
    });
  }, [
    mentionTrigger,
    allMentionMemberPubkeys,
    forum?.postCountByAuthor,
    priorityPubkeys,
    normalizedPubkey,
    profileTick,
  ]);

  useEffect(() => {
    setMentionActiveIdx(0);
  }, [mentionTrigger?.query, mentionCandidates.length]);

  // Forum post link previews inside chat messages
  const forumLinkOptions = useMemo<ForumLinkParseOptions>(() => ({ relayUrl }), [relayUrl]);
  const categoryNameBySlug = useMemo(() => {
    const categories = optionalConfig?.config.categories ?? DEFAULT_FORUM_CATEGORIES;
    const map = new Map<string, string>();
    for (const c of categories) map.set(c.slug, c.name);
    return map;
  }, [optionalConfig]);

  const activeForumLinks = useMemo(() => {
    const seen = new Set<string>();
    const links: ForumPostLinkRef[] = [];
    for (const msg of activeMessages) {
      for (const ref of extractForumPostLinks(msg.content, forumLinkOptions)) {
        if (!seen.has(ref.path)) {
          seen.add(ref.path);
          links.push(ref);
        }
      }
    }
    return links;
  }, [activeMessages, forumLinkOptions]);

  useEffect(() => {
    requestedPreviewIdsRef.current.clear();
    setSettledPreviewIds(new Set());
    return () => {
      for (const unsub of activePreviewUnsubsRef.current) unsub();
      activePreviewUnsubsRef.current.clear();
      requestedPreviewIdsRef.current.clear();
    };
  }, [isWhitelistedConnected]);

  useEffect(() => {
    if (!isWhitelistedConnected || !ingestForumEvent || activeForumLinks.length === 0) return;

    const toRequest = collectMissingDmPreviewIds({
      links: activeForumLinks,
      topicsById,
      repliesById,
      alreadyRequestedIds: requestedPreviewIdsRef.current,
    });
    if (toRequest.length === 0) return;

    const timer = setTimeout(() => {
      const freshIds = toRequest.filter(
        (id) =>
          !requestedPreviewIdsRef.current.has(id) &&
          !topicsByIdRef.current.has(id) &&
          !repliesByIdRef.current.has(id),
      );
      if (freshIds.length === 0) return;
      for (const id of freshIds) requestedPreviewIdsRef.current.add(id);

      const subId = `chat-preview-${++previewReqSeqRef.current}`;
      let finished = false;
      let unsub: (() => void) | null = null;
      const closeSub = () => {
        if (finished) return;
        finished = true;
        if (unsub) {
          activePreviewUnsubsRef.current.delete(unsub);
          const fn = unsub;
          unsub = null;
          fn();
        }
        setSettledPreviewIds((prev) => {
          const next = new Set(prev);
          for (const id of freshIds) next.add(id);
          return next;
        });
      };

      unsub = subscribe(
        subId,
        [{ ids: freshIds, kinds: [NOSTR_KINDS.FORUM_TOPIC, NOSTR_KINDS.FORUM_REPLY] }],
        {
          onEvent: (ev) => ingestForumEvent(ev),
          onEose: closeSub,
          onClosed: closeSub,
        },
      );

      if (finished) {
        unsub();
        unsub = null;
      } else {
        activePreviewUnsubsRef.current.add(unsub);
      }
    }, PREVIEW_DEBOUNCE_MS);

    return () => clearTimeout(timer);
  }, [
    isWhitelistedConnected,
    activeForumLinks,
    topicsById,
    repliesById,
    subscribe,
    ingestForumEvent,
  ]);

  const renderForumPostPreview = useCallback(
    (link: ForumPostLinkRef, key: string) => (
      <ForumPostPreviewCard
        key={key}
        link={link}
        topicsById={topicsById}
        repliesById={repliesById}
        categoryNameBySlug={categoryNameBySlug}
        settledIds={settledPreviewIds}
        onNavigate={onNavigate}
      />
    ),
    [topicsById, repliesById, categoryNameBySlug, settledPreviewIds, onNavigate],
  );

  // Auto-scroll stream to latest message on room change or new incoming message
  useEffect(() => {
    if (!validGroupId) return;
    const el = streamRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [validGroupId, activeMessages.length]);

  const handleJumpToMessage = useCallback((messageId: string) => {
    const el = document.getElementById(`chat-msg-${messageId}`);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    setHighlightedMsgId(messageId);
    setTimeout(() => {
      setHighlightedMsgId((curr) => (curr === messageId ? null : curr));
    }, 1800);
  }, []);

  const handleReplyTo = useCallback((msg: ParsedChatMessage) => {
    setReplyTarget(msg);
    requestAnimationFrame(() => composerRef.current?.focus());
  }, []);

  const syncSelection = useCallback(() => {
    const el = composerRef.current;
    if (!el) return;
    selectionRef.current = {
      start: el.selectionStart ?? el.value.length,
      end: el.selectionEnd ?? el.value.length,
    };
  }, []);

  const updateMentionFromCursor = useCallback((nextText: string, cursorPos: number | null) => {
    if (cursorPos === null) {
      setMentionTrigger(null);
      return;
    }
    setMentionTrigger(detectMentionTrigger(nextText, cursorPos));
  }, []);

  const handleSelectMention = useCallback(
    (candidate: MentionCandidate) => {
      if (!mentionTrigger) return;
      const el = composerRef.current;
      const cursor = el ? el.selectionStart : draftText.length;
      const { nextText, nextCursor, nextMentions } = insertTrackedMention(
        draftText,
        cursor,
        mentionTrigger.startIndex,
        candidate,
        trackedMentions,
      );
      prevDraftRef.current = nextText;
      setTrackedMentions(nextMentions);
      setMentionTrigger(null);
      setDraftText(nextText);
      requestAnimationFrame(() => {
        if (el) {
          el.focus();
          el.setSelectionRange(nextCursor, nextCursor);
        }
      });
    },
    [mentionTrigger, draftText, trackedMentions],
  );

  const handleInsertEmoji = useCallback((emoji: string) => {
    const el = composerRef.current;
    let nextCursor = 0;
    setDraftText((prev) => {
      const start = Math.min(
        selectionRef.current?.start ?? el?.selectionStart ?? prev.length,
        prev.length,
      );
      const end = Math.min(
        Math.max(selectionRef.current?.end ?? el?.selectionEnd ?? start, start),
        prev.length,
      );
      nextCursor = start + emoji.length;
      selectionRef.current = { start: nextCursor, end: nextCursor };
      return `${prev.slice(0, start)}${emoji}${prev.slice(end)}`;
    });
    if (el) {
      requestAnimationFrame(() => {
        el.focus();
        el.setSelectionRange(nextCursor, nextCursor);
      });
    }
  }, []);

  const handleSend = useCallback(async () => {
    if (!validGroupId || !draftText.trim() || sending || mediaUploading) return;
    setSending(true);
    setSendError(null);
    setEmojiOpen(false);
    setMentionTrigger(null);
    try {
      const resolved = materializeTrackedMentions(draftText, trackedMentions).trim();
      if (!resolved) return;
      await sendMessage({
        groupId: validGroupId,
        content: resolved,
        replyToId: replyTarget?.id,
        replyToPubkey: replyTarget?.pubkey,
      });
      setDraftText('');
      setTrackedMentions([]);
      setReplyTarget(null);
      selectionRef.current = { start: 0, end: 0 };
      composerRef.current?.focus();
    } catch (err) {
      setSendError(err instanceof Error ? err.message : 'Failed to send chat message.');
    } finally {
      setSending(false);
    }
  }, [validGroupId, draftText, sending, mediaUploading, trackedMentions, sendMessage, replyTarget]);

  const handleComposerKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (mentionTrigger && mentionCandidates.length > 0) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          setMentionActiveIdx((i) => (i + 1) % mentionCandidates.length);
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          setMentionActiveIdx((i) => (i - 1 + mentionCandidates.length) % mentionCandidates.length);
          return;
        }
        if (e.key === 'Enter' || e.key === 'Tab') {
          e.preventDefault();
          const chosen = mentionCandidates[mentionActiveIdx] ?? mentionCandidates[0];
          if (chosen) handleSelectMention(chosen);
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          setMentionTrigger(null);
          return;
        }
      } else if (mentionTrigger && e.key === 'Escape') {
        e.preventDefault();
        setMentionTrigger(null);
        return;
      }

      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
        e.preventDefault();
        void handleSend();
      }
    },
    [mentionTrigger, mentionCandidates, mentionActiveIdx, handleSelectMention, handleSend],
  );

  const handlePaste = useCallback((e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const images = pastedImages(e.clipboardData);
    if (images.length === 0) return;
    e.preventDefault();
    uploaderRef.current?.uploadFiles(images);
  }, []);

  const handleJoinSubmit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!validGroupId || membershipBusy) return;
    setMembershipBusy(true);
    setMembershipError(null);
    setMembershipFeedback(null);
    try {
      await joinChatroom(validGroupId, {
        code: joinCodeInput.trim() || undefined,
        reason: joinReasonInput.trim() || undefined,
      });
      setJoinReasonInput('');
      setMembershipFeedback(
        activeRoom?.isClosed && !joinCodeInput.trim()
          ? 'Join request submitted (kind: 9021). Waiting for relay admin approval.'
          : 'Join request sent (kind: 9021).',
      );
    } catch (err) {
      setMembershipError(err instanceof Error ? err.message : 'Failed to join chatroom.');
    } finally {
      setMembershipBusy(false);
    }
  };

  const handleLeave = async () => {
    if (!validGroupId || membershipBusy) return;
    setMembershipBusy(true);
    setMembershipError(null);
    setMembershipFeedback(null);
    try {
      await leaveChatroom(validGroupId);
      setMembershipFeedback('Left chatroom (kind: 9022).');
    } catch (err) {
      setMembershipError(err instanceof Error ? err.message : 'Failed to leave chatroom.');
    } finally {
      setMembershipBusy(false);
    }
  };

  const filteredLobbyRooms = useMemo(() => {
    const q = lobbyFilter.trim().toLowerCase();
    if (!q) return rooms;
    return rooms.filter(
      (r) =>
        r.name.toLowerCase().includes(q) ||
        r.groupId.toLowerCase().includes(q) ||
        r.about.toLowerCase().includes(q),
    );
  }, [rooms, lobbyFilter]);

  const replyAuthorProfile = useProfile(replyTarget?.pubkey);

  if (!pubkey || !isWhitelistedConnected) {
    return (
      <div className="container page-section">
        <RelayAccessDeclined
          resourceLabel="NIP-29 chatrooms"
          onOpenAuth={onOpenAuth}
          onNavigate={onNavigate}
        />
      </div>
    );
  }

  // Mobile slide-over rooms drawer (< 1024px)
  const mobileRoomsDrawer = mobileDrawerOpen && (
    <>
      <div
        className="chatrooms-mobile-backdrop"
        data-testid="mobile-rooms-drawer-backdrop"
        aria-hidden="true"
        onClick={() => setMobileDrawerOpen(false)}
      />
      <aside
        className="chatrooms-mobile-drawer"
        data-testid="mobile-rooms-drawer"
        aria-label="Chatrooms list"
      >
        <div className="chatrooms-mobile-drawer-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
            <span className="mono-label">CHATROOMS</span>
            <span className="badge badge-neutral">{rooms.length}</span>
            {isAdmin && <span className="badge badge-rust">ADMIN</span>}
          </div>
          <button
            type="button"
            className="modal-close"
            onClick={() => setMobileDrawerOpen(false)}
            aria-label="Close chatrooms drawer"
          >
            ×
          </button>
        </div>

        {isAdmin && (
          <div className="chatrooms-sidebar-create">
            <button
              type="button"
              className="btn btn-xs chatrooms-create-btn"
              onClick={() => {
                setMobileDrawerOpen(false);
                onOpenCreateRoom();
              }}
            >
              + NEW CHATROOM
            </button>
          </div>
        )}

        <div className="chatrooms-mobile-drawer-body">
          {rooms.length === 0 ? (
            <div className="chatrooms-sidebar-state">
              <p className="chatrooms-state-copy">No chatrooms available yet.</p>
            </div>
          ) : (
            <ul className="chatrooms-list" role="list">
              {rooms.map((room) => {
                const isActive = validGroupId === room.groupId;
                return (
                  <li
                    key={room.groupId}
                    className={`chatrooms-list-item ${isActive ? 'active' : ''} ${
                      room.unreadCount > 0 ? 'has-unread' : ''
                    }`}
                  >
                    <a
                      href={`/chat/${encodeURIComponent(room.groupId)}`}
                      className="chatrooms-room-link"
                      onClick={(e) => {
                        e.preventDefault();
                        setMobileDrawerOpen(false);
                        onNavigate(`/chat/${encodeURIComponent(room.groupId)}`);
                      }}
                    >
                      <span className="chatrooms-room-icon">
                        {renderDrawerRoomPrefix(room)}
                      </span>
                      <span className="chatrooms-room-text">
                        <span className="chatrooms-room-name">{room.name}</span>
                        <span className="chatrooms-room-meta">
                          {room.memberCount} {room.memberCount === 1 ? 'member' : 'members'}
                        </span>
                      </span>
                      {room.unreadCount > 0 && (
                        <span className="chatrooms-unread-pill">{room.unreadCount}</span>
                      )}
                    </a>
                    {isAdmin && (
                      <button
                        type="button"
                        className="chatrooms-mod-icon-btn"
                        title={`Moderate #${room.name}`}
                        aria-label={`Moderate ${room.name}`}
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          setMobileDrawerOpen(false);
                          onOpenModRoom(room.groupId);
                        }}
                      >
                        ⚙
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="chatrooms-sidebar-foot">
          <a
            href="/chat"
            className="chatrooms-foot-link"
            onClick={(e) => {
              e.preventDefault();
              setMobileDrawerOpen(false);
              onNavigate('/chat');
            }}
          >
            <span>ALL CHATROOMS DIRECTORY</span>
            <span>→</span>
          </a>
        </div>
      </aside>
    </>
  );

  // =========================================================================
  // ROUTE 1: /chat (Lobby / Directory)
  // =========================================================================
  if (!groupId) {
    return (
      <div className="container page-section chatroom-lobby-page" data-testid="chatrooms-lobby">
        <nav className="breadcrumb" aria-label="Breadcrumb">
          <a
            href="/"
            onClick={(e) => {
              e.preventDefault();
              onNavigate('/');
            }}
          >
            FORUMS
          </a>
          <span className="sep">/</span>
          <span>CHATROOMS</span>
        </nav>

        <header className="chatroom-lobby-head">
          <div>
            <div className="eyebrow">NIP-29 RELAY-MANAGED GROUPS · NIP-70 PROTECTED</div>
            <h1 className="chatroom-lobby-h1">
              Live <em>Chatrooms</em>
            </h1>
          </div>
          <div className="chatroom-lobby-actions">
            <span className="badge badge-olive">
              {rooms.length} {rooms.length === 1 ? 'ROOM' : 'ROOMS'}
            </span>
            {isAdmin && (
              <>
                <span className="badge badge-rust" data-testid="lobby-admin-badge">
                  ADMIN
                </span>
                <button
                  type="button"
                  className="btn btn-sm"
                  data-testid="lobby-create-chatroom-btn"
                  onClick={onOpenCreateRoom}
                >
                  + NEW CHATROOM
                </button>
              </>
            )}
          </div>
        </header>

        {rooms.length > 0 && (
          <div className="chatroom-lobby-toolbar">
            <input
              type="search"
              className="input"
              placeholder="Search chatrooms by name, slug, or description…"
              aria-label="Search chatrooms"
              value={lobbyFilter}
              onChange={(e) => setLobbyFilter(e.target.value)}
            />
          </div>
        )}

        {directoryLoading && rooms.length === 0 ? (
          <div className="panel-elevated chatroom-empty-panel">
            <span className="status-dot status-dot-gold status-dot-pulse" />
            <span className="mono-label">SYNCING NIP-29 DIRECTORY FROM RELAY…</span>
          </div>
        ) : rooms.length === 0 ? (
          <div className="panel-elevated chatroom-empty-panel" data-testid="lobby-empty-state">
            <div className="eyebrow">EMPTY DIRECTORY</div>
            <h2 className="display" style={{ fontSize: '1.85rem', marginTop: '0.45rem' }}>
              No chatrooms published yet
            </h2>
            <p className="muted" style={{ maxWidth: '48ch', marginTop: '0.45rem' }}>
              {isAdmin
                ? 'As a relay administrator, you can open the first NIP-29 group chatroom for whitelisted members.'
                : 'Relay administrators have not created any public chatrooms yet. Check back soon.'}
            </p>
            {isAdmin && (
              <button
                type="button"
                className="btn btn-sm"
                style={{ marginTop: '1rem' }}
                data-testid="lobby-create-first-btn"
                onClick={onOpenCreateRoom}
              >
                + CREATE FIRST CHATROOM
              </button>
            )}
          </div>
        ) : filteredLobbyRooms.length === 0 ? (
          <div className="panel chatroom-empty-panel">
            <p className="muted">No chatrooms match &ldquo;{lobbyFilter}&rdquo;.</p>
          </div>
        ) : (
          <div className="chatroom-card-grid">
            {filteredLobbyRooms.map((room) => {
              const members = membersByGroup.get(room.groupId) ?? [];
              const userIsMember = Boolean(
                normalizedPubkey && (isAdmin || members.includes(normalizedPubkey)),
              );
              const ctaLabel =
                (room.isRestricted || room.isPrivate) && !userIsMember
                  ? 'VIEW / JOIN →'
                  : 'ENTER ROOM →';

              return (
                <article
                  key={room.groupId}
                  className="panel-elevated chatroom-card"
                  data-testid={`lobby-room-card-${room.groupId}`}
                >
                  <div className="chatroom-card-top">
                    <div className="chatroom-card-title-wrap">
                      <a
                        href={`/chat/${encodeURIComponent(room.groupId)}`}
                        className="chatroom-card-title"
                        onClick={(e) => {
                          e.preventDefault();
                          onNavigate(`/chat/${encodeURIComponent(room.groupId)}`);
                        }}
                      >
                        <span className="chatroom-card-hash">#</span>
                        {room.name}
                      </a>
                      <span className="mono-micro muted">/{room.groupId}</span>
                    </div>
                    {room.unreadCount > 0 && (
                      <span className="chatrooms-unread-pill">{room.unreadCount} NEW</span>
                    )}
                  </div>

                  <RoomAccessBadges room={room} />

                  <p className="chatroom-card-about">
                    {room.about || 'Relay-managed NIP-29 discussion room.'}
                  </p>

                  {room.lastMessagePreview && (
                    <div className="chatroom-card-latest">
                      <span className="mono-micro muted">LATEST</span>
                      <span className="chatroom-card-preview">{room.lastMessagePreview}</span>
                    </div>
                  )}

                  <div className="chatroom-card-foot">
                    <ul className="middot-meta">
                      <li>
                        {room.memberCount} {room.memberCount === 1 ? 'MEMBER' : 'MEMBERS'}
                      </li>
                      {room.lastMessageAt && <li>{formatRelativeTime(room.lastMessageAt)}</li>}
                    </ul>

                    <div className="chatroom-card-ctas">
                      {isAdmin && (
                        <button
                          type="button"
                          className="btn btn-xs btn-subtle"
                          data-testid={`lobby-mod-room-${room.groupId}`}
                          onClick={() => onOpenModRoom(room.groupId)}
                        >
                          MODERATE
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-xs"
                        onClick={() => onNavigate(`/chat/${encodeURIComponent(room.groupId)}`)}
                      >
                        {ctaLabel}
                      </button>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  // =========================================================================
  // ROUTE 2: /chat/:groupId (Active Room)
  // =========================================================================
  if (!validGroupId || (!activeRoom && !directoryLoading)) {
    return (
      <div className="container page-section">
        {mobileRoomsDrawer}
        <div className="receipt declined-panel" data-testid="chatroom-not-found">
          <div className="stamp">{validGroupId && inviteCode ? 'INVITE LINK' : 'NOT FOUND'}</div>
          <div className="eyebrow">
            {validGroupId && inviteCode
              ? 'NIP-29 PRIVATE / HIDDEN INVITE'
              : 'NIP-29 GROUP UNAVAILABLE'}
          </div>
          <h2 className="declined-title">
            {validGroupId && inviteCode ? (
              <>
                Join <em>#{validGroupId}</em> with invite
              </>
            ) : (
              <>
                Chatroom <em>#{groupId}</em> was not found
              </>
            )}
          </h2>
          <p className="declined-copy">
            {validGroupId && inviteCode
              ? 'This chatroom may be hidden or private until your invite code is redeemed via kind: 9021.'
              : 'This room may have been deleted, renamed, or marked hidden/private for members only.'}
          </p>

          {validGroupId && inviteCode && (
            <form
              className="chatroom-join-form"
              style={{ marginTop: '1rem', marginBottom: '1rem' }}
              onSubmit={handleJoinSubmit}
              data-testid="hidden-room-invite-form"
            >
              {membershipFeedback && (
                <div className="callout callout-olive" role="status">
                  {membershipFeedback}
                </div>
              )}
              {membershipError && (
                <div className="callout" role="alert">
                  {membershipError}
                </div>
              )}
              <div className="chatroom-join-controls">
                <input
                  type="text"
                  className="input input-mono"
                  data-testid="chatroom-invite-input"
                  value={joinCodeInput}
                  onChange={(e) => setJoinCodeInput(e.target.value)}
                  placeholder="Invite code"
                  aria-label="Invite code"
                  disabled={membershipBusy}
                />
                <button
                  type="submit"
                  className="btn btn-sm"
                  data-testid="chatroom-join-submit-btn"
                  disabled={membershipBusy || !joinCodeInput.trim()}
                >
                  {membershipBusy ? 'JOINING…' : 'REDEEM INVITE & JOIN →'}
                </button>
              </div>
            </form>
          )}

          <div className="declined-actions">
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => onNavigate('/chat')}
            >
              ← ALL CHATROOMS
            </button>
            <button
              type="button"
              className="btn btn-subtle btn-sm chatroom-mobile-only"
              onClick={() => setMobileDrawerOpen(true)}
            >
              BROWSE ROOMS
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!activeRoom) {
    return (
      <div className="container page-section">
        <div className="panel-elevated chatroom-empty-panel">
          <span className="status-dot status-dot-gold status-dot-pulse" />
          <span className="mono-label">LOADING #{validGroupId}…</span>
        </div>
      </div>
    );
  }

  const requiresMembershipToPost = activeRoom.isRestricted || activeRoom.isPrivate;
  const showJoinBanner =
    !isAdmin && !isMember && (requiresMembershipToPost || Boolean(inviteCode));
  const canPost =
    isAdmin || (!isBanned && (!requiresMembershipToPost || isMember));

  // Build message stream with date dividers
  const streamItems: Array<
    | { type: 'divider'; key: string; label: string }
    | { type: 'message'; key: string; message: ParsedChatMessage }
  > = [];
  let prevDayKey = '';
  for (const msg of activeMessages) {
    const dk = dayBucketKey(msg.createdAt);
    if (dk !== prevDayKey) {
      prevDayKey = dk;
      streamItems.push({
        type: 'divider',
        key: `day-${dk}`,
        label: formatDateDivider(msg.createdAt),
      });
    }
    streamItems.push({ type: 'message', key: msg.id, message: msg });
  }

  return (
    <div className="container page-section chatroom-view-page" data-testid="chatroom-view">
      {mobileRoomsDrawer}

      <div className="chatroom-shell panel-elevated">
        {/* Room Header */}
        <header className="chatroom-head">
          <div className="chatroom-head-left">
            <button
              type="button"
              className="btn btn-xs btn-subtle chatroom-mobile-rooms-btn"
              data-testid="mobile-rooms-drawer-toggle"
              aria-label="Open chatrooms list"
              onClick={() => setMobileDrawerOpen(true)}
            >
              ☰ ROOMS
            </button>

            {activeRoom.picture ? (
              <img
                src={activeRoom.picture}
                alt={activeRoom.name}
                className="chatroom-room-pic"
                referrerPolicy="no-referrer"
              />
            ) : (
              <span className="chatroom-head-hash" aria-hidden="true">
                #
              </span>
            )}

            <div className="chatroom-head-meta">
              <div className="chatroom-head-title-row">
                <h1 className="chatroom-head-title" data-testid="chatroom-title">
                  {activeRoom.name}
                </h1>
                <RoomAccessBadges room={activeRoom} />
                <span className="badge badge-neutral" data-testid="chatroom-member-count">
                  {activeMembers.length} {activeMembers.length === 1 ? 'MEMBER' : 'MEMBERS'}
                </span>
              </div>
              {activeRoom.about && (
                <p className="chatroom-head-about">{activeRoom.about}</p>
              )}
            </div>
          </div>

          <div className="chatroom-head-actions">
            {isBanned && <span className="badge badge-rust">BANNED</span>}

            {!isAdmin && !isBanned && !isMember && !activeRoom.isClosed && (
              <button
                type="button"
                className="btn btn-xs btn-olive"
                data-testid="chatroom-join-btn"
                disabled={membershipBusy}
                onClick={() => void handleJoinSubmit()}
              >
                {membershipBusy ? 'JOINING…' : 'JOIN ROOM'}
              </button>
            )}

            {!isAdmin && isMember && (
              <button
                type="button"
                className="btn btn-xs btn-subtle"
                data-testid="chatroom-leave-btn"
                disabled={membershipBusy}
                onClick={() => void handleLeave()}
              >
                {membershipBusy ? 'LEAVING…' : 'LEAVE'}
              </button>
            )}

            {isAdmin && (
              <>
                <span className="badge badge-rust" data-testid="chatroom-admin-badge">
                  ADMIN
                </span>
                <button
                  type="button"
                  className="btn btn-xs btn-subtle"
                  data-testid="chatroom-moderate-btn"
                  onClick={() => onOpenModRoom(activeRoom.groupId)}
                >
                  MODERATE / SETTINGS
                  {activePendingRequests.length > 0 && (
                    <span className="nav-unread-count" style={{ marginLeft: '0.2rem' }}>
                      {activePendingRequests.length}
                    </span>
                  )}
                </button>
              </>
            )}
          </div>
        </header>

        {/* Membership / Action Feedback Banners */}
        {(membershipFeedback || membershipError || actionError) && (
          <div className="chatroom-banners">
            {membershipFeedback && (
              <div className="callout callout-olive chatroom-banner" role="status">
                {membershipFeedback}
              </div>
            )}
            {(membershipError || actionError) && (
              <div className="callout chatroom-banner" role="alert">
                {membershipError ?? actionError}
              </div>
            )}
          </div>
        )}

        {/* Join / Restricted Banner */}
        {showJoinBanner && (
          <div className="chatroom-join-banner" data-testid="chatroom-join-banner">
            {isBanned ? (
              <div className="callout">
                <div className="mono-label" style={{ color: 'var(--rust)', marginBottom: '0.2rem' }}>
                  ACCESS REVOKED
                </div>
                You have been removed or banned from <strong>#{activeRoom.name}</strong> by a relay
                administrator.
              </div>
            ) : hasPendingJoinRequest ? (
              <div className="callout callout-gold">
                <div className="mono-label" style={{ color: 'var(--gold)', marginBottom: '0.2rem' }}>
                  JOIN REQUEST PENDING
                </div>
                Your <code className="inline-code">kind: 9021</code> join request for{' '}
                <strong>#{activeRoom.name}</strong> is awaiting approval from a relay administrator.
              </div>
            ) : (
              <form className="chatroom-join-form" onSubmit={handleJoinSubmit}>
                <div>
                  <div className="mono-label" style={{ color: 'var(--rust)', marginBottom: '0.25rem' }}>
                    {activeRoom.isPrivate
                      ? 'PRIVATE CHATROOM · MEMBERSHIP REQUIRED'
                      : 'RESTRICTED CHATROOM · JOIN TO POST'}
                  </div>
                  <p className="muted" style={{ fontSize: '0.9rem' }}>
                    {activeRoom.isClosed
                      ? 'Enter an invite code to join immediately, or send a join request for admin approval.'
                      : 'Send a NIP-29 join request (kind: 9021) to join this chatroom.'}
                  </p>
                </div>

                <div className="chatroom-join-controls">
                  {(activeRoom.isClosed || Boolean(inviteCode)) && (
                    <input
                      type="text"
                      className="input input-mono"
                      data-testid="chatroom-invite-input"
                      placeholder="Invite code (optional if requesting approval)"
                      aria-label="Invite code"
                      value={joinCodeInput}
                      onChange={(e) => setJoinCodeInput(e.target.value)}
                      disabled={membershipBusy}
                    />
                  )}
                  <input
                    type="text"
                    className="input"
                    placeholder="Optional note to admins"
                    aria-label="Join note"
                    value={joinReasonInput}
                    onChange={(e) => setJoinReasonInput(e.target.value)}
                    disabled={membershipBusy}
                  />
                  <button
                    type="submit"
                    className="btn btn-sm"
                    data-testid="chatroom-join-submit-btn"
                    disabled={membershipBusy}
                  >
                    {membershipBusy
                      ? 'SENDING…'
                      : activeRoom.isClosed && !joinCodeInput.trim()
                        ? 'REQUEST TO JOIN →'
                        : 'JOIN CHATROOM →'}
                  </button>
                </div>
              </form>
            )}
          </div>
        )}

        {/* Message Stream */}
        <div className="chatroom-stream" ref={streamRef} data-testid="chatroom-stream">
          {roomLoading && activeMessages.length === 0 ? (
            <div className="chatroom-stream-empty">
              <span className="status-dot status-dot-gold status-dot-pulse" />
              <span className="mono-label">SYNCING MESSAGES…</span>
            </div>
          ) : streamItems.length === 0 ? (
            <div className="chatroom-stream-empty" data-testid="chatroom-stream-empty">
              <div className="mono-label muted">BEGINNING OF #{activeRoom.name}</div>
              <p className="muted" style={{ marginTop: '0.35rem', fontSize: '0.94rem' }}>
                {canPost
                  ? 'No messages yet. Start the conversation below.'
                  : 'No messages visible yet.'}
              </p>
            </div>
          ) : (
            streamItems.map((item) => {
              if (item.type === 'divider') {
                return (
                  <div key={item.key} className="chat-date-divider" role="separator">
                    <span>{item.label}</span>
                  </div>
                );
              }
              const msg = item.message;
              const referenced = msg.replyToId
                ? (activeMessagesById.get(msg.replyToId) ?? null)
                : null;
              const reactions = (reactionsByMessageId.get(msg.id) ?? []).filter(
                (r) => r.groupId === activeRoom.groupId,
              );

              return (
                <ChatMessageItem
                  key={item.key}
                  message={msg}
                  groupId={activeRoom.groupId}
                  currentUserPubkey={normalizedPubkey}
                  isViewerAdmin={isAdmin}
                  adminPubkeySet={adminPubkeySet}
                  referencedMessage={referenced}
                  reactions={reactions}
                  highlighted={highlightedMsgId === msg.id}
                  onNavigate={onNavigate}
                  onReply={handleReplyTo}
                  onJumpToMessage={handleJumpToMessage}
                  onImageClick={(url, alt) => setLightbox({ url, alt })}
                  forumLinkOptions={forumLinkOptions}
                  renderForumPostPreview={renderForumPostPreview}
                  onToggleReaction={(emoji, existingId) =>
                    toggleReaction({
                      groupId: activeRoom.groupId,
                      targetId: msg.id,
                      targetAuthorPubkey: msg.pubkey,
                      emoji,
                      existingReactionEventId: existingId,
                    })
                  }
                  onDeleteOwn={async (id) => {
                    setActionError(null);
                    try {
                      await deleteOwnMessage(id);
                    } catch (err) {
                      setActionError(
                        err instanceof Error ? err.message : 'Failed to delete message.',
                      );
                    }
                  }}
                  onModDelete={async (id) => {
                    setActionError(null);
                    try {
                      await modDeleteMessage(activeRoom.groupId, id, 'Removed by admin');
                    } catch (err) {
                      setActionError(
                        err instanceof Error ? err.message : 'Failed to remove message.',
                      );
                    }
                  }}
                  onModBanUser={async (targetPk) => {
                    setActionError(null);
                    try {
                      await removeUser(activeRoom.groupId, targetPk, {
                        ban: true,
                        reason: 'Removed & banned by admin',
                      });
                    } catch (err) {
                      setActionError(
                        err instanceof Error ? err.message : 'Failed to ban user.',
                      );
                    }
                  }}
                />
              );
            })
          )}
        </div>

        {/* Rich Chat Composer */}
        {canPost ? (
          <form
            className="chatroom-composer"
            data-testid="chatroom-composer"
            onSubmit={(e) => {
              e.preventDefault();
              void handleSend();
            }}
          >
            {replyTarget && (
              <div className="chat-reply-banner" data-testid="chat-reply-banner">
                <div className="chat-reply-banner-text">
                  <span className="mono-micro" style={{ color: 'var(--rust)' }}>
                    REPLYING TO @{getDisplayName(replyTarget.pubkey, replyAuthorProfile)}
                  </span>
                  <span className="chat-reply-banner-snippet">
                    {replyTarget.content.replace(/\s+/g, ' ').trim().slice(0, 100)}
                  </span>
                </div>
                <button
                  type="button"
                  className="btn btn-xs btn-subtle"
                  onClick={() => setReplyTarget(null)}
                  aria-label="Cancel reply"
                >
                  CLEAR ×
                </button>
              </div>
            )}

            {sendError && (
              <div className="callout chat-composer-error" role="alert">
                {sendError}
              </div>
            )}

            <div className="chat-composer-row">
              <div className="chat-composer-field">
                {mentionTrigger && mentionCandidates.length > 0 && (
                  <MentionAutocomplete
                    candidates={mentionCandidates}
                    activeIndex={mentionActiveIdx}
                    query={mentionTrigger.query}
                    onSelect={handleSelectMention}
                    onHover={setMentionActiveIdx}
                  />
                )}

                <textarea
                  ref={composerRef}
                  className="chat-composer-textarea"
                  data-testid="chatroom-composer-input"
                  rows={2}
                  placeholder={`Message #${activeRoom.name}… (@ to mention, Enter to send, Shift+Enter for newline)`}
                  value={draftText}
                  onChange={(e) => {
                    const next = e.target.value;
                    setDraftText(next);
                    syncSelection();
                    updateMentionFromCursor(next, e.target.selectionStart);
                  }}
                  onKeyDown={handleComposerKeyDown}
                  onKeyUp={(e) => {
                    syncSelection();
                    if (
                      e.key === 'ArrowLeft' ||
                      e.key === 'ArrowRight' ||
                      e.key === 'Home' ||
                      e.key === 'End'
                    ) {
                      updateMentionFromCursor(
                        e.currentTarget.value,
                        e.currentTarget.selectionStart,
                      );
                    }
                  }}
                  onClick={(e) => {
                    syncSelection();
                    updateMentionFromCursor(
                      e.currentTarget.value,
                      e.currentTarget.selectionStart,
                    );
                  }}
                  onSelect={syncSelection}
                  onBlur={() => {
                    setTimeout(() => setMentionTrigger(null), 120);
                  }}
                  onPaste={handlePaste}
                  disabled={sending}
                />

                <div className="dm-emoji-anchor" ref={emojiWrapRef}>
                  <button
                    type="button"
                    className={`dm-emoji-btn ${emojiOpen ? 'active' : ''}`}
                    title="Insert emoji"
                    aria-label="Insert emoji"
                    aria-expanded={emojiOpen}
                    onClick={() => setEmojiOpen((o) => !o)}
                    disabled={sending}
                  >
                    ☺
                  </button>
                  {emojiOpen && (
                    <EmojiPicker
                      onSelect={(emoji) => handleInsertEmoji(emoji)}
                      onClose={() => setEmojiOpen(false)}
                    />
                  )}
                </div>
              </div>

              <button
                type="submit"
                className="btn dm-send-btn"
                data-testid="chatroom-send-btn"
                disabled={!draftText.trim() || sending || mediaUploading}
              >
                {sending ? 'SIGNING…' : mediaUploading ? 'UPLOADING…' : 'SEND →'}
              </button>
            </div>

            <div className="chat-composer-media">
              <MediaUploader
                ref={uploaderRef}
                value={draftText}
                onChange={setDraftText}
                disabled={sending}
                onUploadingChange={setMediaUploading}
              />
            </div>

            <div className="dm-composer-hint">
              <span className="dm-composer-hint-left">
                <span className="badge badge-olive">NIP-29 KIND 9</span>
                <span>NIP-70 [&quot;-&quot;] · Stays inside this relay</span>
              </span>
              <span className="dm-composer-kbd">ENTER SEND · SHIFT+ENTER NEWLINE</span>
            </div>
          </form>
        ) : (
          <div className="chatroom-composer-locked">
            <span className="mono-micro muted">
              {isBanned
                ? 'POSTING DISABLED · YOU ARE BANNED FROM THIS CHATROOM'
                : 'JOIN THIS CHATROOM TO SEND MESSAGES'}
            </span>
          </div>
        )}
      </div>

      <ImageLightbox
        url={lightbox?.url ?? null}
        alt={lightbox?.alt}
        onClose={() => setLightbox(null)}
      />
    </div>
  );
}
