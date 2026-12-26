// @vitest-environment jsdom
import React, { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/components/MediaUploader', () => ({
  MediaUploader: React.forwardRef(() => null),
}));
import {
  buildReplyTemplate,
  buildTopicTemplate,
  extractMentionedPubkeys,
  NOSTR_KINDS,
  pubkeyToNpub,
  type NostrEvent,
  type ParsedReply,
  type ParsedTopic,
  type UserProfile,
} from '@scruple-talk/shared';
import {
  detectMentionTrigger,
  insertTrackedMention,
  materializeTrackedMentions,
  rankMentionCandidates,
  shiftTrackedMentions,
} from '../src/lib/mentions';
import { profilePool } from '../src/lib/profile-pool';
import { PostComposer } from '../src/components/PostComposer';
import {
  applyMarkAllNotificationsRead,
  buildNotifications,
  collectMissingNotificationTopicIds,
  isReplyMentionNotificationForUser,
  isTopicMentionNotificationForUser,
} from '../src/state/NotificationsContext';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ALICE = 'a'.repeat(64);
const BOB = 'b'.repeat(64);
const CAROL = 'c'.repeat(64);
const DAVE = 'd'.repeat(64);
const TOPIC_ID = '1'.repeat(64);
const REPLY_ID = '2'.repeat(64);

function makeProfile(pk: string, name: string, displayName?: string, nip05?: string): UserProfile {
  return {
    pubkey: pk,
    npub: pubkeyToNpub(pk),
    name,
    displayName,
    nip05,
    updatedAt: 1_750_000_000,
  };
}

function makeEvent(
  id: string,
  pubkey: string,
  kind: number,
  content: string,
  tags: string[][],
  createdAt = 1_750_000_100,
): NostrEvent {
  return { id, pubkey, created_at: createdAt, kind, tags, content, sig: '0'.repeat(128) };
}

function setTextareaValue(el: HTMLTextAreaElement, value: string, cursor = value.length): void {
  const nativeSetter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    'value',
  )?.set;
  nativeSetter?.call(el, value);
  el.setSelectionRange(cursor, cursor);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('Forum @mention helpers, templates, composer popout, and notifications', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    container.remove();
  });

  it('detects @ triggers, ignores emails, shifts spans on edit, and materializes to nostr:npub', () => {
    expect(detectMentionTrigger('@', 1)).toEqual({ startIndex: 0, query: '' });
    expect(detectMentionTrigger('hello @ali', 10)).toEqual({ startIndex: 6, query: 'ali' });
    expect(detectMentionTrigger('(@bob', 5)).toEqual({ startIndex: 1, query: 'bob' });
    expect(detectMentionTrigger('foo@bar.com', 11)).toBeNull();
    expect(detectMentionTrigger('hello @bob ', 11)).toBeNull();

    const aliceCandidate = {
      pubkey: ALICE,
      npub: pubkeyToNpub(ALICE),
      displayName: 'Alice Smith',
      handle: 'alice',
      profile: makeProfile(ALICE, 'alice', 'Alice Smith'),
      postCount: 5,
      isThreadParticipant: true,
    };

    const { nextText, nextCursor, nextMentions } = insertTrackedMention(
      'Hey @al',
      7,
      4,
      aliceCandidate,
      [],
    );
    expect(nextText).toBe('Hey @Alice_Smith ');
    expect(nextCursor).toBe('Hey @Alice_Smith '.length);
    expect(nextMentions).toEqual([{ start: 4, end: 16, pubkey: ALICE }]);

    // Prepending text shifts mention range forward
    const shifted = shiftTrackedMentions(nextText, `Yo! ${nextText}`, nextMentions);
    expect(shifted).toEqual([{ start: 8, end: 20, pubkey: ALICE }]);

    // Materializes to canonical nostr:npub1...
    const materialized = materializeTrackedMentions(`Yo! ${nextText}check this`, shifted);
    expect(materialized).toBe(`Yo! Hey nostr:${pubkeyToNpub(ALICE)} check this`);

    // Editing inside the mention token drops it cleanly
    const broken = shiftTrackedMentions(nextText, 'Hey @Alice_Smi ', nextMentions);
    expect(broken).toEqual([]);
  });

  it('ranks thread participants first and matches by name, displayName, nip05, and npub while excluding self', () => {
    const profiles = new Map<string, UserProfile>([
      [ALICE, makeProfile(ALICE, 'alice', 'Alice', 'alice@scruple.money')],
      [BOB, makeProfile(BOB, 'bob', 'Bobby', 'bob@example.com')],
      [CAROL, makeProfile(CAROL, 'carol', 'Carol', 'carol@scruple.money')],
    ]);

    const emptyQuery = rankMentionCandidates({
      query: '',
      memberPubkeys: [ALICE, BOB, CAROL, DAVE],
      getProfile: (pk) => profiles.get(pk) ?? null,
      postCountByAuthor: new Map([
        [ALICE, 20],
        [BOB, 2],
        [CAROL, 10],
      ]),
      priorityPubkeys: new Set([BOB]),
      excludePubkey: DAVE,
    });
    expect(emptyQuery.map((c) => c.pubkey)).toEqual([BOB, ALICE, CAROL]);

    const byNip05 = rankMentionCandidates({
      query: 'scruple.money',
      memberPubkeys: [ALICE, BOB, CAROL],
      getProfile: (pk) => profiles.get(pk) ?? null,
      excludePubkey: null,
    });
    expect(byNip05.map((c) => c.pubkey).sort()).toEqual([ALICE, CAROL].sort());
  });

  it('automatically attaches deduplicated p tags on buildTopicTemplate and buildReplyTemplate while ignoring code blocks', () => {
    const aliceNpub = pubkeyToNpub(ALICE);
    const bobNpub = pubkeyToNpub(BOB);
    const carolNpub = pubkeyToNpub(CAROL);

    const content = `Paging nostr:${bobNpub} and nostr:${carolNpub} (not \`nostr:${aliceNpub}\`)\n\`\`\`\nnostr:${aliceNpub}\n\`\`\``;
    expect(extractMentionedPubkeys(content)).toEqual([BOB, CAROL]);

    const topicTpl = buildTopicTemplate({
      title: 'Roll call',
      categorySlug: 'general-discussion',
      content,
    });
    expect(topicTpl.tags.filter((t) => t[0] === 'p')).toEqual([
      ['p', BOB],
      ['p', CAROL],
    ]);

    const replyTpl = buildReplyTemplate({
      topicId: TOPIC_ID,
      topicAuthorPubkey: ALICE,
      parentId: TOPIC_ID,
      parentAuthorPubkey: ALICE,
      parentKind: 11,
      categorySlug: 'general-discussion',
      relayUrl: 'wss://talk.scruple.money',
      content: `Hey nostr:${aliceNpub} and nostr:${carolNpub}`,
    });
    // Parent author stays first `p` tag and is deduplicated; Carol is appended
    expect(replyTpl.tags.filter((t) => t[0] === 'p')).toEqual([
      ['p', ALICE],
      ['p', CAROL],
    ]);
  });

  it('PostComposer pops out member list on @, inserts mention via Enter, and submits canonical nostr:npub1 URI', async () => {
    const bobProfile = makeProfile(BOB, 'bob', 'Bob Builder');
    const carolProfile = makeProfile(CAROL, 'carol', 'Carol Dev');
    profilePool.setProfile(bobProfile);
    profilePool.setProfile(carolProfile);

    const submittedValues: string[] = [];

    const Harness: React.FC = () => {
      const [val, setVal] = useState('');
      return (
        <PostComposer
          value={val}
          onChange={setVal}
          onSubmit={async (resolved) => {
            submittedValues.push(resolved ?? val);
          }}
          submitLabel="PUBLISH REPLY"
          memberPubkeys={[BOB, CAROL]}
          priorityPubkeys={[BOB]}
        />
      );
    };

    const root = createRoot(container);
    await act(async () => {
      root.render(<Harness />);
    });

    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    expect(textarea).not.toBeNull();

    await act(async () => {
      setTextareaValue(textarea, 'Hi @bo', 6);
    });

    const listbox = container.querySelector('[data-testid="mention-autocomplete"]');
    expect(listbox).not.toBeNull();
    expect(listbox?.textContent).toContain('Bob Builder');

    // Select via Enter key
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(textarea.value).toBe('Hi @Bob_Builder ');
    expect(container.querySelector('[data-testid="mention-autocomplete"]')).toBeNull();

    // Submit form -> materialized nostr:npub1...
    const form = container.querySelector('form') as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(submittedValues).toEqual([`Hi nostr:${pubkeyToNpub(BOB)} `]);

    await act(async () => {
      root.unmount();
    });
  });

  it('builds mention notifications for kind:11 topics and kind:1111 replies without duplicating reply notifications', () => {
    const daveNpub = pubkeyToNpub(DAVE);
    const aliceNpub = pubkeyToNpub(ALICE);

    const topicEvent = makeEvent(
      TOPIC_ID,
      ALICE,
      NOSTR_KINDS.FORUM_TOPIC,
      `Welcome nostr:${daveNpub}!`,
      [
        ['-'],
        ['title', 'Welcome thread'],
        ['t', 'general-discussion'],
        ['p', DAVE],
      ],
      1_750_000_100,
    );
    const topic: ParsedTopic = {
      id: TOPIC_ID,
      pubkey: ALICE,
      createdAt: 1_750_000_100,
      title: 'Welcome thread',
      categorySlug: 'general-discussion',
      content: topicEvent.content,
      event: topicEvent,
    };

    expect(isTopicMentionNotificationForUser({ topic, myPubkey: DAVE })).toBe(true);
    expect(isTopicMentionNotificationForUser({ topic, myPubkey: ALICE })).toBe(false);

    // Bob replies to Alice's topic and explicitly mentions both Alice (topic owner) and Dave (third party)
    const replyEvent = makeEvent(
      REPLY_ID,
      BOB,
      NOSTR_KINDS.FORUM_REPLY,
      `cc nostr:${aliceNpub} and nostr:${daveNpub}`,
      [
        ['-'],
        ['E', TOPIC_ID, 'wss://talk.scruple.money', ALICE],
        ['K', '11'],
        ['P', ALICE],
        ['e', TOPIC_ID, 'wss://talk.scruple.money', ALICE],
        ['k', '11'],
        ['p', ALICE],
        ['p', DAVE],
      ],
      1_750_000_200,
    );
    const reply: ParsedReply = {
      id: REPLY_ID,
      pubkey: BOB,
      createdAt: 1_750_000_200,
      topicId: TOPIC_ID,
      topicAuthorPubkey: ALICE,
      parentId: TOPIC_ID,
      parentKind: 11,
      parentAuthorPubkey: ALICE,
      categorySlug: 'general-discussion',
      content: replyEvent.content,
      event: replyEvent,
    };

    expect(isReplyMentionNotificationForUser({ reply, myPubkey: DAVE, topic })).toBe(true);
    expect(isReplyMentionNotificationForUser({ reply, myPubkey: ALICE, topic })).toBe(true);
    expect(isReplyMentionNotificationForUser({ reply, myPubkey: BOB, topic })).toBe(false);

    // Dave gets both the topic mention and the reply mention
    const daveNotifs = buildNotifications({
      myPubkey: DAVE,
      replies: [reply],
      topicsById: new Map([[TOPIC_ID, topic]]),
      repliesById: new Map([[REPLY_ID, reply]]),
      messagesByPeer: new Map(),
      unreadDmIds: new Set(),
      readState: { readIds: [] },
    });
    expect(daveNotifs.map((n) => ({ id: n.id, kind: n.kind }))).toEqual([
      { id: `mention:${REPLY_ID}`, kind: 'mention' },
      { id: `mention:${TOPIC_ID}`, kind: 'mention' },
    ]);

    // Alice (thread owner explicitly mentioned in reply) gets ONE mention notification, not duplicate reply+mention
    const aliceNotifs = buildNotifications({
      myPubkey: ALICE,
      replies: [reply],
      topicsById: new Map([[TOPIC_ID, topic]]),
      repliesById: new Map([[REPLY_ID, reply]]),
      messagesByPeer: new Map(),
      unreadDmIds: new Set(),
      readState: { readIds: [] },
    });
    expect(aliceNotifs).toHaveLength(1);
    expect(aliceNotifs[0].kind).toBe('mention');
    expect(aliceNotifs[0].id).toBe(`mention:${REPLY_ID}`);

    // Missing topic title is collected for reply mentions too
    expect(
      collectMissingNotificationTopicIds({
        myPubkey: DAVE,
        replies: [reply],
        topicsById: new Map(),
        repliesById: new Map([[REPLY_ID, reply]]),
      }),
    ).toEqual([TOPIC_ID]);

    // Mark all read advances clearedBefore for mention notifications too
    const nextRead = applyMarkAllNotificationsRead({ readIds: [] }, daveNotifs);
    expect(nextRead.clearedBefore).toBe(1_750_000_200);
  });
});
