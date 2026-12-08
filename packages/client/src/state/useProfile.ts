import { useEffect, useState } from 'react';
import type { UserProfile } from '@scruple-talk/shared';
import { profilePool } from '../lib/profile-pool';

export function useProfile(pubkey: string | null | undefined): UserProfile | null {
  const [, setVersion] = useState(0);

  useEffect(() => {
    const unsub = profilePool.subscribe(() => {
      setVersion((v) => v + 1);
    });
    return unsub;
  }, []);

  useEffect(() => {
    if (pubkey) {
      profilePool.request([pubkey]);
    }
  }, [pubkey]);

  if (!pubkey) return null;
  return profilePool.getCached(pubkey);
}

export function useHydrateProfiles(pubkeys: readonly string[]): void {
  const key = pubkeys.join(',');
  useEffect(() => {
    if (pubkeys.length > 0) {
      profilePool.request(pubkeys);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
}
