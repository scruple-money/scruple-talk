import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  extractScashToken,
  isHex64,
  normalizeNetwork,
  validateBearerScashToken,
  type EcashConfigDTO,
  type EcashMintInfoDTO,
  type ScrupleNetwork,
  type ValidatedBearerScashToken,
} from '@scruple-talk/shared';

const execFileAsync = promisify(execFile);

export const DEFAULT_MAINNET_MINT_URL = 'https://scruple.grownostr.org';
export const DEFAULT_ACCEPTED_ECASH_NETWORKS: readonly ScrupleNetwork[] = ['mainnet'];

export interface TrustedEcashMint {
  network: ScrupleNetwork;
  url: string;
  federationId: string | null;
}

export interface EcashRedemptionResult {
  network: ScrupleNetwork;
  federationId: string;
  gatewayUrl: string;
  tokenSha256: string;
  grossGrains: number;
  feeGrains: number;
  netGrains: number;
  receivedNoteId: string | null;
  treeId: number | null;
  leafIndex: number | null;
}

export class EcashRedemptionError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = 'EcashRedemptionError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface EcashRedeemer {
  readonly mode: 'cli' | 'mock';
  readonly enabled: boolean;
  readonly acceptedNetworks: readonly ScrupleNetwork[];
  getConfigDTO(): EcashConfigDTO;
  redeemToken(rawToken: string, requiredGrains: number): Promise<EcashRedemptionResult>;
}

export type EcashCliExecFn = (
  file: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeout: number },
) => Promise<{ stdout: string; stderr: string }>;

export type EcashFetchFn = (
  url: string,
  init?: RequestInit,
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface CliEcashRedeemerOptions {
  acceptedNetworks?: readonly ScrupleNetwork[];
  mints?: readonly TrustedEcashMint[];
  scrupleCashBin?: string;
  walletDirs?: Partial<Record<ScrupleNetwork, string>>;
  passphrases?: Partial<Record<ScrupleNetwork, string>>;
  allowLocalMints?: boolean;
  timeoutMs?: number;
  infoCacheTtlMs?: number;
  execFn?: EcashCliExecFn;
  fetchFn?: EcashFetchFn;
}

interface CachedMintInfo {
  federationId: string;
  network: ScrupleNetwork;
  swapFeeGrains: number;
  fetchedAtMs: number;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function isAllowedMintUrl(rawUrl: string, allowLocalMints: boolean): string | null {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed || trimmed.length > 2048) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  const scheme = parsed.protocol.toLowerCase();
  if (scheme !== 'https:' && scheme !== 'http:') return null;

  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host) return null;

  // Always block cloud metadata & link-local hostnames/IPs
  if (
    host === 'metadata.google.internal' ||
    host === 'metadata.internal' ||
    host === 'metadata' ||
    host.endsWith('.metadata.internal') ||
    host === 'instance-data' ||
    host.startsWith('169.254.') ||
    host.startsWith('[fe80:') ||
    host.startsWith('fe80:') ||
    host === '0.0.0.0'
  ) {
    return null;
  }

  const isLoopback =
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '[::1]';

  if (scheme === 'http:' && !(allowLocalMints && isLoopback)) {
    return null;
  }

  const isPrivateHost =
    isLoopback ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host);

  if (isPrivateHost && !allowLocalMints) {
    return null;
  }

  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

function parseScrupleCashReceiveOutput(stdout: string): {
  receivedNoteId: string | null;
  amountGrains: number;
  treeId: number | null;
  leafIndex: number | null;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    throw new EcashRedemptionError(
      'ecash_redeem_failed',
      'scruple-cash CLI returned malformed JSON output.',
      502,
    );
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new EcashRedemptionError(
      'ecash_redeem_failed',
      'scruple-cash CLI returned an unexpected response.',
      502,
    );
  }
  const obj = parsed as Record<string, unknown>;
  const amountGrains = Number(obj.amount_grains);
  if (!Number.isSafeInteger(amountGrains) || amountGrains <= 0) {
    throw new EcashRedemptionError(
      'ecash_redeem_failed',
      'scruple-cash CLI returned an invalid received amount.',
      502,
    );
  }
  const receivedNoteId =
    typeof obj.received_note_id === 'string' && obj.received_note_id.length > 0
      ? obj.received_note_id
      : null;
  const treeId =
    typeof obj.tree_id === 'number' && Number.isSafeInteger(obj.tree_id) ? obj.tree_id : null;
  const leafIndex =
    typeof obj.leaf_index === 'number' && Number.isSafeInteger(obj.leaf_index)
      ? obj.leaf_index
      : null;
  return { receivedNoteId, amountGrains, treeId, leafIndex };
}

function classifyCliError(err: unknown): EcashRedemptionError {
  const errObj = err as { stderr?: string; stdout?: string; message?: string; code?: string };
  const combined = `${errObj?.stderr ?? ''} ${errObj?.stdout ?? ''} ${errObj?.message ?? ''}`.trim();
  const lower = combined.toLowerCase();

  if (errObj?.code === 'ENOENT') {
    return new EcashRedemptionError(
      'ecash_unavailable',
      'eCash redemption wallet binary (scruple-cash) is not available on this server.',
      503,
    );
  }
  if (
    lower.includes('already spent') ||
    lower.includes('nullifier_already_spent') ||
    lower.includes('4002')
  ) {
    return new EcashRedemptionError(
      'ecash_token_spent',
      'This eCash token has already been spent.',
      409,
    );
  }
  if (lower.includes('nullifier_pending') || lower.includes('4003')) {
    return new EcashRedemptionError(
      'ecash_token_pending',
      'This eCash token is locked in a pending operation.',
      409,
    );
  }
  if (
    lower.includes('invalid') ||
    lower.includes('checksum') ||
    lower.includes('network mismatch') ||
    lower.includes('federation')
  ) {
    return new EcashRedemptionError(
      'invalid_ecash_token',
      'eCash token was rejected by the mint federation.',
      400,
    );
  }
  return new EcashRedemptionError(
    'ecash_redeem_failed',
    'Failed to redeem eCash token with the mint federation. Please try again.',
    502,
  );
}

function isTestnetMintUrl(rawUrl: string): boolean {
  const lower = rawUrl.trim().toLowerCase();
  if (!lower) return false;
  try {
    const host = new URL(lower).hostname;
    return host.includes('testmint') || host.includes('testnet');
  } catch {
    return lower.includes('testmint') || lower.includes('testnet');
  }
}

/**
 * Production SIP-0002 eCash redeemer backed by `scruple-cash` CLI.
 * Accepts **mainnet** (and optionally devnet in local development) trusted mint
 * federations via mandatory STARK swap-on-receipt. Testnet eCash tokens are rejected.
 */
export class CliEcashRedeemer implements EcashRedeemer {
  readonly mode = 'cli' as const;
  readonly enabled = true;
  readonly acceptedNetworks: readonly ScrupleNetwork[];

  private readonly mints: TrustedEcashMint[];
  private readonly scrupleCashBin: string;
  private readonly walletDirs: Record<ScrupleNetwork, string>;
  private readonly passphrases: Partial<Record<ScrupleNetwork, string>>;
  private readonly allowLocalMints: boolean;
  private readonly timeoutMs: number;
  private readonly infoCacheTtlMs: number;
  private readonly execFn: EcashCliExecFn;
  private readonly fetchFn: EcashFetchFn;

  private readonly infoCache = new Map<string, CachedMintInfo>();
  private readonly networkMutexes = new Map<ScrupleNetwork, Promise<void>>();

  constructor(options: CliEcashRedeemerOptions = {}) {
    const filteredNetworks = (options.acceptedNetworks ?? []).filter((n) => n !== 'testnet');
    this.acceptedNetworks =
      filteredNetworks.length > 0
        ? Array.from(new Set(filteredNetworks))
        : [...DEFAULT_ACCEPTED_ECASH_NETWORKS];

    this.allowLocalMints = Boolean(options.allowLocalMints);
    this.scrupleCashBin = options.scrupleCashBin?.trim() || 'scruple-cash';
    this.walletDirs = {
      mainnet: options.walletDirs?.mainnet?.trim() || './data/ecash-mainnet',
      testnet: options.walletDirs?.testnet?.trim() || './data/ecash-testnet',
      devnet: options.walletDirs?.devnet?.trim() || './data/ecash-devnet',
    };
    this.passphrases = { ...(options.passphrases ?? {}) };
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.infoCacheTtlMs = options.infoCacheTtlMs ?? 5 * 60_000;

    this.mints = (options.mints ?? [])
      .map((m): TrustedEcashMint | null => {
        if (m.network === 'testnet') return null;
        const cleanUrl = isAllowedMintUrl(m.url, this.allowLocalMints);
        if (!cleanUrl) return null;
        return {
          network: m.network,
          url: cleanUrl,
          federationId:
            m.federationId && isHex64(m.federationId) ? m.federationId.toLowerCase() : null,
        };
      })
      .filter((m): m is TrustedEcashMint => m !== null && this.acceptedNetworks.includes(m.network));

    this.execFn =
      options.execFn ??
      (async (file, args, opts) => {
        const res = await execFileAsync(file, args, {
          env: opts.env,
          timeout: opts.timeout,
          encoding: 'utf8',
          maxBuffer: 2 * 1024 * 1024,
        });
        return { stdout: String(res.stdout), stderr: String(res.stderr) };
      });

    this.fetchFn =
      options.fetchFn ??
      ((url, init) =>
        fetch(url, {
          ...init,
          redirect: 'error',
          signal: AbortSignal.timeout(10_000),
        }));
  }

  getConfigDTO(): EcashConfigDTO {
    const mints: EcashMintInfoDTO[] = this.mints.map((m) => {
      const cached = this.infoCache.get(m.url);
      return {
        network: m.network,
        url: m.url,
        federationId: m.federationId ?? cached?.federationId ?? null,
      };
    });
    return {
      enabled: this.enabled && this.mints.length > 0,
      acceptedNetworks: [...this.acceptedNetworks],
      mints,
    };
  }

  private runSerialized<T>(network: ScrupleNetwork, task: () => Promise<T>): Promise<T> {
    const prev = this.networkMutexes.get(network) ?? Promise.resolve();
    const next = prev.then(task, task);
    this.networkMutexes.set(
      network,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return next;
  }

  private async fetchMintInfo(mint: TrustedEcashMint): Promise<CachedMintInfo | null> {
    const now = Date.now();
    const cached = this.infoCache.get(mint.url);
    if (cached && now - cached.fetchedAtMs < this.infoCacheTtlMs) {
      return cached;
    }

    try {
      const res = await this.fetchFn(`${mint.url}/v1/info`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) return null;
      const body = (await res.json()) as Record<string, unknown>;
      const fedId =
        typeof body.federation_id === 'string' && isHex64(body.federation_id)
          ? body.federation_id.toLowerCase()
          : null;
      const net = normalizeNetwork(body.network);
      if (!fedId || !net || net !== mint.network) return null;
      const fees = body.fees as Record<string, unknown> | undefined;
      const swapFee =
        fees && typeof fees.swap_fee_grains === 'number' && Number.isSafeInteger(fees.swap_fee_grains)
          ? Math.max(0, fees.swap_fee_grains)
          : 1;
      const info: CachedMintInfo = {
        federationId: fedId,
        network: net,
        swapFeeGrains: swapFee,
        fetchedAtMs: now,
      };
      this.infoCache.set(mint.url, info);
      return info;
    } catch {
      return null;
    }
  }

  private async resolveTrustedFederation(
    token: ValidatedBearerScashToken,
  ): Promise<{ mint: TrustedEcashMint; swapFeeGrains: number }> {
    // 1. Fast path: explicit federationId match or warm cache match
    for (const mint of this.mints) {
      if (mint.federationId && mint.federationId === token.fedId) {
        const cached = this.infoCache.get(mint.url);
        return { mint, swapFeeGrains: cached?.swapFeeGrains ?? 1 };
      }
      const cached = this.infoCache.get(mint.url);
      if (cached && cached.federationId === token.fedId) {
        return { mint, swapFeeGrains: cached.swapFeeGrains };
      }
    }

    // 2. Refresh /v1/info from configured trusted mints (never from untrusted token URL)
    const infos = await Promise.all(
      this.mints.map(async (mint) => ({ mint, info: await this.fetchMintInfo(mint) })),
    );
    for (const { mint, info } of infos) {
      if (info && info.federationId === token.fedId) {
        return { mint, swapFeeGrains: info.swapFeeGrains };
      }
    }

    throw new EcashRedemptionError(
      'untrusted_federation',
      `eCash federation ${token.fedId.slice(0, 12)}… is not on this relay's trusted ${this.acceptedNetworks.join('/')} mint list.`,
      400,
    );
  }

  private buildBaseCliArgs(network: ScrupleNetwork, walletDir: string): string[] {
    const args = ['--network', network, '--wallet-dir', walletDir];
    const passphrase = this.passphrases[network];
    if (passphrase && passphrase.length > 0) {
      args.push('--passphrase', passphrase);
    }
    return args;
  }

  private async ensureWalletInitialized(network: ScrupleNetwork, walletDir: string): Promise<void> {
    if (existsSync(join(walletDir, 'wallet.json'))) {
      return;
    }
    mkdirSync(walletDir, { recursive: true });
    const args = [...this.buildBaseCliArgs(network, walletDir), 'init'];
    try {
      await this.execFn(this.scrupleCashBin, args, {
        env: { ...process.env },
        timeout: this.timeoutMs,
      });
    } catch (err) {
      // Tolerate race if wallet was created concurrently
      if (!existsSync(join(walletDir, 'wallet.json'))) {
        throw classifyCliError(err);
      }
    }
  }

  async redeemToken(rawInput: string, requiredGrains: number): Promise<EcashRedemptionResult> {
    const extracted = extractScashToken(rawInput);
    if (!extracted) {
      throw new EcashRedemptionError(
        'invalid_ecash_token',
        'Provide a valid SIP-0002 Scruple eCash token starting with scashA...',
        400,
      );
    }

    const validated = validateBearerScashToken(extracted);
    if (!validated.ok) {
      throw new EcashRedemptionError(validated.code, validated.error, 400);
    }

    const token = validated.token;
    if (isTestnetMintUrl(token.gatewayUrl)) {
      throw new EcashRedemptionError(
        'unsupported_ecash_network',
        'Testnet eCash tokens are not accepted for admission; please use mainnet Scruple eCash.',
        400,
      );
    }
    const grossGrains = Number(token.totalAmountGrains);
    if (grossGrains < requiredGrains) {
      throw new EcashRedemptionError(
        'insufficient_ecash_amount',
        `eCash token carries ${grossGrains.toLocaleString('en-US')} grains, but admission requires at least ${requiredGrains.toLocaleString('en-US')} grains.`,
        400,
      );
    }

    const { mint, swapFeeGrains } = await this.resolveTrustedFederation(token);
    if (!this.acceptedNetworks.includes(mint.network)) {
      throw new EcashRedemptionError(
        'unsupported_ecash_network',
        `eCash network "${mint.network}" is not accepted by this relay.`,
        400,
      );
    }

    const walletDir = this.walletDirs[mint.network];
    return this.runSerialized(mint.network, async () => {
      await this.ensureWalletInitialized(mint.network, walletDir);
      const args = [...this.buildBaseCliArgs(mint.network, walletDir), 'receive', token.rawToken];
      let stdout: string;
      try {
        const res = await this.execFn(this.scrupleCashBin, args, {
          env: { ...process.env },
          timeout: this.timeoutMs,
        });
        stdout = res.stdout;
      } catch (err) {
        throw classifyCliError(err);
      }

      const received = parseScrupleCashReceiveOutput(stdout);
      const feeGrains = Math.max(0, grossGrains - received.amountGrains);
      if (received.amountGrains + swapFeeGrains < requiredGrains) {
        throw new EcashRedemptionError(
          'insufficient_ecash_amount',
          `Redeemed eCash amount (${received.amountGrains} grains) is below the required admission fee.`,
          400,
        );
      }

      return {
        network: mint.network,
        federationId: token.fedId,
        gatewayUrl: mint.url,
        tokenSha256: sha256Hex(token.rawToken),
        grossGrains,
        feeGrains,
        netGrains: received.amountGrains,
        receivedNoteId: received.receivedNoteId,
        treeId: received.treeId,
        leafIndex: received.leafIndex,
      };
    });
  }
}

export interface MockEcashRedeemerOptions {
  acceptedNetworks?: readonly ScrupleNetwork[];
  mints?: readonly TrustedEcashMint[];
  swapFeeGrains?: number;
}

/**
 * Deterministic in-memory SIP-0002 eCash redeemer for local development and tests.
 * Performs full BLAKE3 token decoding, bearer validation, trusted federation/network checks,
 * amount enforcement, and double-spend nullifier tracking.
 */
export class MockEcashRedeemer implements EcashRedeemer {
  readonly mode = 'mock' as const;
  readonly enabled = true;
  readonly acceptedNetworks: readonly ScrupleNetwork[];

  private readonly mints: TrustedEcashMint[];
  private readonly swapFeeGrains: number;
  private readonly spentNullifiers = new Set<string>();

  constructor(options: MockEcashRedeemerOptions = {}) {
    const filteredNetworks = (options.acceptedNetworks ?? []).filter((n) => n !== 'testnet');
    this.acceptedNetworks =
      filteredNetworks.length > 0
        ? Array.from(new Set(filteredNetworks))
        : [...DEFAULT_ACCEPTED_ECASH_NETWORKS];
    this.swapFeeGrains = Math.max(0, options.swapFeeGrains ?? 1);
    this.mints =
      options.mints && options.mints.length > 0
        ? options.mints.filter((m) => m.network !== 'testnet')
        : [
            {
              network: 'mainnet',
              url: DEFAULT_MAINNET_MINT_URL,
              federationId: '1'.repeat(64),
            },
          ];
  }

  getConfigDTO(): EcashConfigDTO {
    return {
      enabled: true,
      acceptedNetworks: [...this.acceptedNetworks],
      mints: this.mints
        .filter((m) => this.acceptedNetworks.includes(m.network))
        .map((m) => ({
          network: m.network,
          url: m.url,
          federationId: m.federationId,
        })),
    };
  }

  async redeemToken(rawInput: string, requiredGrains: number): Promise<EcashRedemptionResult> {
    const extracted = extractScashToken(rawInput);
    if (!extracted) {
      throw new EcashRedemptionError(
        'invalid_ecash_token',
        'Provide a valid SIP-0002 Scruple eCash token starting with scashA...',
        400,
      );
    }

    const validated = validateBearerScashToken(extracted);
    if (!validated.ok) {
      throw new EcashRedemptionError(validated.code, validated.error, 400);
    }

    const token = validated.token;
    if (isTestnetMintUrl(token.gatewayUrl)) {
      throw new EcashRedemptionError(
        'unsupported_ecash_network',
        'Testnet eCash tokens are not accepted for admission; please use mainnet Scruple eCash.',
        400,
      );
    }
    const grossGrains = Number(token.totalAmountGrains);
    if (grossGrains < requiredGrains) {
      throw new EcashRedemptionError(
        'insufficient_ecash_amount',
        `eCash token carries ${grossGrains.toLocaleString('en-US')} grains, but admission requires at least ${requiredGrains.toLocaleString('en-US')} grains.`,
        400,
      );
    }

    const matchedMint = this.mints.find(
      (m) =>
        this.acceptedNetworks.includes(m.network) &&
        ((m.federationId && m.federationId.toLowerCase() === token.fedId) ||
          (m.federationId === null &&
            m.url.replace(/\/+$/, '').toLowerCase() ===
              token.gatewayUrl.replace(/\/+$/, '').toLowerCase())),
    );

    if (!matchedMint) {
      throw new EcashRedemptionError(
        'untrusted_federation',
        `eCash federation ${token.fedId.slice(0, 12)}… is not on this relay's trusted ${this.acceptedNetworks.join('/')} mint list.`,
        400,
      );
    }

    for (const nf of token.nullifiers) {
      const key = `${token.fedId}:${token.treeId}:${nf}`;
      if (this.spentNullifiers.has(key)) {
        throw new EcashRedemptionError(
          'ecash_token_spent',
          'This eCash token has already been spent.',
          409,
        );
      }
    }

    for (const nf of token.nullifiers) {
      this.spentNullifiers.add(`${token.fedId}:${token.treeId}:${nf}`);
    }

    const feeGrains = Math.min(this.swapFeeGrains, Math.max(0, grossGrains - 1));
    const netGrains = grossGrains - feeGrains;

    return {
      network: matchedMint.network,
      federationId: token.fedId,
      gatewayUrl: matchedMint.url,
      tokenSha256: sha256Hex(token.rawToken),
      grossGrains,
      feeGrains,
      netGrains,
      receivedNoteId: sha256Hex(`mock-note:${token.rawToken}`),
      treeId: token.treeId,
      leafIndex: token.notes[0]?.leafIndex ?? 0,
    };
  }
}

function parseCommaList(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function parseBooleanFlag(raw?: string): boolean | null {
  if (raw === undefined) return null;
  const v = raw.trim().toLowerCase();
  if (v === 'true' || v === '1' || v === 'yes') return true;
  if (v === 'false' || v === '0' || v === 'no') return false;
  return null;
}

export interface CreateEcashRedeemerOptions {
  env?: Record<string, string | undefined>;
  backendMode?: string;
}

export function createEcashRedeemerFromEnv(
  options: CreateEcashRedeemerOptions = {},
): EcashRedeemer | null {
  const env = options.env ?? process.env;
  const enabledFlag = parseBooleanFlag(env.ECASH_ENABLED);
  if (enabledFlag === false) {
    return null;
  }

  const nodeEnv = (env.NODE_ENV ?? 'development').trim().toLowerCase();
  const explicitNetworks = parseCommaList(env.ECASH_ACCEPTED_NETWORKS)
    .map((n) => normalizeNetwork(n))
    .filter((n): n is ScrupleNetwork => n !== null && n !== 'testnet');
  const acceptedNetworks: ScrupleNetwork[] =
    explicitNetworks.length > 0
      ? Array.from(new Set(explicitNetworks))
      : [...DEFAULT_ACCEPTED_ECASH_NETWORKS];

  const allowLocalMints =
    parseBooleanFlag(env.ECASH_ALLOW_LOCAL_MINTS) ??
    (nodeEnv !== 'production' &&
      (options.backendMode === 'mock' || normalizeNetwork(env.SCRUPLE_NETWORK) === 'devnet'));

  const buildMintsForNetwork = (
    network: ScrupleNetwork,
    urlsEnv: string | undefined,
    fedsEnv: string | undefined,
    defaultUrl: string | null,
  ): TrustedEcashMint[] => {
    const urls = parseCommaList(urlsEnv);
    const feds = parseCommaList(fedsEnv)
      .filter((f) => isHex64(f))
      .map((f) => f.toLowerCase());
    const effectiveUrls = urls.length > 0 ? urls : defaultUrl ? [defaultUrl] : [];
    const results: TrustedEcashMint[] = [];
    for (let i = 0; i < effectiveUrls.length; i += 1) {
      results.push({
        network,
        url: effectiveUrls[i],
        federationId: feds.length === 1 && effectiveUrls.length === 1 ? feds[0] : (feds[i] ?? null),
      });
    }
    // If extra federation IDs were supplied beyond URLs, attach them to the first URL
    if (effectiveUrls.length > 0 && feds.length > effectiveUrls.length) {
      for (let i = effectiveUrls.length; i < feds.length; i += 1) {
        results.push({
          network,
          url: effectiveUrls[0],
          federationId: feds[i],
        });
      }
    }
    return results;
  };

  const mints: TrustedEcashMint[] = [];
  if (acceptedNetworks.includes('mainnet')) {
    mints.push(
      ...buildMintsForNetwork(
        'mainnet',
        env.ECASH_MAINNET_MINT_URLS,
        env.ECASH_MAINNET_FEDERATION_IDS,
        DEFAULT_MAINNET_MINT_URL,
      ),
    );
  }
  if (acceptedNetworks.includes('devnet')) {
    mints.push(
      ...buildMintsForNetwork(
        'devnet',
        env.ECASH_DEVNET_MINT_URLS,
        env.ECASH_DEVNET_FEDERATION_IDS,
        null,
      ),
    );
  }

  const explicitMode = env.ECASH_MODE?.trim().toLowerCase();
  const useMock =
    explicitMode === 'mock' ||
    (explicitMode !== 'cli' && options.backendMode === 'mock' && nodeEnv !== 'production');

  if (useMock) {
    // Give mock mode deterministic default federation IDs when none were provided
    const mockMints = mints.map((m) => ({
      ...m,
      federationId:
        m.federationId ?? (m.network === 'mainnet' ? '1'.repeat(64) : '2'.repeat(64)),
    }));
    return new MockEcashRedeemer({ acceptedNetworks, mints: mockMints });
  }

  const sharedPassphrase = env.ECASH_PASSPHRASE;
  return new CliEcashRedeemer({
    acceptedNetworks,
    mints,
    scrupleCashBin: env.ECASH_SCRUPLE_CASH_BIN,
    walletDirs: {
      mainnet: env.ECASH_MAINNET_WALLET_DIR,
      devnet: env.ECASH_DEVNET_WALLET_DIR,
    },
    passphrases: {
      mainnet: env.ECASH_MAINNET_PASSPHRASE ?? sharedPassphrase,
      devnet: env.ECASH_DEVNET_PASSPHRASE ?? sharedPassphrase,
    },
    allowLocalMints,
  });
}
