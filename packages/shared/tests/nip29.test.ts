import { describe, expect, it } from 'vitest';
import { generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import {
  NIP29_GROUP_ID_RE,
  NIP29_METADATA_KINDS,
  NIP29_MODERATION_KINDS,
  NIP29_USER_ACTION_KINDS,
  NOSTR_KINDS,
  buildGroupChatMessageTemplate,
  buildGroupCreateInviteTemplate,
  buildGroupCreateTemplate,
  buildGroupDeleteEventTemplate,
  buildGroupDeleteTemplate,
  buildGroupEditMetadataTemplate,
  buildGroupJoinRequestTemplate,
  buildGroupLeaveRequestTemplate,
  buildGroupPutUserTemplate,
  buildGroupReactionTemplate,
  buildGroupRemoveUserTemplate,
  extractGroupIdTag,
  hasProtectedTag,
  isNip29ChatroomEvent,
  isNip29GroupScopedKind,
  isNip29MetadataKind,
  isNip29ModerationKind,
  isNip29UserActionKind,
  isValidGroupId,
  parseChatMessageEvent,
  parseGroupAdminsEvent,
  parseGroupJoinRequestEvent,
  parseGroupLeaveRequestEvent,
  parseGroupMembersEvent,
  parseGroupMetadataEvent,
  parseGroupModerationEvent,
  parseGroupReactionEvent,
  parseGroupRolesEvent,
  slugifyGroupId,
  type AppConfigResponse,
  type NostrEvent,
  type UnsignedEventTemplate,
} from '../src/index.js';
import { openDatabase, runMigrations } from '../src/db.js';

const skAlice = generateSecretKey();
const pkAlice = getPublicKey(skAlice);
const npubAlice = nip19.npubEncode(pkAlice);

const skBob = generateSecretKey();
const pkBob = getPublicKey(skBob);
const npubBob = nip19.npubEncode(pkBob);
const nprofileBob = nip19.nprofileEncode({ pubkey: pkBob, relays: ['wss://talk.scruple.money'] });

const skRelay = generateSecretKey();
const pkRelay = getPublicKey(skRelay);

function mockEvent(
  tpl: UnsignedEventTemplate,
  pubkey = pkAlice,
  id = 'a'.repeat(64),
): NostrEvent {
  return {
    id,
    pubkey,
    created_at: tpl.created_at,
    kind: tpl.kind,
    tags: tpl.tags,
    content: tpl.content,
    sig: '0'.repeat(128),
  };
}

describe('NIP-29 Event Kinds & Classification Helpers', () => {
  it('defines all NIP-29 kinds on NOSTR_KINDS', () => {
    expect(NOSTR_KINDS.GROUP_CHAT_MESSAGE).toBe(9);
    expect(NOSTR_KINDS.GROUP_PUT_USER).toBe(9000);
    expect(NOSTR_KINDS.GROUP_REMOVE_USER).toBe(9001);
    expect(NOSTR_KINDS.GROUP_EDIT_METADATA).toBe(9002);
    expect(NOSTR_KINDS.GROUP_DELETE_EVENT).toBe(9005);
    expect(NOSTR_KINDS.GROUP_CREATE).toBe(9007);
    expect(NOSTR_KINDS.GROUP_DELETE).toBe(9008);
    expect(NOSTR_KINDS.GROUP_CREATE_INVITE).toBe(9009);
    expect(NOSTR_KINDS.GROUP_JOIN_REQUEST).toBe(9021);
    expect(NOSTR_KINDS.GROUP_LEAVE_REQUEST).toBe(9022);
    expect(NOSTR_KINDS.GROUP_METADATA).toBe(39000);
    expect(NOSTR_KINDS.GROUP_ADMINS).toBe(39001);
    expect(NOSTR_KINDS.GROUP_MEMBERS).toBe(39002);
    expect(NOSTR_KINDS.GROUP_ROLES).toBe(39003);
  });

  it('classifies moderation, user-action, metadata, and group-scoped kinds accurately', () => {
    expect(NIP29_MODERATION_KINDS).toEqual([9000, 9001, 9002, 9005, 9007, 9008, 9009]);
    expect(NIP29_USER_ACTION_KINDS).toEqual([9021, 9022]);
    expect(NIP29_METADATA_KINDS).toEqual([39000, 39001, 39002, 39003]);

    for (const k of NIP29_MODERATION_KINDS) {
      expect(isNip29ModerationKind(k)).toBe(true);
      expect(isNip29UserActionKind(k)).toBe(false);
      expect(isNip29MetadataKind(k)).toBe(false);
      expect(isNip29GroupScopedKind(k)).toBe(true);
    }

    for (const k of NIP29_USER_ACTION_KINDS) {
      expect(isNip29UserActionKind(k)).toBe(true);
      expect(isNip29ModerationKind(k)).toBe(false);
      expect(isNip29MetadataKind(k)).toBe(false);
      expect(isNip29GroupScopedKind(k)).toBe(true);
    }

    for (const k of NIP29_METADATA_KINDS) {
      expect(isNip29MetadataKind(k)).toBe(true);
      expect(isNip29ModerationKind(k)).toBe(false);
      expect(isNip29UserActionKind(k)).toBe(false);
      expect(isNip29GroupScopedKind(k)).toBe(true);
    }

    // Chat message and reserved 9000-9009 range are group-scoped
    expect(isNip29GroupScopedKind(9)).toBe(true);
    expect(isNip29GroupScopedKind(9003)).toBe(true);
    expect(isNip29GroupScopedKind(9004)).toBe(true);
    expect(isNip29GroupScopedKind(9006)).toBe(true);

    // Non-group kinds
    for (const k of [0, 1, 5, 7, 11, 14, 1111, 8999, 9010, 9020, 9023, 38383, 39004, 9000.5]) {
      expect(isNip29GroupScopedKind(k)).toBe(false);
    }

    // Chatroom event classifier includes group-scoped kinds + kind:7 with an h tag
    expect(isNip29ChatroomEvent({ kind: 9, tags: [['h', 'lobby']] })).toBe(true);
    expect(isNip29ChatroomEvent({ kind: 9007, tags: [['h', 'lobby']] })).toBe(true);
    expect(isNip29ChatroomEvent({ kind: 9021, tags: [['h', 'lobby']] })).toBe(true);
    expect(isNip29ChatroomEvent({ kind: 39000, tags: [['d', 'lobby']] })).toBe(true);
    expect(isNip29ChatroomEvent({ kind: 7, tags: [['h', 'lobby'], ['e', 'a'.repeat(64)]] })).toBe(
      true,
    );
    expect(isNip29ChatroomEvent({ kind: 7, tags: [['e', 'a'.repeat(64)]] })).toBe(false);
    expect(isNip29ChatroomEvent({ kind: 11, tags: [['h', 'lobby']] })).toBe(false);
    expect(isNip29ChatroomEvent({ kind: 1111, tags: [['h', 'lobby']] })).toBe(false);
    expect(isNip29ChatroomEvent({ kind: 5, tags: [['h', 'lobby']] })).toBe(false);
  });
});

describe('NIP-29 Group ID Validation, Slugification & Tag Extraction', () => {
  it('validates group IDs against NIP29_GROUP_ID_RE', () => {
    expect(NIP29_GROUP_ID_RE.test('lobby')).toBe(true);
    expect(isValidGroupId('general-chat_01')).toBe(true);
    expect(isValidGroupId('a')).toBe(true);
    expect(isValidGroupId('a'.repeat(64))).toBe(true);

    expect(isValidGroupId('')).toBe(false);
    expect(isValidGroupId('a'.repeat(65))).toBe(false);
    expect(isValidGroupId('UpperCase')).toBe(false);
    expect(isValidGroupId('has space')).toBe(false);
    expect(isValidGroupId('bad/slash')).toBe(false);
    expect(isValidGroupId('bad.dot')).toBe(false);
    expect(isValidGroupId('café')).toBe(false);
    expect(isValidGroupId(null)).toBe(false);
    expect(isValidGroupId(123)).toBe(false);
  });

  it('slugifies arbitrary names into valid NIP-29 group IDs', () => {
    expect(slugifyGroupId('General Chat')).toBe('general-chat');
    expect(slugifyGroupId('  Scruple & Mining Pools!  ')).toBe('scruple-mining-pools');
    expect(slugifyGroupId('Café Lounge — 2026')).toBe('cafe-lounge-2026');
    expect(slugifyGroupId('my_custom_room_2')).toBe('my_custom_room_2');
    expect(slugifyGroupId('---Leading & Trailing---')).toBe('leading-trailing');
    expect(slugifyGroupId('!!!???')).toBe('');

    const longName = `${'a'.repeat(63)} extra words`;
    const slug = slugifyGroupId(longName);
    expect(slug.length).toBeLessThanOrEqual(64);
    expect(slug.endsWith('-')).toBe(false);
    expect(isValidGroupId(slug)).toBe(true);
  });

  it('extracts d tag for 39000-39003 and h tag for all other kinds', () => {
    for (const kind of NIP29_METADATA_KINDS) {
      expect(extractGroupIdTag({ kind, tags: [['d', 'mining-ops'], ['h', 'wrong']] })).toBe(
        'mining-ops',
      );
      expect(extractGroupIdTag({ kind, tags: [['h', 'only-h']] })).toBeNull();
    }

    for (const kind of [9, 7, 9000, 9001, 9002, 9005, 9007, 9008, 9009, 9021, 9022]) {
      expect(extractGroupIdTag({ kind, tags: [['h', 'dev-room'], ['d', 'wrong']] })).toBe(
        'dev-room',
      );
      expect(extractGroupIdTag({ kind, tags: [['d', 'only-d']] })).toBeNull();
    }

    expect(extractGroupIdTag({ kind: 9, tags: [['h', '']] })).toBeNull();
    expect(extractGroupIdTag({ kind: 9, tags: [] })).toBeNull();
  });
});

describe('NIP-29 Event Template Builders (single-relay spec; no NIP-70 ["-"] tag required)', () => {
  it('builds kind:9 chat messages with replies, previous prefixes, mentions, and extraTags without ["-"]', () => {
    const replyId = 'ABCDEF1234567890'.repeat(4);
    const prev1 = '11223344' + 'a'.repeat(56);
    const prev2 = 'AABBCCDD' + 'b'.repeat(56);
    const prevDup = '11223344' + 'f'.repeat(56);

    const tpl = buildGroupChatMessageTemplate({
      groupId: 'scruple-lobby',
      content: `Hey nostr:${nprofileBob}, check \`nostr:${npubAlice}\`!`,
      replyToId: replyId,
      replyToPubkey: npubAlice,
      relayUrl: 'WSS://Talk.Scruple.Money:443/',
      previousEventIds: [prev1, prev2, prevDup, 'short', 'zzzzzzzz'],
      mentionedPubkeys: [pkBob.toUpperCase()],
      extraTags: [
        ['-'],
        ['h', 'spoofed'],
        ['p', pkAlice.toUpperCase()],
        ['r', 'https://scruple.money'],
      ],
      createdAt: 1700000001,
    });

    expect(tpl.kind).toBe(NOSTR_KINDS.GROUP_CHAT_MESSAGE);
    expect(tpl.created_at).toBe(1700000001);
    expect(hasProtectedTag(tpl)).toBe(false);
    // No ["-"] tag and only one ["h", "scruple-lobby"]
    expect(tpl.tags.filter((t) => t[0] === '-')).toHaveLength(0);
    expect(tpl.tags.filter((t) => t[0] === 'h')).toEqual([['h', 'scruple-lobby']]);
    expect(tpl.tags).toContainEqual([
      'q',
      replyId.toLowerCase(),
      'wss://talk.scruple.money',
      pkAlice,
    ]);
    expect(tpl.tags).toContainEqual(['previous', '11223344', 'aabbccdd']);
    expect(tpl.tags).toContainEqual(['r', 'https://scruple.money']);
    expect(tpl.tags).toContainEqual(['client', 'scruple-talk']);

    // Deduplicated normalized p tags (alice from extraTags/replyToPubkey, bob from mention)
    const pTags = tpl.tags.filter((t) => t[0] === 'p').map((t) => t[1]);
    expect(pTags).toEqual([pkAlice, pkBob]);

    // Round-trip via parseChatMessageEvent
    const parsed = parseChatMessageEvent(mockEvent(tpl, pkAlice, 'c'.repeat(64)));
    expect(parsed).not.toBeNull();
    expect(parsed!.groupId).toBe('scruple-lobby');
    expect(parsed!.replyToId).toBe(replyId.toLowerCase());
    expect(parsed!.replyToPubkey).toBe(pkAlice);
    expect(parsed!.replyToRelayUrl).toBe('wss://talk.scruple.money');
    expect(parsed!.previousEventIds).toEqual(['11223344', 'aabbccdd']);
    expect(parsed!.mentionedPubkeys).toEqual([pkAlice, pkBob]);
  });

  it('builds and parses kind:7 group reactions without ["-"]', () => {
    const targetId = '1'.repeat(64);
    const tpl = buildGroupReactionTemplate({
      groupId: 'mining',
      targetId,
      targetAuthorPubkey: npubBob,
      relayUrl: 'ws://localhost:3001/',
      emoji: '⚡',
      createdAt: 1700000002,
    });

    expect(tpl.kind).toBe(NOSTR_KINDS.REACTION);
    expect(hasProtectedTag(tpl)).toBe(false);
    expect(tpl.tags).toEqual([
      ['h', 'mining'],
      ['e', targetId, 'ws://localhost:3001'],
      ['p', pkBob],
      ['k', '9'],
    ]);
    expect(tpl.content).toBe('⚡');

    const parsed = parseGroupReactionEvent(mockEvent(tpl, pkAlice, '2'.repeat(64)));
    expect(parsed).not.toBeNull();
    expect(parsed!.groupId).toBe('mining');
    expect(parsed!.targetId).toBe(targetId);
    expect(parsed!.targetAuthorPubkey).toBe(pkBob);
    expect(parsed!.targetKind).toBe(9);
    expect(parsed!.emoji).toBe('⚡');

    // '+' normalizes to thumbs-up, and non-group kind 7 returns null
    const plusParsed = parseGroupReactionEvent(
      mockEvent({ ...tpl, content: '+' }, pkAlice, '3'.repeat(64)),
    );
    expect(plusParsed?.emoji).toBe('👍');
    expect(
      parseGroupReactionEvent(
        mockEvent({ ...tpl, tags: [['-'], ['e', targetId]] }, pkAlice, '4'.repeat(64)),
      ),
    ).toBeNull();
  });

  it('builds and parses group create (9007) and edit-metadata (9002) templates with all boolean flags', () => {
    const createTpl = buildGroupCreateTemplate({
      groupId: 'core-devs',
      name: '  Core Devs  ',
      about: 'Protocol engineering',
      picture: 'https://talk.scruple.money/media/core.png',
      isPrivate: true,
      isClosed: true,
      isRestricted: false,
      isHidden: false,
      createdAt: 1700000010,
    });

    expect(createTpl.kind).toBe(NOSTR_KINDS.GROUP_CREATE);
    expect(hasProtectedTag(createTpl)).toBe(false);
    expect(createTpl.tags).toEqual([
      ['h', 'core-devs'],
      ['name', 'Core Devs'],
      ['about', 'Protocol engineering'],
      ['picture', 'https://talk.scruple.money/media/core.png'],
      ['private'],
      ['closed'],
      ['unrestricted'],
      ['visible'],
    ]);

    const parsedCreate = parseGroupModerationEvent(mockEvent(createTpl));
    expect(parsedCreate?.action).toBe('create_group');
    expect(parsedCreate?.metadata).toEqual({
      name: 'Core Devs',
      about: 'Protocol engineering',
      picture: 'https://talk.scruple.money/media/core.png',
      isPrivate: true,
      isClosed: true,
      isRestricted: false,
      isHidden: false,
    });

    // Partial edit-metadata omits untouched flags and allows clearing about/picture
    const editTpl = buildGroupEditMetadataTemplate({
      groupId: 'core-devs',
      about: '',
      isPrivate: false,
      isClosed: false,
      isRestricted: true,
      isHidden: true,
      createdAt: 1700000011,
    });
    expect(editTpl.kind).toBe(NOSTR_KINDS.GROUP_EDIT_METADATA);
    expect(hasProtectedTag(editTpl)).toBe(false);
    expect(editTpl.tags).toEqual([
      ['h', 'core-devs'],
      ['about', ''],
      ['public'],
      ['open'],
      ['restricted'],
      ['hidden'],
    ]);

    const parsedEdit = parseGroupModerationEvent(mockEvent(editTpl));
    expect(parsedEdit?.action).toBe('edit_metadata');
    expect(parsedEdit?.metadata).toEqual({
      about: '',
      isPrivate: false,
      isClosed: false,
      isRestricted: true,
      isHidden: true,
    });
  });

  it('builds and parses put-user (9000), remove-user (9001), delete-event (9005), delete-group (9008), and create-invite (9009)', () => {
    const putTpl = buildGroupPutUserTemplate({
      groupId: 'lobby',
      targetPubkey: npubBob,
      roles: ['moderator', 'writer', 'moderator', '  '],
      reason: 'Welcome aboard',
      createdAt: 1700000020,
    });
    expect(putTpl.kind).toBe(NOSTR_KINDS.GROUP_PUT_USER);
    expect(hasProtectedTag(putTpl)).toBe(false);
    expect(putTpl.tags).toEqual([['h', 'lobby'], ['p', pkBob, 'moderator', 'writer']]);
    expect(putTpl.content).toBe('Welcome aboard');

    const parsedPut = parseGroupModerationEvent(mockEvent(putTpl));
    expect(parsedPut).toMatchObject({
      action: 'put_user',
      groupId: 'lobby',
      targetPubkey: pkBob,
      roles: ['moderator', 'writer'],
      reason: 'Welcome aboard',
    });

    const kickTpl = buildGroupRemoveUserTemplate({
      groupId: 'lobby',
      targetPubkey: npubBob,
      reason: 'Temp removal',
    });
    expect(kickTpl.kind).toBe(NOSTR_KINDS.GROUP_REMOVE_USER);
    expect(hasProtectedTag(kickTpl)).toBe(false);
    expect(kickTpl.tags).toEqual([['h', 'lobby'], ['p', pkBob]]);
    expect(parseGroupModerationEvent(mockEvent(kickTpl))).toMatchObject({
      action: 'remove_user',
      targetPubkey: pkBob,
      ban: false,
      reason: 'Temp removal',
    });

    const banTpl = buildGroupRemoveUserTemplate({
      groupId: 'lobby',
      targetPubkey: pkBob.toUpperCase(),
      ban: true,
      reason: 'Spam',
    });
    expect(banTpl.tags).toContainEqual(['ban']);
    expect(parseGroupModerationEvent(mockEvent(banTpl))).toMatchObject({
      action: 'remove_user',
      targetPubkey: pkBob,
      ban: true,
      reason: 'Spam',
    });

    const targetEvtId = 'D'.repeat(64);
    const delEvtTpl = buildGroupDeleteEventTemplate({
      groupId: 'lobby',
      targetEventId: targetEvtId,
      reason: 'Off-topic',
    });
    expect(delEvtTpl.kind).toBe(NOSTR_KINDS.GROUP_DELETE_EVENT);
    expect(hasProtectedTag(delEvtTpl)).toBe(false);
    expect(delEvtTpl.tags).toEqual([['h', 'lobby'], ['e', 'd'.repeat(64)]]);
    expect(parseGroupModerationEvent(mockEvent(delEvtTpl))).toMatchObject({
      action: 'delete_event',
      targetEventId: 'd'.repeat(64),
      targetEventIds: ['d'.repeat(64)],
      reason: 'Off-topic',
    });

    const delGrpTpl = buildGroupDeleteTemplate({
      groupId: 'lobby',
      reason: 'Archived',
    });
    expect(delGrpTpl.kind).toBe(NOSTR_KINDS.GROUP_DELETE);
    expect(hasProtectedTag(delGrpTpl)).toBe(false);
    expect(delGrpTpl.tags).toEqual([['h', 'lobby']]);
    expect(parseGroupModerationEvent(mockEvent(delGrpTpl))).toMatchObject({
      action: 'delete_group',
      groupId: 'lobby',
      reason: 'Archived',
    });

    const invTpl = buildGroupCreateInviteTemplate({
      groupId: 'lobby',
      code: '  SCRUPLE-2026  ',
    });
    expect(invTpl.kind).toBe(NOSTR_KINDS.GROUP_CREATE_INVITE);
    expect(hasProtectedTag(invTpl)).toBe(false);
    expect(invTpl.tags).toEqual([['h', 'lobby'], ['code', 'SCRUPLE-2026']]);
    expect(parseGroupModerationEvent(mockEvent(invTpl))).toMatchObject({
      action: 'create_invite',
      groupId: 'lobby',
      code: 'SCRUPLE-2026',
    });
  });

  it('builds and parses join-request (9021) and leave-request (9022) templates', () => {
    const joinWithCode = buildGroupJoinRequestTemplate({
      groupId: 'vip-room',
      code: 'INV-42',
      reason: 'Hi everyone!',
      createdAt: 1700000030,
    });
    expect(joinWithCode.kind).toBe(NOSTR_KINDS.GROUP_JOIN_REQUEST);
    expect(hasProtectedTag(joinWithCode)).toBe(false);
    expect(joinWithCode.tags).toEqual([['h', 'vip-room'], ['code', 'INV-42']]);
    expect(joinWithCode.content).toBe('Hi everyone!');

    const parsedJoin = parseGroupJoinRequestEvent(mockEvent(joinWithCode, pkBob));
    expect(parsedJoin).toMatchObject({
      groupId: 'vip-room',
      pubkey: pkBob,
      code: 'INV-42',
      reason: 'Hi everyone!',
    });

    const joinNoCode = buildGroupJoinRequestTemplate({ groupId: 'open-room' });
    expect(joinNoCode.tags).toEqual([['h', 'open-room']]);
    expect(parseGroupJoinRequestEvent(mockEvent(joinNoCode, pkBob))?.code).toBeNull();

    const leaveTpl = buildGroupLeaveRequestTemplate({
      groupId: 'vip-room',
      reason: 'Bye!',
      createdAt: 1700000031,
    });
    expect(leaveTpl.kind).toBe(NOSTR_KINDS.GROUP_LEAVE_REQUEST);
    expect(hasProtectedTag(leaveTpl)).toBe(false);
    expect(leaveTpl.tags).toEqual([['h', 'vip-room']]);
    expect(parseGroupLeaveRequestEvent(mockEvent(leaveTpl, pkBob))).toMatchObject({
      groupId: 'vip-room',
      pubkey: pkBob,
      reason: 'Bye!',
    });
  });

  it('rejects invalid group IDs, invalid pubkeys, and missing required inputs in builders', () => {
    expect(() =>
      buildGroupChatMessageTemplate({ groupId: 'Invalid Group!', content: 'hi' }),
    ).toThrow();
    expect(() =>
      buildGroupChatMessageTemplate({
        groupId: 'valid',
        content: 'hi',
        replyToId: 'a'.repeat(64),
        replyToPubkey: 'not-a-pubkey',
      }),
    ).toThrow();
    expect(() =>
      buildGroupReactionTemplate({
        groupId: 'valid',
        targetId: 'a'.repeat(64),
        targetAuthorPubkey: 'bad-pk',
        emoji: '🔥',
      }),
    ).toThrow();
    expect(() =>
      buildGroupPutUserTemplate({ groupId: 'valid', targetPubkey: 'bad-pk' }),
    ).toThrow();
    expect(() =>
      buildGroupRemoveUserTemplate({ groupId: 'BAD', targetPubkey: pkBob }),
    ).toThrow();
    expect(() =>
      buildGroupDeleteEventTemplate({ groupId: 'valid', targetEventId: '   ' }),
    ).toThrow();
    expect(() =>
      buildGroupCreateInviteTemplate({ groupId: 'valid', code: '   ' }),
    ).toThrow();
    expect(() => buildGroupDeleteTemplate({ groupId: '' })).toThrow();
    expect(() => buildGroupJoinRequestTemplate({ groupId: 'NOPE' })).toThrow();
    expect(() => buildGroupLeaveRequestTemplate({ groupId: 'a'.repeat(65) })).toThrow();
  });
});

describe('NIP-29 Relay Metadata & Fallback Parsers (39000–39003, kind 9, moderation)', () => {
  it('parses kind:39000 group metadata with explicit flags and defaults', () => {
    const evt: NostrEvent = {
      id: '1'.repeat(64),
      pubkey: pkRelay,
      created_at: 1700000100,
      kind: NOSTR_KINDS.GROUP_METADATA,
      tags: [
        ['d', 'trading-desk'],
        ['name', 'Trading Desk'],
        ['about', 'P2P desk coordination'],
        ['picture', 'https://talk.scruple.money/media/desk.webp'],
        ['private'],
        ['restricted'],
      ],
      content: '',
      sig: '0'.repeat(128),
    };

    const parsed = parseGroupMetadataEvent(evt);
    expect(parsed).toMatchObject({
      groupId: 'trading-desk',
      pubkey: pkRelay,
      name: 'Trading Desk',
      about: 'P2P desk coordination',
      picture: 'https://talk.scruple.money/media/desk.webp',
      isPrivate: true,
      isClosed: false,
      isRestricted: true,
      isHidden: false,
    });

    // Missing name falls back to groupId
    const minimal = parseGroupMetadataEvent({
      ...evt,
      tags: [['d', 'minimal-room']],
    });
    expect(minimal).toMatchObject({
      groupId: 'minimal-room',
      name: 'minimal-room',
      about: '',
      picture: '',
      isPrivate: false,
      isClosed: false,
      isRestricted: false,
      isHidden: false,
    });

    // Invalid d tag or wrong kind returns null
    expect(parseGroupMetadataEvent({ ...evt, tags: [['d', 'BAD ID']] })).toBeNull();
    expect(parseGroupMetadataEvent({ ...evt, kind: 9 })).toBeNull();
  });

  it('parses kind:39001 admins, kind:39002 members, and kind:39003 roles', () => {
    const adminsEvt: NostrEvent = {
      id: '2'.repeat(64),
      pubkey: pkRelay,
      created_at: 1700000101,
      kind: NOSTR_KINDS.GROUP_ADMINS,
      tags: [
        ['d', 'lobby'],
        ['p', pkAlice.toUpperCase(), 'founder', 'admin'],
        ['p', pkAlice, 'admin', 'moderator'],
        ['p', npubBob, 'moderator'],
        ['p', 'invalid-pk', 'ignored'],
      ],
      content: '',
      sig: '0'.repeat(128),
    };
    const parsedAdmins = parseGroupAdminsEvent(adminsEvt);
    expect(parsedAdmins?.groupId).toBe('lobby');
    expect(parsedAdmins?.admins).toEqual([
      { pubkey: pkAlice, roles: ['founder', 'admin', 'moderator'] },
      { pubkey: pkBob, roles: ['moderator'] },
    ]);

    const membersEvt: NostrEvent = {
      id: '3'.repeat(64),
      pubkey: pkRelay,
      created_at: 1700000102,
      kind: NOSTR_KINDS.GROUP_MEMBERS,
      tags: [
        ['d', 'lobby'],
        ['p', pkAlice],
        ['p', pkBob.toUpperCase()],
        ['p', pkAlice],
      ],
      content: '',
      sig: '0'.repeat(128),
    };
    const parsedMembers = parseGroupMembersEvent(membersEvt);
    expect(parsedMembers?.members).toEqual([pkAlice, pkBob]);

    const rolesEvt: NostrEvent = {
      id: '4'.repeat(64),
      pubkey: pkRelay,
      created_at: 1700000103,
      kind: NOSTR_KINDS.GROUP_ROLES,
      tags: [
        ['d', 'lobby'],
        ['role', 'admin', 'Full group management'],
        ['role', 'moderator', 'Remove messages and users'],
        ['role', 'admin', 'Duplicate ignored'],
        ['role', 'member'],
      ],
      content: '',
      sig: '0'.repeat(128),
    };
    const parsedRoles = parseGroupRolesEvent(rolesEvt);
    expect(parsedRoles?.roles).toEqual([
      { name: 'admin', description: 'Full group management' },
      { name: 'moderator', description: 'Remove messages and users' },
      { name: 'member', description: '' },
    ]);
  });

  it('parses kind:9 fallback e-tag replies and multiple previous tags, and rejects malformed moderation events', () => {
    const legacyReply: NostrEvent = {
      id: '5'.repeat(64),
      pubkey: pkBob,
      created_at: 1700000200,
      kind: NOSTR_KINDS.GROUP_CHAT_MESSAGE,
      tags: [
        ['-'],
        ['h', 'lobby'],
        ['e', '9'.repeat(64), 'wss://talk.scruple.money', 'reply', pkAlice],
        ['previous', '12345678'],
        ['previous', 'abcdef01'],
      ],
      content: 'Replying via legacy e tag',
      sig: '0'.repeat(128),
    };
    const parsed = parseChatMessageEvent(legacyReply);
    expect(parsed?.replyToId).toBe('9'.repeat(64));
    expect(parsed?.replyToRelayUrl).toBe('wss://talk.scruple.money');
    expect(parsed?.replyToPubkey).toBe(pkAlice);
    expect(parsed?.previousEventIds).toEqual(['12345678', 'abcdef01']);

    // Malformed moderation events missing required tags return null
    expect(
      parseGroupModerationEvent({
        ...legacyReply,
        kind: NOSTR_KINDS.GROUP_PUT_USER,
        tags: [['-'], ['h', 'lobby']],
      }),
    ).toBeNull();
    expect(
      parseGroupModerationEvent({
        ...legacyReply,
        kind: NOSTR_KINDS.GROUP_DELETE_EVENT,
        tags: [['-'], ['h', 'lobby']],
      }),
    ).toBeNull();
    expect(
      parseGroupModerationEvent({
        ...legacyReply,
        kind: NOSTR_KINDS.GROUP_CREATE_INVITE,
        tags: [['-'], ['h', 'lobby']],
      }),
    ).toBeNull();
  });
});

describe('AppConfigResponse Backwards Compatibility', () => {
  it('allows omitting or providing optional adminPubkeys and relayPubkey fields', () => {
    const minimal: AppConfigResponse = {
      relayUrl: 'ws://localhost:3001',
      requiredGrains: 5000,
      grainsPerXsl: 100_000_000,
      currencyName: 'Scruple',
      ticker: 'XSL',
      symbol: '℈',
      unitName: 'grain',
      network: 'devnet',
      paymentBackend: 'dev-sim',
      devSimulateEnabled: true,
      categories: [],
      profileRelays: [],
      blossomUrl: '',
      blossomUploadMaxBytes: 0,
    };

    const extended: AppConfigResponse = {
      ...minimal,
      adminPubkeys: [pkAlice],
      relayPubkey: pkRelay,
    };

    expect(minimal.adminPubkeys).toBeUndefined();
    expect(minimal.relayPubkey).toBeUndefined();
    expect(extended.adminPubkeys).toEqual([pkAlice]);
    expect(extended.relayPubkey).toBe(pkRelay);
  });
});

describe('NIP-29 SQLite Schema Migrations (node:sqlite)', () => {
  it('creates nip29 tables & indexes idempotently and enforces ON DELETE CASCADE', () => {
    const db = openDatabase(':memory:');
    runMigrations(db);
    runMigrations(db);

    const tables = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as Array<{ name: string }>
    ).map((r) => r.name);

    expect(tables).toEqual(
      expect.arrayContaining([
        'nip29_groups',
        'nip29_group_members',
        'nip29_group_bans',
        'nip29_group_invites',
      ]),
    );

    const indexes = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name")
        .all() as Array<{ name: string }>
    ).map((r) => r.name);

    expect(indexes).toEqual(
      expect.arrayContaining([
        'idx_nip29_groups_deleted_at',
        'idx_nip29_group_members_pubkey',
        'idx_nip29_group_bans_pubkey',
      ]),
    );

    // Insert group with defaults
    db.prepare(
      `INSERT INTO nip29_groups (group_id, name, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run('lobby', 'General Lobby', pkAlice, 1700000000, 1700000000);

    const groupRow = db
      .prepare('SELECT * FROM nip29_groups WHERE group_id = ?')
      .get('lobby') as Record<string, unknown>;
    expect(groupRow).toMatchObject({
      group_id: 'lobby',
      name: 'General Lobby',
      about: '',
      picture: '',
      is_private: 0,
      is_closed: 0,
      is_restricted: 0,
      is_hidden: 0,
      created_by: pkAlice,
      deleted_at: null,
    });

    // Insert member, ban, and invite
    db.prepare(
      `INSERT INTO nip29_group_members (group_id, pubkey, added_by, added_at)
       VALUES (?, ?, ?, ?)`,
    ).run('lobby', pkAlice, pkAlice, 1700000001);

    db.prepare(
      `INSERT INTO nip29_group_bans (group_id, pubkey, reason, banned_by, banned_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run('lobby', pkBob, 'spam', pkAlice, 1700000002);

    db.prepare(
      `INSERT INTO nip29_group_invites (group_id, code, created_by, created_at, max_uses)
       VALUES (?, ?, ?, ?, ?)`,
    ).run('lobby', 'INVITE-1', pkAlice, 1700000003, 5);

    const memberRow = db
      .prepare('SELECT roles_json FROM nip29_group_members WHERE group_id = ? AND pubkey = ?')
      .get('lobby', pkAlice) as { roles_json: string };
    expect(memberRow.roles_json).toBe('[]');

    const inviteRow = db
      .prepare('SELECT max_uses, uses, revoked FROM nip29_group_invites WHERE group_id = ? AND code = ?')
      .get('lobby', 'INVITE-1') as { max_uses: number; uses: number; revoked: number };
    expect(inviteRow).toEqual({ max_uses: 5, uses: 0, revoked: 0 });

    // Deleting parent group cascades to members, bans, and invites
    db.prepare('DELETE FROM nip29_groups WHERE group_id = ?').run('lobby');

    expect(
      (db.prepare('SELECT COUNT(*) AS c FROM nip29_group_members').get() as { c: number }).c,
    ).toBe(0);
    expect(
      (db.prepare('SELECT COUNT(*) AS c FROM nip29_group_bans').get() as { c: number }).c,
    ).toBe(0);
    expect(
      (db.prepare('SELECT COUNT(*) AS c FROM nip29_group_invites').get() as { c: number }).c,
    ).toBe(0);

    db.close();
  });
});
