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
  type SimulatePaymentRequest,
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
