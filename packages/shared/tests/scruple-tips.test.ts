import { describe, expect, it } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import {
  buildPublicNip10ReplyTemplate,
  buildPublicNip22CommentTemplate,
  buildPublicNoteTemplate,
  buildPublicReactionTemplate,
  computeScrupleTipContextHash,
  decodeLockDescriptor,
  deriveContextNoteSecret,
  encodeP2pkLockDescriptor,
  encodeScashToken,
  encodeStegoPeanut,
  extractStegoPeanutTokens,
  inspectScashToken,
  isTestnetOrLocalMint,
  isValidScrupleMintUrl,
  matchScrupleDiscourse,
  parseKind0MetadataEvent,
  parseNip65RelayListEvent,
  parsePublicThreadReply,
  parseScrupleTipConfigEvent,
  parseScrupleTipEvent,
  safeExcerpt,
  SCRUPLE_TIP_CONFIG_KIND,
  SCRUPLE_TIP_KIND,
  stripVariationSelectorPayloads,
  validateScrupleTipForObserver,
  verifyPublicNostrEvent,
  verifyScrupleTipSalt,
} from '../src/index.js';

const FED_ID = '927995125a1100a2e1ee6d56927995125a1100a2e1ee6d56927995125a1100a2';
const SQISIGN_PK = 'a'.repeat(166);
const SQISIGN_PREV_PK = 'b'.repeat(166);
const SQISIGN_OTHER_PK = 'c'.repeat(166);
const SALT_HEX = '12'.repeat(32);

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

describe('SIP-0002 Scruple Tips (kind:10022 & kind:9322) cryptographic verification', () => {
  it('encodes & strictly decodes P2PK lock descriptor and validates salt-attributed tip', () => {
    const senderSk = generateSecretKey();
    const senderPk = getPublicKey(senderSk);
    const recipientSk = generateSecretKey();
    const recipientPk = getPublicKey(recipientSk);
    const targetEventId = 'd'.repeat(64);

    const lockDesc = encodeP2pkLockDescriptor({
      receiverPkHex: SQISIGN_PK,
      locktime: 0n,
    });
    const decodedLock = decodeLockDescriptor(lockDesc);
    expect(decodedLock?.type).toBe('p2pk');
    if (decodedLock?.type === 'p2pk') {
      expect(decodedLock.receiverPkHex).toBe(SQISIGN_PK);
      expect(decodedLock.locktime).toBe(0n);
      expect(decodedLock.lockHashHex).toHaveLength(64);
    }

    const ctxHash = computeScrupleTipContextHash({
      senderPubkey: senderPk,
      recipientPubkey: recipientPk,
      targetEventId,
    });
    const secret0 = deriveContextNoteSecret(ctxHash, 0, hexToBytes(SALT_HEX));
    const secret1 = deriveContextNoteSecret(ctxHash, 1, hexToBytes(SALT_HEX));

    const token = encodeScashToken({
      fedId: FED_ID,
      gatewayUrl: 'https://scruple.satoshirouter.com',
      notes: [
        { treeId: 0, leafIndex: 10, amount: 10_000n, secret: secret0, lockDesc },
        { treeId: 0, leafIndex: 11, amount: 5_000n, secret: secret1, lockDesc },
      ],
    });

    const inspected = inspectScashToken(token);
    expect(inspected.ok).toBe(true);
    if (!inspected.ok) return;
    expect(inspected.token.totalAmountGrains).toBe(15_000n);
    expect(inspected.token.notes).toHaveLength(2);
    expect(inspected.token.notes[0].commitmentHex).toHaveLength(64);
    expect(inspected.token.notes[0].commitmentHex).not.toBe(
      inspected.token.notes[1].commitmentHex,
    );

    const tipEvent = finalizeEvent(
      {
        kind: SCRUPLE_TIP_KIND,
        created_at: 1798670000,
        tags: [
          ['scash', token],
          ['salt', SALT_HEX],
          ['p', recipientPk],
          ['u', FED_ID, 'https://scruple.satoshirouter.com'],
          ['amount', '999999999'], // spoofed declared tag — decoded token must win!
          ['e', targetEventId, 'wss://relay.primal.net'],
          ['k', '1'],
        ],
        content: 'Great post!',
      },
      senderSk,
    );
    expect(verifyPublicNostrEvent(tipEvent)).toBe(true);

    const parsedTip = parseScrupleTipEvent(tipEvent);
    expect(parsedTip).not.toBeNull();
    if (!parsedTip) return;

    expect(verifyScrupleTipSalt(inspected.token, parsedTip)).toBe(true);

    // Pending when recipient config not yet loaded
    const pending = validateScrupleTipForObserver(parsedTip, null);
    expect(pending.status).toBe('pending_config');
    expect(pending.claimableGrains).toBe(15_000);
    expect(pending.saltVerified).toBe(true);

    // Verified when recipient config matches
    const verified = validateScrupleTipForObserver(parsedTip, {
      validSqisignPks: new Set([SQISIGN_PK]),
      acceptedFedIds: new Set([FED_ID]),
    });
    expect(verified.status).toBe('verified');
    expect(verified.claimableGrains).toBe(15_000);
    expect(verified.decodedAmountGrains).toBe(15_000);
    expect(verified.saltVerified).toBe(true);
    expect(verified.notes).toHaveLength(2);

    // Mismatch when recipient key differs
    const wrongKey = validateScrupleTipForObserver(parsedTip, {
      validSqisignPks: new Set([SQISIGN_OTHER_PK]),
      acceptedFedIds: new Set([FED_ID]),
    });
    expect(wrongKey.status).toBe('mismatch');
    expect(wrongKey.recipientPkMatch).toBe(false);

    // Spoofed sender fails salt verification
    const spoofed = validateScrupleTipForObserver(
      { ...parsedTip, senderPubkey: recipientPk },
      {
        validSqisignPks: new Set([SQISIGN_PK]),
        acceptedFedIds: new Set([FED_ID]),
      },
    );
    expect(spoofed.status).toBe('mismatch');
    expect(spoofed.saltVerified).toBe(false);
  });

  it('excludes refundable locktime > 0 notes from observer claimable tallies', () => {
    const sk = generateSecretKey();
    const pk = getPublicKey(sk);
    const lockDesc = encodeP2pkLockDescriptor({
      receiverPkHex: SQISIGN_PK,
      locktime: 1_900_000_000n,
    });
    const token = encodeScashToken({
      fedId: FED_ID,
      gatewayUrl: 'https://scruple.satoshirouter.com',
      notes: [{ treeId: 0, leafIndex: 1, amount: 25_000n, secret: new Uint8Array(32).fill(7), lockDesc }],
    });
    const ev = finalizeEvent(
      {
        kind: SCRUPLE_TIP_KIND,
        created_at: 1798670001,
        tags: [
          ['scash', token],
          ['p', pk],
          ['u', FED_ID],
        ],
        content: '',
      },
      sk,
    );
    const parsed = parseScrupleTipEvent(ev)!;
    const res = validateScrupleTipForObserver(parsed, {
      validSqisignPks: new Set([SQISIGN_PK]),
      acceptedFedIds: new Set([FED_ID]),
    });
    expect(res.status).toBe('refundable_only');
    expect(res.claimableGrains).toBe(0);
    expect(res.decodedAmountGrains).toBe(25_000);
  });

  it('parses kind:10022 config, legacy kind:0 config, and NIP-65 kind:10002 relay lists', () => {
    const sk = generateSecretKey();
    const cfgEvent = finalizeEvent(
      {
        kind: SCRUPLE_TIP_CONFIG_KIND,
        created_at: 1798670010,
        tags: [
          ['pubkey', SQISIGN_PK],
          ['pubkey_prev', SQISIGN_PREV_PK],
          ['mint', FED_ID, 'https://scruple.satoshirouter.com/'],
          ['relay', 'wss://relay.firewisp.de/'],
          ['relay', 'wss://relay.primal.net'],
        ],
        content: '',
      },
      sk,
    );
    const cfg = parseScrupleTipConfigEvent(cfgEvent);
    expect(cfg).not.toBeNull();
    expect(cfg?.activeSqisignPk).toBe(SQISIGN_PK);
    expect(cfg?.prevSqisignPks).toEqual([SQISIGN_PREV_PK]);
    expect(cfg?.mints).toEqual([{ fedId: FED_ID, url: 'https://scruple.satoshirouter.com' }]);
    expect(cfg?.relays).toEqual(['wss://relay.firewisp.de', 'wss://relay.primal.net']);

    const kind0Event = finalizeEvent(
      {
        kind: 0,
        created_at: 1798670005,
        tags: [],
        content: JSON.stringify({
          name: 'alice',
          display_name: 'Alice ℈',
          nip05: 'alice@scruple.money',
          scruple_pk: SQISIGN_PK,
          scruple_mints: [{ fed_id: FED_ID, url: 'https://scruple.satoshirouter.com' }],
        }),
      },
      sk,
    );
    const meta = parseKind0MetadataEvent(kind0Event);
    expect(meta?.displayName).toBe('Alice ℈');
    expect(meta?.legacyScruplePk).toBe(SQISIGN_PK);
    expect(meta?.legacyScrupleMints).toHaveLength(1);

    const nip65Event = finalizeEvent(
      {
        kind: 10002,
        created_at: 1798670015,
        tags: [
          ['r', 'wss://inbox.example.com', 'read'],
          ['r', 'wss://outbox.example.com', 'write'],
          ['r', 'wss://both.example.com'],
        ],
        content: '',
      },
      sk,
    );
    const nip65 = parseNip65RelayListEvent(nip65Event);
    expect(nip65?.readRelays).toEqual(['wss://inbox.example.com', 'wss://both.example.com']);
    expect(nip65?.writeRelays).toEqual(['wss://outbox.example.com', 'wss://both.example.com']);
  });
});

describe('Public Nostr kind:1 (NIP-10) & kind:1111 (NIP-22) threading + Scruple discourse filter', () => {
  it('builds and parses both kind:1 NIP-10 replies and kind:1111 NIP-22 comments', () => {
    const sk = generateSecretKey();
    const authorPk = getPublicKey(sk);
    const rootId = '1'.repeat(64);
    const parentId = '2'.repeat(64);
    const rootPk = '3'.repeat(64);
    const parentPk = '4'.repeat(64);

    // NIP-10 kind:1 nested reply
    const nip10Tpl = buildPublicNip10ReplyTemplate({
      rootId,
      rootPubkey: rootPk,
      parentId,
      parentPubkey: parentPk,
      relayHint: 'wss://relay.primal.net',
      content: 'Replying via kind 1!',
    });
    expect(nip10Tpl.kind).toBe(1);
    expect(nip10Tpl.tags.some((t) => t[0] === '-')).toBe(false);
    const nip10Ev = finalizeEvent(nip10Tpl, sk);
    const parsed10 = parsePublicThreadReply(nip10Ev);
    expect(parsed10?.kind).toBe(1);
    expect(parsed10?.rootEventId).toBe(rootId);
    expect(parsed10?.parentEventId).toBe(parentId);
    expect(parsed10?.pubkey).toBe(authorPk);

    // NIP-22 kind:1111 comment replying to a kind:1 root or nested kind:1111 comment
    const nip22Tpl = buildPublicNip22CommentTemplate({
      rootId,
      rootKind: 1,
      rootPubkey: rootPk,
      parentId,
      parentKind: 1111,
      parentPubkey: parentPk,
      relayHint: 'wss://relay.ditto.pub',
      content: 'Replying via NIP-22 kind 1111!',
    });
    expect(nip22Tpl.kind).toBe(1111);
    expect(nip22Tpl.tags.some((t) => t[0] === '-')).toBe(false);
    const nip22Ev = finalizeEvent(nip22Tpl, sk);
    const parsed22 = parsePublicThreadReply(nip22Ev);
    expect(parsed22?.kind).toBe(1111);
    expect(parsed22?.rootEventId).toBe(rootId);
    expect(parsed22?.rootKind).toBe(1);
    expect(parsed22?.parentEventId).toBe(parentId);
    expect(parsed22?.parentKind).toBe(1111);

    // Public note & public reaction omit NIP-70 protected tag
    const noteTpl = buildPublicNoteTemplate({ content: 'Mining #scruple on my laptop!' });
    expect(noteTpl.kind).toBe(1);
    expect(noteTpl.tags.some((t) => t[0] === 't' && t[1] === 'scruple')).toBe(true);
    expect(noteTpl.tags.some((t) => t[0] === '-')).toBe(false);

    const reactTpl = buildPublicReactionTemplate({
      targetId: rootId,
      targetPubkey: rootPk,
      targetKind: 1111,
      emoji: '🔥',
    });
    expect(reactTpl.kind).toBe(7);
    expect(reactTpl.tags.some((t) => t[0] === 'k' && t[1] === '1111')).toBe(true);
    expect(reactTpl.tags.some((t) => t[0] === '-')).toBe(false);
  });

  it('matches Scruple discourse accurately while filtering unrelated XML #xsl noise', () => {
    expect(
      matchScrupleDiscourse({
        kind: 1,
        tags: [['t', 'scruple']],
        content: 'Just mined my first block!',
      }),
    ).toBe('hashtag');

    expect(
      matchScrupleDiscourse({
        kind: 1,
        tags: [],
        content: 'Testing Scruple Tips on Scroop with post-quantum eCash!',
      }),
    ).toBe('content');

    expect(
      matchScrupleDiscourse({
        kind: 1,
        tags: [['t', 'xsl']],
        content: 'Converting XML documents with an XSLT stylesheet today.',
      }),
    ).toBeNull();

    expect(
      matchScrupleDiscourse({
        kind: 1,
        tags: [['t', 'xsl']],
        content: 'Earning grains mining ℈ on RandomX!',
      }),
    ).toBe('content');
  });

  it('matches Scruple grains notes and decodes embedded steganographic peanuts while filtering diet/agri noise', () => {
    const bearerToken = encodeScashToken({
      fedId: FED_ID,
      gatewayUrl: 'https://scruple.satoshirouter.com',
      memo: 'Life changing grains!',
      notes: [{ treeId: 0, leafIndex: 5, amount: 20_000n, secret: new Uint8Array(32).fill(9), lockDesc: null }],
    });
    const peanutNote = `Life-changjng grains! ${encodeStegoPeanut('🌾', bearerToken)}`;

    // Decodes peanut cleanly and strips hidden payload without breaking emoji
    const decoded = extractStegoPeanutTokens(peanutNote);
    expect(decoded).toHaveLength(1);
    expect(decoded[0].carrier).toBe('🌾');
    expect(decoded[0].amountGrains).toBe(20_000);
    expect(decoded[0].memo).toBe('Life changing grains!');
    expect(decoded[0].isP2pkLocked).toBe(false);
    expect(stripVariationSelectorPayloads(peanutNote)).toBe('Life-changjng grains! 🌾');
    expect(safeExcerpt(peanutNote, 30)).toBe('Life-changjng grains! 🌾');

    // Matches peanut note even without #scruple
    expect(matchScrupleDiscourse({ kind: 1, tags: [], content: peanutNote })).toBe('content');

    // Matches Scruple community grains phrases
    expect(matchScrupleDiscourse({ kind: 1, tags: [], content: 'the grains must flow' })).toBe('content');
    expect(matchScrupleDiscourse({ kind: 1, tags: [], content: 'Gm gather grains 🌾' })).toBe('content');
    expect(matchScrupleDiscourse({ kind: 1, tags: [['t', 'grains']], content: 'Stacking some more today!' })).toBe('hashtag');
    expect(
      matchScrupleDiscourse(
        { kind: 1, tags: [], content: 'Just got my first grains!' },
        { authorIsTipEnabled: true },
      ),
    ).toBe('content');

    // Rejects food, carnivore, whisky, and agriculture spam
    expect(
      matchScrupleDiscourse({
        kind: 1,
        tags: [['t', 'carnivore']],
        content: 'Avoid seed oils and grains if you want better gut health.',
      }),
    ).toBeNull();
    expect(
      matchScrupleDiscourse({
        kind: 1,
        tags: [],
        content: 'Global Post-Harvest Treatment Products Market for stored grains.',
      }),
    ).toBeNull();
    expect(
      matchScrupleDiscourse({
        kind: 1,
        tags: [['t', 'grains']],
        content: 'Best whole grains bread recipe using organic wheat flour.',
      }),
    ).toBeNull();
    expect(
      matchScrupleDiscourse({
        kind: 1,
        tags: [],
        content: 'Take that rumor with a grain of salt.',
      }),
    ).toBeNull();
  });

  it('rejects testnet and localhost mints in configs, tips, and embedded peanuts', () => {
    const sk = generateSecretKey();
    const pk = getPublicKey(sk);
    const TESTNET_FED = 'b5786e95336b32259468f7fd2ccf0dfed3619d51896bffcddd17a5f4f0028d5f';

    expect(isValidScrupleMintUrl('https://scruple.satoshirouter.com')).toBe(true);
    expect(isValidScrupleMintUrl('https://scruple.grownostr.org')).toBe(true);
    expect(isValidScrupleMintUrl('https://testmint.scruple.money')).toBe(false);
    expect(isValidScrupleMintUrl('http://127.0.0.1:39149')).toBe(false);
    expect(isTestnetOrLocalMint({ fedId: TESTNET_FED })).toBe(true);
    expect(isTestnetOrLocalMint({ url: 'https://testnet.example.com' })).toBe(true);

    // kind:10022 with only testnet mint is rejected
    const testnetCfg = finalizeEvent(
      {
        kind: SCRUPLE_TIP_CONFIG_KIND,
        created_at: 1798670010,
        tags: [
          ['pubkey', SQISIGN_PK],
          ['mint', TESTNET_FED, 'https://testmint.scruple.money'],
        ],
        content: '',
      },
      sk,
    );
    expect(parseScrupleTipConfigEvent(testnetCfg)).toBeNull();

    // kind:9322 testnet tip is rejected
    const lockDesc = encodeP2pkLockDescriptor({ receiverPkHex: SQISIGN_PK, locktime: 0n });
    const testnetTok = encodeScashToken({
      fedId: TESTNET_FED,
      gatewayUrl: 'https://testmint.scruple.money',
      notes: [{ treeId: 0, leafIndex: 1, amount: 100_000n, secret: new Uint8Array(32).fill(3), lockDesc }],
    });
    const testnetTip = finalizeEvent(
      {
        kind: SCRUPLE_TIP_KIND,
        created_at: 1798670020,
        tags: [
          ['scash', testnetTok],
          ['p', pk],
          ['u', TESTNET_FED, 'https://testmint.scruple.money'],
        ],
        content: '',
      },
      sk,
    );
    expect(parseScrupleTipEvent(testnetTip)).toBeNull();

    // Embedded testnet peanut is ignored
    const testnetPeanut = `Testing ${encodeStegoPeanut('🌾', testnetTok)}`;
    expect(extractStegoPeanutTokens(testnetPeanut)).toHaveLength(0);
  });
});
