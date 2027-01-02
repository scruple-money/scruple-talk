import { afterEach, describe, expect, it } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import type {
  AdminAdsResponse,
  AdminCommunityAdDTO,
  AuthChallengeResponse,
  CommunityAdSettingsDTO,
  NostrEvent,
  PublicAdsResponse,
  UnsignedEventTemplate,
} from '@scruple-talk/shared';
import {
  createScrupleTalkServer,
  NIP98_HTTP_AUTH_KIND,
  type ScrupleTalkServerInstance,
} from '../src/index.js';

interface TestUser {
  sk: Uint8Array;
  pk: string;
  sign(template: UnsignedEventTemplate): NostrEvent;
}

function createTestUser(): TestUser {
  const sk = generateSecretKey();
  const pk = getPublicKey(sk);
  return {
    sk,
    pk,
    sign(template: UnsignedEventTemplate): NostrEvent {
      return finalizeEvent(template, sk) as unknown as NostrEvent;
    },
  };
}

function buildNip98Header(user: TestUser, url: string, method: string): string {
  const ev = user.sign({
    kind: NIP98_HTTP_AUTH_KIND,
    created_at: Math.floor(Date.now() / 1000),
    tags: [
      ['u', url],
      ['method', method.toUpperCase()],
    ],
    content: '',
  });
  return `Nostr ${Buffer.from(JSON.stringify(ev), 'utf8').toString('base64')}`;
}

async function loginSessionCookie(baseUrl: string, user: TestUser): Promise<string> {
  const chRes = await fetch(`${baseUrl}/api/auth/challenge`);
  expect(chRes.status).toBe(200);
  const { challenge } = (await chRes.json()) as AuthChallengeResponse;
  const authEv = user.sign({
    kind: NIP98_HTTP_AUTH_KIND,
    created_at: Math.floor(Date.now() / 1000),
    tags: [['challenge', challenge]],
    content: '',
  });
  const sessRes = await fetch(`${baseUrl}/api/auth/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event: authEv }),
  });
  expect(sessRes.status).toBe(200);
  const setCookie = sessRes.headers.get('set-cookie') ?? '';
  const cookiePair = setCookie.split(';')[0];
  expect(cookiePair).toContain('scruple_session=');
  return cookiePair;
}

describe('@scruple-talk/server — Community Project Ads & Admin API', () => {
  const servers: ScrupleTalkServerInstance[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop();
      if (srv) await srv.close();
    }
  });

  it('enforces strict admin-only management, public live filtering, scheduling, reordering, settings, and counters', async () => {
    const admin = createTestUser();
    const member = createTestUser();
    const unpaid = createTestUser();

    const server = await createScrupleTalkServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      nostrDbPath: ':memory:',
      startPoller: false,
      startNostrIndexer: false,
      adminPubkeys: [admin.pk],
      seedPubkeys: [admin.pk, member.pk],
      blossomOptions: { enabled: false },
      paymentOptions: { profileRelays: [], ecashRedeemer: null },
    });
    servers.push(server);

    const base = server.httpUrl;

    // 1. Public GET /api/ads returns empty live rotation without requiring auth
    const initPublicRes = await fetch(`${base}/api/ads`);
    expect(initPublicRes.status).toBe(200);
    const initPublic = (await initPublicRes.json()) as PublicAdsResponse;
    expect(initPublic.enabled).toBe(true);
    expect(initPublic.ads).toEqual([]);

    // 2. Unauthenticated access to /api/admin/ads is rejected with 401
    expect((await fetch(`${base}/api/admin/ads`)).status).toBe(401);
    expect(
      (
        await fetch(`${base}/api/admin/ads`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: 'Sneaky', targetUrl: 'https://example.com' }),
        })
      ).status,
    ).toBe(401);

    // 3. Unpaid user via NIP-98 is rejected with 403 not_whitelisted
    const unpaidUrl = `${base}/api/admin/ads`;
    const unpaidRes = await fetch(unpaidUrl, {
      headers: { Authorization: buildNip98Header(unpaid, unpaidUrl, 'GET') },
    });
    expect(unpaidRes.status).toBe(403);

    // 4. Whitelisted non-admin member (via cookie AND NIP-98) is strictly rejected with 403 admin_required
    const memberCookie = await loginSessionCookie(base, member);
    const memberGetRes = await fetch(`${base}/api/admin/ads`, {
      headers: { Cookie: memberCookie },
    });
    expect(memberGetRes.status).toBe(403);
    expect(((await memberGetRes.json()) as { error: string }).error).toBe('admin_required');

    const memberPostRes = await fetch(`${base}/api/admin/ads`, {
      method: 'POST',
      headers: {
        Cookie: memberCookie,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ title: 'Member Ad', targetUrl: 'https://example.com' }),
    });
    expect(memberPostRes.status).toBe(403);

    const memberSettingsRes = await fetch(`${base}/api/admin/ads/settings`, {
      method: 'PUT',
      headers: {
        Authorization: buildNip98Header(member, `${base}/api/admin/ads/settings`, 'PUT'),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ enabled: false }),
    });
    expect(memberSettingsRes.status).toBe(403);

    // 5. Admin authenticates via session cookie and manages ads end-to-end
    const adminCookie = await loginSessionCookie(base, admin);
    const adminHeaders = {
      Cookie: adminCookie,
      'Content-Type': 'application/json',
    };

    // Validation guards: javascript: URL, banner without image, invalid schedule
    const xssRes = await fetch(`${base}/api/admin/ads`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ title: 'Bad URL', targetUrl: 'javascript:alert(1)' }),
    });
    expect(xssRes.status).toBe(400);

    const bannerNoImgRes = await fetch(`${base}/api/admin/ads`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        title: 'Banner without image',
        targetUrl: 'https://scruple.money',
        layout: 'banner',
      }),
    });
    expect(bannerNoImgRes.status).toBe(400);

    const nowSec = Math.floor(Date.now() / 1000);
    const badScheduleRes = await fetch(`${base}/api/admin/ads`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        title: 'Backwards dates',
        targetUrl: 'https://scruple.money',
        startsAt: nowSec + 3600,
        endsAt: nowSec + 60,
      }),
    });
    expect(badScheduleRes.status).toBe(400);

    // Create 4 ads: 2 live (card + banner), 1 paused, 1 future-scheduled
    const createAd = async (body: Record<string, unknown>): Promise<AdminCommunityAdDTO> => {
      const r = await fetch(`${base}/api/admin/ads`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify(body),
      });
      expect(r.status).toBe(201);
      return ((await r.json()) as { ad: AdminCommunityAdDTO }).ad;
    };

    const ad1 = await createAd({
      title: 'Scruple Explorer',
      tagline: 'Real-time RandomX block & mempool explorer',
      badge: 'EXPLORER',
      targetUrl: 'https://explorer.scruple.money',
      weight: 4,
      active: true,
    });
    const ad2 = await createAd({
      title: 'Scruple Mining Pool',
      tagline: 'Zero-fee community pool',
      badge: 'MINING',
      targetUrl: '/c/mining-pools',
      imageUrl: '/media/pool-banner.png',
      layout: 'banner',
      weight: 2,
      active: true,
    });
    const pausedAd = await createAd({
      title: 'Paused Draft Project',
      targetUrl: 'https://draft.example',
      active: false,
    });
    const futureAd = await createAd({
      title: 'Upcoming Launch',
      targetUrl: 'https://launch.example',
      active: true,
      startsAt: nowSec + 86_400,
    });

    // Public GET /api/ads AND /api/spotlights expose ONLY the 2 currently live ads in order [ad1, ad2]
    const pubAfterCreate = (await (await fetch(`${base}/api/ads`)).json()) as PublicAdsResponse;
    expect(pubAfterCreate.ads.map((a) => a.id)).toEqual([ad1.id, ad2.id]);
    expect(pubAfterCreate.ads[0].badge).toBe('EXPLORER');
    expect(pubAfterCreate.ads[1].layout).toBe('banner');

    const spotlightAlias = (await (
      await fetch(`${base}/api/spotlights`)
    ).json()) as PublicAdsResponse;
    expect(spotlightAlias.ads.map((a) => a.id)).toEqual([ad1.id, ad2.id]);

    // Impressions & clicks increment ONLY live ads (via both /api/ads and /api/spotlights aliases; paused ad ignored)
    expect((await fetch(`${base}/api/ads/${ad1.id}/impression`, { method: 'POST' })).status).toBe(
      204,
    );
    expect((await fetch(`${base}/api/spotlights/${ad1.id}/view`, { method: 'POST' })).status).toBe(
      204,
    );
    expect((await fetch(`${base}/api/spotlights/${ad1.id}/visit`, { method: 'POST' })).status).toBe(
      204,
    );
    expect(
      (await fetch(`${base}/api/ads/${pausedAd.id}/click`, { method: 'POST' })).status,
    ).toBe(204);

    // Admin GET /api/admin/ads returns all 4 ads with accurate statuses & summary counts
    const adminList = (await (
      await fetch(`${base}/api/admin/ads`, { headers: { Cookie: adminCookie } })
    ).json()) as AdminAdsResponse;
    expect(adminList.summary).toEqual({
      totalAds: 4,
      liveAds: 2,
      pausedAds: 1,
      scheduledAds: 1,
      expiredAds: 0,
      totalImpressions: 2,
      totalClicks: 1,
    });
    expect(adminList.ads.find((a) => a.id === pausedAd.id)?.clicks).toBe(0);
    expect(adminList.ads.find((a) => a.id === futureAd.id)?.status).toBe('scheduled');

    // Reorder puts ad2 ahead of ad1
    const reorderRes = await fetch(`${base}/api/admin/ads/reorder`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ orderedIds: [ad2.id, ad1.id] }),
    });
    expect(reorderRes.status).toBe(200);
    const pubReordered = (await (await fetch(`${base}/api/ads`)).json()) as PublicAdsResponse;
    expect(pubReordered.ads.map((a) => a.id)).toEqual([ad2.id, ad1.id]);

    // PATCH ad1: update title and resetStats
    const patchRes = await fetch(`${base}/api/admin/ads/${ad1.id}`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ title: 'Scruple Explorer v2', resetStats: true }),
    });
    expect(patchRes.status).toBe(200);
    const patched = ((await patchRes.json()) as { ad: AdminCommunityAdDTO }).ad;
    expect(patched.title).toBe('Scruple Explorer v2');
    expect(patched.impressions).toBe(0);
    expect(patched.clicks).toBe(0);

    // Master kill-switch via PUT /api/admin/ads/settings hides ads from GET /api/ads
    const settingsRes = await fetch(`${base}/api/admin/ads/settings`, {
      method: 'PUT',
      headers: {
        Authorization: buildNip98Header(admin, `${base}/api/admin/ads/settings`, 'PUT'),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        enabled: false,
        rotationIntervalSeconds: 20,
        rotationMode: 'sequential',
      }),
    });
    expect(settingsRes.status).toBe(200);
    const { settings } = (await settingsRes.json()) as { settings: CommunityAdSettingsDTO };
    expect(settings).toEqual({
      enabled: false,
      rotationIntervalSeconds: 20,
      rotationMode: 'sequential',
    });

    const pubDisabled = (await (await fetch(`${base}/api/ads`)).json()) as PublicAdsResponse;
    expect(pubDisabled.enabled).toBe(false);
    expect(pubDisabled.ads).toEqual([]);

    // DELETE removes ad cleanly (repeat returns 404)
    const delRes = await fetch(`${base}/api/admin/ads/${pausedAd.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    expect(delRes.status).toBe(200);
    const delAgain = await fetch(`${base}/api/admin/ads/${pausedAd.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    expect(delAgain.status).toBe(404);
  });
});
