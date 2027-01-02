import { describe, expect, it } from 'vitest';
import {
  computeAdStatus,
  isSafeAdImageUrl,
  isSafeAdTargetUrl,
  pickNextAdIndex,
} from '../src/index.js';

describe('@scruple-talk/shared — Community Ads helpers', () => {
  it('validates safe destination and image URLs while blocking dangerous schemes', () => {
    expect(isSafeAdTargetUrl('https://explorer.scruple.money')).toBe(true);
    expect(isSafeAdTargetUrl('http://localhost:3001/c/mining')).toBe(true);
    expect(isSafeAdTargetUrl('/c/project-showcase')).toBe(true);
    expect(isSafeAdTargetUrl('/t/abc123')).toBe(true);

    expect(isSafeAdTargetUrl('')).toBe(false);
    expect(isSafeAdTargetUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeAdTargetUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(isSafeAdTargetUrl('vbscript:msgbox(1)')).toBe(false);
    expect(isSafeAdTargetUrl('//evil.example/phish')).toBe(false);
    expect(isSafeAdTargetUrl('https://example.com/\nnewline')).toBe(false);

    expect(isSafeAdImageUrl('')).toBe(true);
    expect(isSafeAdImageUrl('   ')).toBe(true);
    expect(isSafeAdImageUrl('/media/deadbeef.png')).toBe(true);
    expect(isSafeAdImageUrl('https://talk.scruple.money/media/banner.webp')).toBe(true);
    expect(isSafeAdImageUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeAdImageUrl('data:image/svg+xml,<svg onload=alert(1)>')).toBe(false);
  });

  it('computes live, paused, scheduled, and expired statuses accurately', () => {
    const now = 1_750_000_000;
    expect(computeAdStatus({ active: false, startsAt: null, endsAt: null }, now)).toBe('paused');
    expect(computeAdStatus({ active: true, startsAt: null, endsAt: null }, now)).toBe('live');
    expect(computeAdStatus({ active: true, startsAt: now + 60, endsAt: null }, now)).toBe(
      'scheduled',
    );
    expect(computeAdStatus({ active: true, startsAt: now - 120, endsAt: now - 1 }, now)).toBe(
      'expired',
    );
    expect(computeAdStatus({ active: true, startsAt: now - 60, endsAt: now + 60 }, now)).toBe(
      'live',
    );
  });

  it('selects next ad cleanly for sequential, random, and weighted rotation modes', () => {
    expect(pickNextAdIndex([], -1, 'sequential')).toBe(-1);
    expect(pickNextAdIndex([{ weight: 1 }], 0, 'weighted')).toBe(0);

    const ads = [{ weight: 1 }, { weight: 5 }, { weight: 2 }];
    expect(pickNextAdIndex(ads, -1, 'sequential')).toBe(0);
    expect(pickNextAdIndex(ads, 0, 'sequential')).toBe(1);
    expect(pickNextAdIndex(ads, 1, 'sequential')).toBe(2);
    expect(pickNextAdIndex(ads, 2, 'sequential')).toBe(0);

    // Random never immediately repeats current index when length > 1
    for (let cur = 0; cur < ads.length; cur += 1) {
      expect(pickNextAdIndex(ads, cur, 'random', () => 0.0)).not.toBe(cur);
      expect(pickNextAdIndex(ads, cur, 'random', () => 0.99)).not.toBe(cur);
    }

    // Weighted biases toward index 1 (weight 5 vs index 2 weight 2 when currentIndex = 0)
    expect(pickNextAdIndex(ads, 0, 'weighted', () => 0.5)).toBe(1);
    expect(pickNextAdIndex(ads, 0, 'weighted', () => 0.95)).toBe(2);
  });
});
