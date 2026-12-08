import type { PaymentService, WhitelistEvent } from './service.js';
import type { PaymentStore } from './store.js';

export interface PaymentPollerOptions {
  store: PaymentStore;
  service: PaymentService;
  intervalMs?: number;
  onWhitelist?: (event: WhitelistEvent) => void;
  onError?: (error: unknown) => void;
}

export interface PollCycleResult {
  checked: number;
  whitelisted: string[];
}

export class PaymentPoller {
  private readonly store: PaymentStore;
  private readonly service: PaymentService;
  private readonly intervalMs: number;
  private readonly onWhitelist?: (event: WhitelistEvent) => void;
  private readonly onError?: (error: unknown) => void;

  private timer: ReturnType<typeof setInterval> | null = null;
  private activePoll: Promise<PollCycleResult> | null = null;

  constructor(options: PaymentPollerOptions) {
    this.store = options.store;
    this.service = options.service;
    this.intervalMs = Math.max(100, options.intervalMs ?? 5_000);
    this.onWhitelist = options.onWhitelist;
    this.onError = options.onError;
  }

  isRunning(): boolean {
    return this.timer !== null;
  }

  start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => {
      void this.pollOnce().catch((err) => {
        this.onError?.(err);
      });
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Run a single batch poll cycle over all `'pending'` and `'mempool'` invoices.
   * Safe against concurrent overlapping ticks.
   */
  async pollOnce(): Promise<PollCycleResult> {
    if (this.activePoll) {
      return this.activePoll;
    }

    this.activePoll = (async () => {
      const invoices = this.store.listInvoicesByStatus(['pending', 'mempool']);
      if (invoices.length === 0) {
        return { checked: 0, whitelisted: [] };
      }

      const updates = await this.service.checkAndProcessInvoices(invoices);
      const whitelisted: string[] = [];

      for (const update of updates) {
        if (update.newlyWhitelisted) {
          whitelisted.push(update.invoice.pubkey);
          if (update.invoice.status === 'mempool' || update.invoice.status === 'confirmed') {
            this.onWhitelist?.({
              pubkey: update.invoice.pubkey,
              invoiceId: update.invoice.id,
              status: update.invoice.status,
              receivedGrains: update.invoice.receivedGrains,
              txid: update.invoice.txid,
            });
          }
        }
      }

      return {
        checked: invoices.length,
        whitelisted,
      };
    })();

    try {
      return await this.activePoll;
    } finally {
      this.activePoll = null;
    }
  }
}
