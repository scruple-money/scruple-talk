export type ScrupleNetwork = 'mainnet' | 'testnet' | 'devnet';

export const GRAINS_PER_XSL = 100_000_000n;
export const GRAINS_PER_XSL_NUMBER = 100_000_000;
export const DEFAULT_MIN_PAYMENT_GRAINS = 5_000n;
export const DEFAULT_MIN_PAYMENT_GRAINS_NUMBER = 5_000;
export const SCRUPLE_SYMBOL = '℈';
export const SCRUPLE_TICKER = 'XSL';

const BECH32M_CONST = 0x2bc8_30a3;
const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const BECH32_GEN = [0x3b6a_57b2, 0x2650_8e6d, 0x1ea1_19fa, 0x3d42_33dd, 0x2a14_62b3] as const;

const HRP_TO_NETWORK: Record<string, ScrupleNetwork> = {
  xsl: 'mainnet',
  txsl: 'testnet',
  dxsl: 'devnet',
};

const NETWORK_TO_HRP: Record<ScrupleNetwork, string> = {
  mainnet: 'xsl',
  testnet: 'txsl',
  devnet: 'dxsl',
};

export function isHex64(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-fA-F]{64}$/.test(value);
}

export function normalizeNetwork(network: unknown): ScrupleNetwork | null {
  if (typeof network !== 'string') return null;
  const key = network.trim().toLowerCase();
  if (key === 'mainnet' || key === 'testnet' || key === 'devnet') {
    return key;
  }
  return null;
}

export function networkAddressHrp(network: ScrupleNetwork): string {
  return NETWORK_TO_HRP[network];
}

function bech32Polymod(values: number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = (((chk & 0x01ff_ffff) << 5) ^ v) >>> 0;
    for (let i = 0; i < 5; i += 1) {
      if ((top >>> i) & 1) {
        chk = (chk ^ BECH32_GEN[i]) >>> 0;
      }
    }
  }
  return chk >>> 0;
}

function bech32HrpExpand(hrp: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < hrp.length; i += 1) {
    out.push(hrp.charCodeAt(i) >>> 5);
  }
  out.push(0);
  for (let i = 0; i < hrp.length; i += 1) {
    out.push(hrp.charCodeAt(i) & 31);
  }
  return out;
}

function bech32mCreateChecksum(hrp: string, data: number[]): number[] {
  const values = [...bech32HrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0];
  const polymod = (bech32Polymod(values) ^ BECH32M_CONST) >>> 0;
  const checksum: number[] = [];
  for (let i = 0; i < 6; i += 1) {
    checksum.push((polymod >>> (5 * (5 - i))) & 31);
  }
  return checksum;
}

function bech32mVerifyChecksum(hrp: string, data: number[]): boolean {
  return bech32Polymod([...bech32HrpExpand(hrp), ...data]) === BECH32M_CONST;
}

function convertBits(
  data: number[],
  fromBits: number,
  toBits: number,
  pad: boolean,
): { ok: true; bytes: number[] } | { ok: false; error: string } {
  let acc = 0;
  let bits = 0;
  const maxv = (1 << toBits) - 1;
  const maxAcc = (1 << (fromBits + toBits - 1)) - 1;
  const out: number[] = [];
  for (const val of data) {
    if (!Number.isInteger(val) || val < 0 || val >> fromBits !== 0) {
      return { ok: false, error: 'Invalid base32 value in Bech32m address.' };
    }
    acc = ((acc << fromBits) | val) & maxAcc;
    bits += fromBits;
    while (bits >= toBits) {
      bits -= toBits;
      out.push((acc >>> bits) & maxv);
    }
  }
  if (pad) {
    if (bits > 0) {
      out.push((acc << (toBits - bits)) & maxv);
    }
  } else if (bits >= fromBits || ((acc << (toBits - bits)) & maxv) !== 0) {
    return { ok: false, error: 'Non-zero padding in Bech32m address.' };
  }
  return { ok: true, bytes: out };
}

function bytesFromHex64(hashHex: string): number[] | null {
  if (!isHex64(hashHex)) return null;
  const bytes = new Array<number>(32);
  for (let i = 0; i < 32; i += 1) {
    bytes[i] = Number.parseInt(hashHex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function hexFromBytes(bytes: number[]): string {
  return bytes.map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Format a legacy unchecksummed Scruple address (`xsl1:<64-hex>` or `xsl2:<64-hex>`). */
export function formatAddressLegacy(version: 1 | 2, hashHex: string): string | null {
  if ((version !== 1 && version !== 2) || !isHex64(hashHex)) return null;
  return `xsl${version}:${hashHex.toLowerCase()}`;
}

/** Format a BIP-350 Bech32m Scruple address (`xsl1p...`/`xsl1z...`, `txsl1...`, `dxsl1...`). */
export function formatAddressBech32m(
  network: ScrupleNetwork,
  version: 1 | 2,
  hashHex: string,
): string | null {
  const hrp = NETWORK_TO_HRP[network];
  if (!hrp || (version !== 1 && version !== 2)) return null;
  const bytes = bytesFromHex64(hashHex);
  if (!bytes) return null;
  const converted = convertBits(bytes, 8, 5, true);
  if (!converted.ok) return null;
  const data = [version & 31, ...converted.bytes];
  const checksum = bech32mCreateChecksum(hrp, data);
  let out = `${hrp}1`;
  for (const d of data) out += BECH32_CHARSET[d];
  for (const d of checksum) out += BECH32_CHARSET[d];
  return out;
}

export type ParsedScrupleAddress =
  | {
      ok: true;
      format: 'bech32m';
      network: ScrupleNetwork;
      hrp: string;
      prefix: 'xsl1' | 'xsl2';
      version: 1 | 2;
      addrHash: string;
      address: string;
      bech32m: string;
      legacy: string;
    }
  | {
      ok: true;
      format: 'legacy';
      network: null;
      hrp: null;
      prefix: 'xsl1' | 'xsl2';
      version: 1 | 2;
      addrHash: string;
      address: string;
      bech32m: null;
      legacy: string;
    }
  | {
      ok: false;
      isAddressLike: boolean;
      error: string;
    };

/**
 * Parse a Scruple address (BIP-350 Bech32m `xsl1...`/`txsl1...`/`dxsl1...` or legacy
 * `xsl1:<64-hex>`/`xsl2:<64-hex>`) with strict checksum, mixed-case, and length verification.
 */
export function parseScrupleAddress(address: unknown): ParsedScrupleAddress {
  if (typeof address !== 'string') {
    return { ok: false, isAddressLike: false, error: 'Address must be a string.' };
  }
  const trimmed = address.trim();
  if (!trimmed) {
    return { ok: false, isAddressLike: false, error: 'Address is empty.' };
  }

  if (trimmed.includes(':')) {
    const isAddressLike = /^xsl\d*:/i.test(trimmed);
    const match = trimmed.match(/^(xsl1|xsl2):([0-9a-fA-F]{64})$/i);
    if (!match) {
      return {
        ok: false,
        isAddressLike,
        error: 'Legacy address must be xsl1: or xsl2: followed by 64 hex characters.',
      };
    }
    const prefix = match[1].toLowerCase() as 'xsl1' | 'xsl2';
    const version: 1 | 2 = prefix === 'xsl1' ? 1 : 2;
    const addrHash = match[2].toLowerCase();
    const canonical = `${prefix}:${addrHash}`;
    return {
      ok: true,
      format: 'legacy',
      network: null,
      hrp: null,
      prefix,
      version,
      addrHash,
      address: canonical,
      bech32m: null,
      legacy: canonical,
    };
  }

  const lower = trimmed.toLowerCase();
  const sep = lower.lastIndexOf('1');
  const candidateHrp = sep > 0 ? lower.slice(0, sep) : '';
  const hasKnownHrp = Object.prototype.hasOwnProperty.call(HRP_TO_NETWORK, candidateHrp);

  if (!hasKnownHrp) {
    if (/^(xsl|txsl|dxsl)1/i.test(trimmed)) {
      return {
        ok: false,
        isAddressLike: true,
        error: 'Invalid Bech32m character "1" in address data.',
      };
    }
    return {
      ok: false,
      isAddressLike: false,
      error:
        'Address must be a valid Bech32m (xsl1.../txsl1.../dxsl1...) or legacy (xsl1:/xsl2:) address.',
    };
  }

  let hasLower = false;
  let hasUpper = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 33 || code > 126) {
      return {
        ok: false,
        isAddressLike: true,
        error: 'Bech32m address contains invalid ASCII characters.',
      };
    }
    if (code >= 97 && code <= 122) hasLower = true;
    else if (code >= 65 && code <= 90) hasUpper = true;
  }
  if (hasLower && hasUpper) {
    return {
      ok: false,
      isAddressLike: true,
      error: 'Bech32m address must not mix uppercase and lowercase characters.',
    };
  }

  const dataPart = lower.slice(sep + 1);
  const network = HRP_TO_NETWORK[candidateHrp];
  if (dataPart.length < 7) {
    return {
      ok: false,
      isAddressLike: true,
      error: 'Bech32m address payload is too short.',
    };
  }

  const values = new Array<number>(dataPart.length);
  for (let i = 0; i < dataPart.length; i += 1) {
    const pos = BECH32_CHARSET.indexOf(dataPart[i]);
    if (pos === -1) {
      return {
        ok: false,
        isAddressLike: true,
        error: `Invalid Bech32m character "${dataPart[i]}".`,
      };
    }
    values[i] = pos;
  }

  if (!bech32mVerifyChecksum(candidateHrp, values)) {
    return {
      ok: false,
      isAddressLike: true,
      error: 'Invalid Bech32m address checksum (possible typo).',
    };
  }

  const payload = values.slice(0, -6);
  const version = payload[0];
  if (version !== 1 && version !== 2) {
    return {
      ok: false,
      isAddressLike: true,
      error: `Unsupported address version ${version}.`,
    };
  }

  const decoded = convertBits(payload.slice(1), 5, 8, false);
  if (!decoded.ok) {
    return { ok: false, isAddressLike: true, error: decoded.error };
  }
  if (decoded.bytes.length !== 32) {
    return {
      ok: false,
      isAddressLike: true,
      error: 'Bech32m address hash must be exactly 32 bytes.',
    };
  }

  const addrHash = hexFromBytes(decoded.bytes);
  const prefix: 'xsl1' | 'xsl2' = version === 1 ? 'xsl1' : 'xsl2';
  return {
    ok: true,
    format: 'bech32m',
    network,
    hrp: candidateHrp,
    prefix,
    version,
    addrHash,
    address: lower,
    bech32m: lower,
    legacy: `${prefix}:${addrHash}`,
  };
}

export function isValidScrupleAddress(address: string, expectedNetwork?: ScrupleNetwork): boolean {
  const parsed = parseScrupleAddress(address);
  if (!parsed.ok) return false;
  if (expectedNetwork && parsed.network !== null && parsed.network !== expectedNetwork) {
    return false;
  }
  return true;
}

/**
 * Normalize either a Bech32m or legacy Scruple address into a canonical Bech32m representation
 * for the given network. Returns null if invalid or mismatched network.
 */
export function normalizeScrupleAddress(
  input: string,
  targetNetwork: ScrupleNetwork,
): {
  address: string;
  legacyAddress: string;
  addrHash: string;
  addrVersion: 1 | 2;
  network: ScrupleNetwork;
} | null {
  const parsed = parseScrupleAddress(input);
  if (!parsed.ok) return null;
  if (parsed.network !== null && parsed.network !== targetNetwork) {
    return null;
  }
  const bech32m =
    parsed.bech32m ?? formatAddressBech32m(targetNetwork, parsed.version, parsed.addrHash);
  if (!bech32m) return null;
  return {
    address: bech32m,
    legacyAddress: parsed.legacy,
    addrHash: parsed.addrHash,
    addrVersion: parsed.version,
    network: targetNetwork,
  };
}

/** Format integer grains with locale grouping (e.g. `5,000 grains`). */
export function formatGrains(grains: bigint | number): string {
  const val = typeof grains === 'bigint' ? grains : BigInt(Math.trunc(grains));
  const sign = val < 0n ? '-' : '';
  const abs = val < 0n ? -val : val;
  const grouped = abs.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${sign}${grouped} ${abs === 1n ? 'grain' : 'grains'}`;
}

/** Exact integer conversion from grains to decimal XSL string without floating-point precision loss. */
export function formatXslFromGrains(grains: bigint | number, trimTrailingZeros = true): string {
  const val = typeof grains === 'bigint' ? grains : BigInt(Math.trunc(grains));
  const sign = val < 0n ? '-' : '';
  const abs = val < 0n ? -val : val;
  const whole = abs / GRAINS_PER_XSL;
  const frac = abs % GRAINS_PER_XSL;
  if (frac === 0n) {
    return trimTrailingZeros ? `${sign}${whole.toString()}` : `${sign}${whole.toString()}.00000000`;
  }
  const paddedFrac = frac.toString().padStart(8, '0');
  const displayFrac = trimTrailingZeros ? paddedFrac.replace(/0+$/, '') : paddedFrac;
  return `${sign}${whole.toString()}.${displayFrac}`;
}

/** Format both grains and Scruple symbol (e.g. `5,000 grains (0.00005 ℈)`). */
export function formatGrainsWithXsl(
  grains: bigint | number,
  useTicker = false,
): string {
  const unit = useTicker ? SCRUPLE_TICKER : SCRUPLE_SYMBOL;
  return `${formatGrains(grains)} (${formatXslFromGrains(grains)} ${unit})`;
}
