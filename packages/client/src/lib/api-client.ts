import {
  DEFAULT_FORUM_CATEGORIES,
  DEFAULT_MIN_PAYMENT_GRAINS_NUMBER,
  DEFAULT_PROFILE_RELAYS,
  GRAINS_PER_XSL_NUMBER,
  SCRUPLE_SYMBOL,
  SCRUPLE_TICKER,
  type ApiError,
  type AppConfigResponse,
  type CreateInvoiceRequest,
  type HealthResponse,
  type InvoiceStatusResponse,
  type LinkPreviewResponse,
  type PayWithEcashRequest,
  type SimulatePaymentRequest,
  type SimulateTradeTxRequest,
  type SimulateTradeTxResponse,
  type TradeAttestRequest,
  type TradeAttestResponse,
  type TradeAttestationsResponse,
  type TradeVerifyTxResponse,
} from '@scruple-talk/shared';

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
  }
}

export function getFallbackAppConfig(): AppConfigResponse {
  const defaultWs =
    typeof window !== 'undefined'
      ? `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}/ws`
      : 'ws://localhost:3001';
  return {
    relayUrl: defaultWs,
    requiredGrains: DEFAULT_MIN_PAYMENT_GRAINS_NUMBER,
    grainsPerXsl: GRAINS_PER_XSL_NUMBER,
    currencyName: 'Scruple',
    ticker: SCRUPLE_TICKER,
    symbol: SCRUPLE_SYMBOL,
    unitName: 'grains',
    network: 'devnet',
    paymentBackend: 'mock',
    devSimulateEnabled: false,
    categories: [...DEFAULT_FORUM_CATEGORIES],
    profileRelays: [...DEFAULT_PROFILE_RELAYS],
    blossomUrl: '/media',
    blossomUploadMaxBytes: 100 * 1024 * 1024,
    ecash: {
      enabled: true,
      acceptedNetworks: ['mainnet'],
      mints: [],
    },
    adminPubkeys: [],
    relayPubkey: '',
  };
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      headers: {
        Accept: 'application/json',
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init?.headers ?? {}),
      },
    });
  } catch (err) {
    throw new ApiClientError(
      0,
      'network_error',
      err instanceof Error ? err.message : 'Unable to reach Scruple Talk server.',
    );
  }

  let data: unknown = null;
  const text = await response.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }

  if (!response.ok) {
    const apiErr = data as Partial<ApiError> | null;
    throw new ApiClientError(
      response.status,
      apiErr?.error ?? `http_${response.status}`,
      apiErr?.message ?? `Request failed (${response.status})`,
    );
  }

  return data as T;
}

export function fetchAppConfig(): Promise<AppConfigResponse> {
  return requestJson<AppConfigResponse>('/api/config');
}

export function createOrGetInvoice(pubkey: string): Promise<InvoiceStatusResponse> {
  const body: CreateInvoiceRequest = { pubkey: pubkey.trim() };
  return requestJson<InvoiceStatusResponse>('/api/invoice', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function fetchInvoiceStatus(pubkey: string): Promise<InvoiceStatusResponse> {
  return requestJson<InvoiceStatusResponse>(`/api/status/${encodeURIComponent(pubkey.trim())}`);
}

export function fetchHealth(): Promise<HealthResponse> {
  return requestJson<HealthResponse>('/api/health');
}

export function simulatePayment(payload: SimulatePaymentRequest): Promise<InvoiceStatusResponse> {
  return requestJson<InvoiceStatusResponse>('/api/dev/simulate-payment', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function payWithEcash(payload: PayWithEcashRequest): Promise<InvoiceStatusResponse> {
  return requestJson<InvoiceStatusResponse>('/api/pay/ecash', {
    method: 'POST',
    body: JSON.stringify({
      pubkey: payload.pubkey.trim(),
      token: payload.token.trim(),
    }),
  });
}

export function fetchLinkPreview(url: string, signal?: AbortSignal): Promise<LinkPreviewResponse> {
  return requestJson<LinkPreviewResponse>(
    `/api/link-preview?url=${encodeURIComponent(url.trim())}`,
    signal ? { signal } : undefined,
  );
}

export interface VerifyTradeTxOptions {
  address?: string;
  minGrains?: number;
}

export function verifyTradeTx(
  txid: string,
  opts?: VerifyTradeTxOptions,
): Promise<TradeVerifyTxResponse> {
  const params = new URLSearchParams();
  if (opts?.address && opts.address.trim().length > 0) {
    params.set('address', opts.address.trim());
  }
  if (
    typeof opts?.minGrains === 'number' &&
    Number.isSafeInteger(opts.minGrains) &&
    opts.minGrains > 0
  ) {
    params.set('minGrains', String(opts.minGrains));
  }
  const qs = params.toString();
  const url = `/api/trade/verify-tx/${encodeURIComponent(txid.trim())}${qs ? `?${qs}` : ''}`;
  return requestJson<TradeVerifyTxResponse>(url);
}

export function attestTradeTx(req: TradeAttestRequest): Promise<TradeAttestResponse> {
  return requestJson<TradeAttestResponse>('/api/trade/attest-tx', {
    method: 'POST',
    body: JSON.stringify({
      tradeId: req.tradeId.trim(),
      txid: req.txid.trim(),
      ...(req.recipientAddress !== undefined
        ? { recipientAddress: req.recipientAddress.trim() }
        : {}),
      ...(req.minGrains !== undefined ? { minGrains: req.minGrains } : {}),
    }),
  });
}

const ATTESTATION_BATCH_SIZE = 100;

export async function fetchTradeAttestations(
  tradeIds: readonly string[],
): Promise<TradeAttestationsResponse> {
  const uniqueIds = Array.from(
    new Set(tradeIds.map((id) => id.trim()).filter((id) => id.length > 0)),
  );
  if (uniqueIds.length === 0) {
    return { attestations: {} };
  }

  const merged: TradeAttestationsResponse['attestations'] = {};
  for (let i = 0; i < uniqueIds.length; i += ATTESTATION_BATCH_SIZE) {
    const batch = uniqueIds.slice(i, i + ATTESTATION_BATCH_SIZE);
    const params = new URLSearchParams({ tradeIds: batch.join(',') });
    const res = await requestJson<TradeAttestationsResponse>(
      `/api/trade/attestations?${params.toString()}`,
    );
    if (res && res.attestations && typeof res.attestations === 'object') {
      Object.assign(merged, res.attestations);
    }
  }

  return { attestations: merged };
}

export function simulateTradeTx(req: SimulateTradeTxRequest): Promise<SimulateTradeTxResponse> {
  return requestJson<SimulateTradeTxResponse>('/api/dev/simulate-trade-tx', {
    method: 'POST',
    body: JSON.stringify(req),
  });
}
