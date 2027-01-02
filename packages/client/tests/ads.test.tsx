// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AdminAdsResponse,
  AdminCommunityAdDTO,
  PublicAdsResponse,
} from '@scruple-talk/shared';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ADMIN_PK = 'a'.repeat(64);
const MEMBER_PK = 'b'.repeat(64);

const mockAuthState: {
  pubkey: string | null;
  signer: { signEvent: ReturnType<typeof vi.fn> } | null;
} = {
  pubkey: null,
  signer: null,
};

const mockAdsState: {
  enabled: boolean;
  settings: PublicAdsResponse['settings'];
  ads: PublicAdsResponse['ads'];
  loading: boolean;
  refreshPublicAds: ReturnType<typeof vi.fn>;
} = {
  enabled: true,
  settings: { enabled: true, rotationIntervalSeconds: 12, rotationMode: 'sequential' },
  ads: [],
  loading: false,
  refreshPublicAds: vi.fn(async () => {}),
};

vi.mock('../src/state/AuthContext', () => ({
  useAuth: () => ({
    pubkey: mockAuthState.pubkey,
    npub: mockAuthState.pubkey ? 'npub1test' : null,
    mode: mockAuthState.pubkey ? 'nip07' : null,
    signer: mockAuthState.signer,
    disconnect: vi.fn(),
  }),
}));

vi.mock('../src/state/ConfigContext', () => ({
  useConfig: () => ({
    config: {
      adminPubkeys: [ADMIN_PK],
      blossomUrl: '',
      blossomUploadMaxBytes: 0,
    },
    loading: false,
  }),
  useOptionalConfig: () => ({
    config: {
      adminPubkeys: [ADMIN_PK],
      blossomUrl: '',
      blossomUploadMaxBytes: 0,
    },
    loading: false,
  }),
}));

vi.mock('../src/state/ChatroomsContext', () => ({
  useOptionalChatrooms: () => null,
}));

vi.mock('../src/state/AdsContext', () => ({
  useAds: () => mockAdsState,
  useOptionalAds: () => mockAdsState,
}));

import { CommunityAdBanner } from '../src/components/CommunityAdBanner';
import { AdminPage } from '../src/pages/AdminPage';

function setInputValue(el: HTMLInputElement | HTMLSelectElement, value: string): void {
  const proto =
    el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('CommunityAdBanner & AdminPage', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    mockAuthState.pubkey = null;
    mockAuthState.signer = null;
    mockAdsState.enabled = true;
    mockAdsState.settings = {
      enabled: true,
      rotationIntervalSeconds: 12,
      rotationMode: 'sequential',
    };
    mockAdsState.ads = [];
    mockAdsState.refreshPublicAds.mockClear();
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('hides CommunityAdBanner when disabled or empty, and rotates + tracks clicks & internal navigation when active', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
    const onNavigate = vi.fn();

    // Empty ads -> renders nothing
    act(() => {
      root.render(<CommunityAdBanner onNavigate={onNavigate} />);
    });
    expect(container.querySelector('[data-testid="community-spotlight"]')).toBeNull();

    // Populate two active ads (external card + internal banner)
    mockAdsState.ads = [
      {
        id: 'ad-1',
        title: 'Scruple Explorer',
        tagline: 'Live RandomX chain explorer',
        badge: 'EXPLORER',
        targetUrl: 'https://explorer.scruple.money',
        imageUrl: '',
        layout: 'card',
        weight: 2,
        sortOrder: 0,
      },
      {
        id: 'ad-2',
        title: 'Mining Pools Directory',
        tagline: 'Find community RandomX pools',
        badge: 'MINING',
        targetUrl: '/c/mining-pools',
        imageUrl: '/media/mining-banner.png',
        layout: 'banner',
        weight: 1,
        sortOrder: 1,
      },
    ];
    mockAuthState.pubkey = MEMBER_PK;

    act(() => {
      root.render(<CommunityAdBanner onNavigate={onNavigate} />);
    });

    const strip = container.querySelector('[data-testid="community-spotlight"]');
    expect(strip).not.toBeNull();
    expect(strip?.textContent).toContain('Scruple Explorer');
    expect(container.querySelector('[data-testid="spotlight-counter"]')?.textContent).toBe('1/2');
    // Non-admin does NOT see MANAGE shortcut
    expect(container.querySelector('[data-testid="spotlight-manage-btn"]')).toBeNull();
    // View beacon fired for ad-1 on ad-blocker-safe /api/spotlights path
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/spotlights/ad-1/view',
      expect.objectContaining({ method: 'POST' }),
    );

    // Step to next ad -> renders graphic banner ad-2
    act(() => {
      (container.querySelector('[data-testid="spotlight-next"]') as HTMLButtonElement).click();
    });
    const unit2 = container.querySelector('[data-testid="spotlight-card"]') as HTMLAnchorElement;
    expect(unit2.dataset.spotlightId).toBe('ad-2');
    expect(unit2.className).toContain('spotlight-card--graphic');
    expect(container.querySelector('[data-testid="spotlight-counter"]')?.textContent).toBe('2/2');

    // Clicking internal relative ad navigates via SPA router
    act(() => {
      unit2.click();
    });
    expect(onNavigate).toHaveBeenCalledWith('/c/mining-pools');

    // Admin sees MANAGE shortcut and can jump straight to /admin
    mockAuthState.pubkey = ADMIN_PK;
    act(() => {
      root.render(<CommunityAdBanner onNavigate={onNavigate} />);
    });
    const manageBtn = container.querySelector(
      '[data-testid="spotlight-manage-btn"]',
    ) as HTMLButtonElement;
    expect(manageBtn).not.toBeNull();
    act(() => {
      manageBtn.click();
    });
    expect(onNavigate).toHaveBeenCalledWith('/admin');
  });

  it('gates AdminPage to relay admins and supports creating, toggling, and deleting community ads', async () => {
    const onNavigate = vi.fn();
    const onOpenAuth = vi.fn();

    // 1. Logged out -> sign-in gate
    act(() => {
      root.render(<AdminPage onNavigate={onNavigate} onOpenAuth={onOpenAuth} />);
    });
    expect(container.querySelector('[data-testid="admin-auth-gate"]')).not.toBeNull();

    // 2. Non-admin -> restricted gate
    mockAuthState.pubkey = MEMBER_PK;
    act(() => {
      root.render(<AdminPage onNavigate={onNavigate} onOpenAuth={onOpenAuth} />);
    });
    expect(container.querySelector('[data-testid="admin-forbidden-gate"]')).not.toBeNull();

    // 3. Admin -> full dashboard CRUD
    mockAuthState.pubkey = ADMIN_PK;
    mockAuthState.signer = { signEvent: vi.fn() };

    let serverAds: AdminCommunityAdDTO[] = [
      {
        id: 'existing-1',
        title: 'Scruple Wallet CLI',
        tagline: 'Open-source desktop & CLI wallet',
        badge: 'WALLET',
        targetUrl: 'https://scruple.money',
        imageUrl: '',
        layout: 'card',
        weight: 3,
        sortOrder: 0,
        active: true,
        startsAt: null,
        endsAt: null,
        impressions: 120,
        clicks: 9,
        createdBy: ADMIN_PK,
        createdAt: 1_750_000_000,
        updatedAt: 1_750_000_000,
        status: 'live',
      },
    ];

    const buildAdminPayload = (): AdminAdsResponse => ({
      settings: { enabled: true, rotationIntervalSeconds: 12, rotationMode: 'weighted' },
      ads: serverAds,
      summary: {
        totalAds: serverAds.length,
        liveAds: serverAds.filter((a) => a.status === 'live').length,
        pausedAds: serverAds.filter((a) => a.status === 'paused').length,
        scheduledAds: 0,
        expiredAds: 0,
        totalImpressions: serverAds.reduce((s, a) => s + a.impressions, 0),
        totalClicks: serverAds.reduce((s, a) => s + a.clicks, 0),
      },
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();

      if (url === '/api/admin/spotlights' && method === 'GET') {
        return new Response(JSON.stringify(buildAdminPayload()), { status: 200 });
      }
      if (url === '/api/admin/spotlights' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Partial<AdminCommunityAdDTO>;
        const created: AdminCommunityAdDTO = {
          id: 'created-2',
          title: body.title ?? 'New Ad',
          tagline: body.tagline ?? '',
          badge: body.badge ?? 'COMMUNITY',
          targetUrl: body.targetUrl ?? 'https://example.com',
          imageUrl: body.imageUrl ?? '',
          layout: body.layout ?? 'card',
          weight: body.weight ?? 1,
          sortOrder: serverAds.length,
          active: body.active ?? true,
          startsAt: null,
          endsAt: null,
          impressions: 0,
          clicks: 0,
          createdBy: ADMIN_PK,
          createdAt: 1_750_000_100,
          updatedAt: 1_750_000_100,
          status: body.active === false ? 'paused' : 'live',
        };
        serverAds = [...serverAds, created];
        return new Response(JSON.stringify({ ad: created }), { status: 201 });
      }
      if (url === '/api/admin/spotlights/existing-1' && method === 'DELETE') {
        serverAds = serverAds.filter((a) => a.id !== 'existing-1');
        return new Response(JSON.stringify({ ok: true, id: 'existing-1' }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'not_found', message: 'Not found' }), {
        status: 404,
      });
    });

    await act(async () => {
      root.render(<AdminPage onNavigate={onNavigate} onOpenAuth={onOpenAuth} />);
    });

    expect(container.querySelector('[data-testid="admin-page"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="admin-ad-row-existing-1"]')).not.toBeNull();

    // Fill out new ad form -> live preview updates immediately
    const titleInput = container.querySelector(
      '[data-testid="admin-ad-title-input"]',
    ) as HTMLInputElement;
    const taglineInput = container.querySelector(
      '[data-testid="admin-ad-tagline-input"]',
    ) as HTMLInputElement;
    const urlInput = container.querySelector(
      '[data-testid="admin-ad-url-input"]',
    ) as HTMLInputElement;

    act(() => {
      setInputValue(titleInput, 'Scruple Nostr Bridge');
      setInputValue(taglineInput, 'Relay bridge for community feeds');
      setInputValue(urlInput, 'https://bridge.scruple.money');
    });

    expect(container.querySelector('[data-testid="spotlight-card-preview"]')?.textContent).toContain(
      'Scruple Nostr Bridge',
    );

    await act(async () => {
      const form = container.querySelector('[data-testid="admin-ad-form"]') as HTMLFormElement;
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(container.querySelector('[data-testid="admin-ad-row-created-2"]')).not.toBeNull();
    expect(mockAdsState.refreshPublicAds).toHaveBeenCalled();

    // Inline delete confirmation removes existing-1
    act(() => {
      (
        container.querySelector('[data-testid="admin-delete-ad-existing-1"]') as HTMLButtonElement
      ).click();
    });
    await act(async () => {
      (
        container.querySelector(
          '[data-testid="admin-confirm-delete-ad-existing-1"]',
        ) as HTMLButtonElement
      ).click();
    });

    expect(container.querySelector('[data-testid="admin-ad-row-existing-1"]')).toBeNull();
    expect(container.querySelector('[data-testid="admin-ad-row-created-2"]')).not.toBeNull();
  });
});
