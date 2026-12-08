import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  normalizeScrupleAddress,
  type AddressAllocator,
  type AllocatedDepositAddress,
  type ScrupleNetwork,
} from '@scruple-talk/shared';

const execFileAsync = promisify(execFile);

export type CliExecFn = (
  file: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeout: number },
) => Promise<{ stdout: string; stderr: string }>;

export interface CliWalletAddressAllocatorOptions {
  walletPath: string;
  network: ScrupleNetwork;
  scrupleBin?: string;
  passphrase?: string;
  timeoutMs?: number;
  execFn?: CliExecFn;
}

/**
 * Parse `scruple wallet new` stdout into a validated canonical Scruple deposit address.
 * Handles both `[<index>] xsl1:<64-hex>` and Bech32m (`xsl1p...`/`txsl1p...`/`dxsl1p...`) output.
 */
export function parseCliWalletOutput(
  stdout: string,
  network: ScrupleNetwork,
): AllocatedDepositAddress {
  let hdIndex: number | undefined;
  const indexMatch = stdout.match(/\[(\d+)\]\s+([a-zA-Z0-9:]+)/);
  let rawCandidate: string | null = null;

  if (indexMatch) {
    hdIndex = Number.parseInt(indexMatch[1], 10);
    rawCandidate = indexMatch[2].trim();
  } else {
    const legacyMatch = stdout.match(/\b(xsl[12]:[0-9a-fA-F]{64})\b/);
    if (legacyMatch) {
      rawCandidate = legacyMatch[1];
    } else {
      const bech32mMatch = stdout.match(/\b((?:xsl|txsl|dxsl)1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{50,})\b/i);
      if (bech32mMatch) {
        rawCandidate = bech32mMatch[1];
      }
    }
  }

  if (!rawCandidate) {
    throw new Error(`Could not find a Scruple address in CLI output: ${stdout.trim()}`);
  }

  const normalized = normalizeScrupleAddress(rawCandidate, network);
  if (!normalized) {
    throw new Error(
      `Scruple CLI produced an invalid address or mismatched network for "${network}": ${rawCandidate}`,
    );
  }

  return {
    address: normalized.address,
    legacyAddress: normalized.legacyAddress,
    addrHash: normalized.addrHash,
    addrVersion: normalized.addrVersion,
    network: normalized.network,
    ...(hdIndex !== undefined && !Number.isNaN(hdIndex) ? { hdIndex } : {}),
  };
}

export class CliWalletAddressAllocator implements AddressAllocator {
  readonly mode = 'cli-wallet' as const;
  readonly network: ScrupleNetwork;

  private readonly walletPath: string;
  private readonly scrupleBin: string;
  private readonly passphrase?: string;
  private readonly timeoutMs: number;
  private readonly execFn: CliExecFn;
  private mutex: Promise<void> = Promise.resolve();

  constructor(options: CliWalletAddressAllocatorOptions) {
    if (!options.walletPath.trim()) {
      throw new Error('CliWalletAddressAllocator requires a non-empty walletPath.');
    }
    this.walletPath = options.walletPath;
    this.network = options.network;
    this.scrupleBin = options.scrupleBin?.trim() || 'scruple';
    this.passphrase = options.passphrase;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.execFn =
      options.execFn ??
      (async (file, args, opts) => {
        const res = await execFileAsync(file, args, {
          env: opts.env,
          timeout: opts.timeout,
          encoding: 'utf8',
          maxBuffer: 1024 * 1024,
        });
        return { stdout: String(res.stdout), stderr: String(res.stderr) };
      });
  }

  private runSerialized<T>(task: () => Promise<T>): Promise<T> {
    const next = this.mutex.then(task, task);
    this.mutex = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async allocateAddress(_pubkeyHex: string): Promise<AllocatedDepositAddress> {
    return this.runSerialized(async () => {
      const env: NodeJS.ProcessEnv = { ...process.env };
      if (this.passphrase && this.passphrase.length > 0) {
        env.SCRUPLE_PASSPHRASE = this.passphrase;
      }

      const args = ['wallet', 'new', '--wallet', this.walletPath];
      const { stdout } = await this.execFn(this.scrupleBin, args, {
        env,
        timeout: this.timeoutMs,
      });

      return parseCliWalletOutput(stdout, this.network);
    });
  }
}
