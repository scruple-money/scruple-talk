import { generateSecretKey, SimplePool } from 'nostr-tools';
import { BunkerSigner, parseBunkerInput, type BunkerPointer } from 'nostr-tools/nip46';
import {
  ensureProtectedTag,
  hasProtectedTag,
  normalizePubkey,
  type NostrEvent,
  type UnsignedEventTemplate,
} from '@scruple-talk/shared';

export type SignerMode = 'nip07' | 'nip46';

export interface NostrSigner {
  readonly mode: SignerMode;
  getPublicKey(): Promise<string>;
  signEvent(template: UnsignedEventTemplate): Promise<NostrEvent>;
  disconnect(): Promise<void>;
}

export interface WindowNostr {
  getPublicKey(): Promise<string>;
  signEvent(event: UnsignedEventTemplate): Promise<NostrEvent>;
}

declare global {
  interface Window {
    nostr?: WindowNostr;
  }
}

export interface PersistedSignerSession {
  mode: SignerMode;
  bunkerUri?: string;
  clientSecretKeyHex?: string;
  remember?: boolean;
}

const STORAGE_KEY = 'scruple-talk:signer:v1';

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array | null {
  const clean = hex.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(clean)) return null;
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) {
    bytes[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

export function isNip07Available(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.nostr === 'object' &&
    window.nostr !== null &&
    typeof window.nostr.getPublicKey === 'function' &&
    typeof window.nostr.signEvent === 'function'
  );
}

export function validateBunkerUriFormat(input: string): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = input.trim();
  if (!trimmed) {
    return { ok: false, error: 'Enter a bunker:// connection URI or NIP-05 bunker address.' };
  }
  if (trimmed.toLowerCase().startsWith('bunker://')) {
    try {
      const parsed = new URL(trimmed);
      const host = parsed.hostname || parsed.pathname.replace(/^\/+/, '');
      if (!/^[0-9a-fA-F]{64}$/.test(host)) {
        return {
          ok: false,
          error: 'bunker:// URI must contain a valid 64-character hex remote signer pubkey.',
        };
      }
      const relays = parsed.searchParams.getAll('relay').filter((r) => /^wss?:\/\//i.test(r));
      if (relays.length === 0) {
        return {
          ok: false,
          error: 'bunker:// URI must include at least one ?relay=wss://... parameter.',
        };
      }
      return { ok: true, value: trimmed };
    } catch {
      return { ok: false, error: 'Malformed bunker:// URI.' };
    }
  }

  // Also allow user@domain NIP-05 bunker identifiers supported by parseBunkerInput
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
    return { ok: true, value: trimmed };
  }

  return {
    ok: false,
    error: 'Signer URI must start with bunker:// (or be a NIP-05 bunker identifier like name@domain).',
  };
}

export function saveSignerSession(session: PersistedSignerSession): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(STORAGE_KEY);
    window.localStorage.removeItem(STORAGE_KEY);
    const serialized = JSON.stringify(session);
    if (session.mode === 'nip07' || session.remember) {
      window.localStorage.setItem(STORAGE_KEY, serialized);
    } else {
      window.sessionStorage.setItem(STORAGE_KEY, serialized);
    }
  } catch {
    // Ignore storage quota / private browsing errors
  }
}

export function loadSignerSession(): PersistedSignerSession | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw =
      window.sessionStorage.getItem(STORAGE_KEY) ?? window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedSignerSession>;
    if (parsed.mode === 'nip07') {
      return { mode: 'nip07' };
    }
    if (parsed.mode === 'nip46' && typeof parsed.bunkerUri === 'string') {
      return {
        mode: 'nip46',
        bunkerUri: parsed.bunkerUri,
        clientSecretKeyHex:
          typeof parsed.clientSecretKeyHex === 'string' ? parsed.clientSecretKeyHex : undefined,
        remember: Boolean(parsed.remember),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function clearSignerSession(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(STORAGE_KEY);
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore
  }
}

export class Nip07Signer implements NostrSigner {
  readonly mode: SignerMode = 'nip07';
  private cachedPubkey: string | null = null;
  private readonly provider: WindowNostr;

  constructor(provider?: WindowNostr) {
    const resolved = provider ?? (typeof window !== 'undefined' ? window.nostr : undefined);
    if (!resolved || typeof resolved.getPublicKey !== 'function' || typeof resolved.signEvent !== 'function') {
      throw new Error(
        'No NIP-07 Nostr browser extension detected (install Alby, nos2x, or another NIP-07 extension, or sign in via bunker://).',
      );
    }
    this.provider = resolved;
  }

  async getPublicKey(): Promise<string> {
    if (this.cachedPubkey) return this.cachedPubkey;
    const raw = await this.provider.getPublicKey();
    const normalized = normalizePubkey(raw);
    if (!normalized) {
      throw new Error('Browser extension returned an invalid Nostr public key.');
    }
    this.cachedPubkey = normalized;
    return normalized;
  }

  async signEvent(template: UnsignedEventTemplate): Promise<NostrEvent> {
    const signed = await this.provider.signEvent({
      kind: template.kind,
      created_at: template.created_at,
      tags: template.tags.map((t) => [...t]),
      content: template.content,
    });
    if (!signed || typeof signed.id !== 'string' || typeof signed.sig !== 'string') {
      throw new Error('NIP-07 extension returned an invalid signed event.');
    }
    return signed;
  }

  async disconnect(): Promise<void> {
    this.cachedPubkey = null;
  }
}

export interface Nip46ConnectOptions {
  bunkerUri: string;
  clientSecretKeyHex?: string;
  remember?: boolean;
  timeoutMs?: number;
  onStatus?: (message: string) => void;
  onAuthUrl?: (url: string) => void;
}

export class Nip46BunkerSigner implements NostrSigner {
  readonly mode: SignerMode = 'nip46';
  readonly bunkerUri: string;
  readonly clientSecretKeyHex: string;

  private readonly pool: SimplePool;
  private readonly bunker: BunkerSigner;
  private readonly pointer: BunkerPointer;
  private cachedPubkey: string | null = null;

  private constructor(
    bunkerUri: string,
    clientSecretKeyHex: string,
    pool: SimplePool,
    bunker: BunkerSigner,
    pointer: BunkerPointer,
    pubkey: string,
  ) {
    this.bunkerUri = bunkerUri;
    this.clientSecretKeyHex = clientSecretKeyHex;
    this.pool = pool;
    this.bunker = bunker;
    this.pointer = pointer;
    this.cachedPubkey = pubkey;
  }

  static async connect(options: Nip46ConnectOptions): Promise<Nip46BunkerSigner> {
    const check = validateBunkerUriFormat(options.bunkerUri);
    if (!check.ok) {
      throw new Error(check.error);
    }

    options.onStatus?.('Parsing bunker:// connection pointer…');
    const pointer = await parseBunkerInput(check.value);
    if (!pointer || !pointer.pubkey || pointer.relays.length === 0) {
      throw new Error(
        'Could not parse bunker:// URI. Check the pubkey and relay URL(s) and try again.',
      );
    }

    const existingBytes = options.clientSecretKeyHex
      ? hexToBytes(options.clientSecretKeyHex)
      : null;
    const secretKey = existingBytes ?? generateSecretKey();
    const secretKeyHex = bytesToHex(secretKey);
    const timeoutMs = options.timeoutMs ?? 60_000;

    const pool = new SimplePool();
    const bunker = BunkerSigner.fromBunker(secretKey, pointer, {
      pool,
      timeout: timeoutMs,
      onauth: (url: string) => {
        options.onAuthUrl?.(url);
        options.onStatus?.('Approve the connection in your remote signer…');
      },
    });

    try {
      options.onStatus?.('Connecting to remote NIP-46 bunker signer…');
      await bunker.connect();
      options.onStatus?.('Fetching public key from remote signer…');
      const rawPubkey = await bunker.getPublicKey();
      const pubkey = normalizePubkey(rawPubkey);
      if (!pubkey) {
        throw new Error('Remote bunker signer returned an invalid public key.');
      }

      saveSignerSession({
        mode: 'nip46',
        bunkerUri: check.value,
        clientSecretKeyHex: secretKeyHex,
        remember: Boolean(options.remember),
      });

      return new Nip46BunkerSigner(check.value, secretKeyHex, pool, bunker, pointer, pubkey);
    } catch (err) {
      try {
        await bunker.close();
      } catch {
        // ignore
      }
      try {
        pool.close(pointer.relays);
      } catch {
        // ignore
      }
      const rawMsg = err instanceof Error ? err.message : String(err);
      if (/timeout|timed out/i.test(rawMsg)) {
        throw new Error(
          'Remote signer timed out. Ensure your bunker app is online and approved the request.',
        );
      }
      throw new Error(`Bunker connection failed: ${rawMsg}`);
    }
  }

  async getPublicKey(): Promise<string> {
    if (this.cachedPubkey) return this.cachedPubkey;
    const raw = await this.bunker.getPublicKey();
    const normalized = normalizePubkey(raw);
    if (!normalized) {
      throw new Error('Remote bunker returned an invalid public key.');
    }
    this.cachedPubkey = normalized;
    return normalized;
  }

  async signEvent(template: UnsignedEventTemplate): Promise<NostrEvent> {
    try {
      const signed = await this.bunker.signEvent({
        kind: template.kind,
        created_at: template.created_at,
        tags: template.tags.map((t) => [...t]),
        content: template.content,
      });
      return signed as NostrEvent;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/timeout|timed out/i.test(msg)) {
        throw new Error('Remote signer timed out waiting for signature approval.');
      }
      throw new Error(`Remote signer rejected signature: ${msg}`);
    }
  }

  async disconnect(): Promise<void> {
    this.cachedPubkey = null;
    try {
      await this.bunker.close();
    } catch {
      // ignore
    }
    try {
      this.pool.close(this.pointer.relays);
    } catch {
      // ignore
    }
  }
}

/**
 * Signs any forum event guaranteeing the mandatory NIP-70 protected tag `["-"]`
 * is present before signing AND retained on the signed event.
 */
export async function signProtectedEvent(
  signer: NostrSigner,
  template: UnsignedEventTemplate,
): Promise<NostrEvent> {
  const protectedTemplate: UnsignedEventTemplate = {
    kind: template.kind,
    created_at: template.created_at,
    tags: ensureProtectedTag(template.tags),
    content: template.content,
  };
  const signed = await signer.signEvent(protectedTemplate);
  if (!hasProtectedTag(signed)) {
    throw new Error(
      'Signer stripped the mandatory NIP-70 protected tag (["-"]). Scruple Talk only accepts protected events.',
    );
  }
  return signed;
}
