import type { DepositCheckResult, DetectedTxOutput } from '@scruple-talk/shared';

export function createEmptyDepositResult(addrHash: string): DepositCheckResult {
  return {
    addrHash: addrHash.toLowerCase(),
    totalReceivedGrains: 0n,
    confirmedGrains: 0n,
    mempoolGrains: 0n,
    doubleSpendDetected: false,
    txid: null,
    confirmations: 0,
    outputs: [],
  };
}

/**
 * Aggregate raw detected transaction outputs for a single address into a canonical
 * `DepositCheckResult`, deduplicating by `txid:outIndex` and refusing 0-conf
 * double-spent outputs from qualifying balances.
 */
export function aggregateDepositOutputs(
  addrHash: string,
  rawOutputs: DetectedTxOutput[],
): DepositCheckResult {
  const normalizedHash = addrHash.toLowerCase();
  const deduped = new Map<string, DetectedTxOutput>();

  for (const output of rawOutputs) {
    const key = `${output.txid.toLowerCase()}:${output.outIndex}`;
    const existing = deduped.get(key);
    if (!existing) {
      deduped.set(key, {
        ...output,
        txid: output.txid.toLowerCase(),
      });
    } else if (output.confirmations > existing.confirmations) {
      deduped.set(key, {
        ...output,
        txid: output.txid.toLowerCase(),
      });
    } else if (output.doubleSpendDetected && !existing.doubleSpendDetected) {
      deduped.set(key, {
        ...existing,
        doubleSpendDetected: true,
      });
    }
  }

  let totalReceivedGrains = 0n;
  let confirmedGrains = 0n;
  let mempoolGrains = 0n;
  let doubleSpendDetected = false;
  let bestValid: DetectedTxOutput | null = null;
  let fallbackFlaggedTxid: string | null = null;

  const outputs = Array.from(deduped.values());

  for (const out of outputs) {
    const isUnconfirmedDoubleSpend = out.confirmations === 0 && out.doubleSpendDetected;
    if (isUnconfirmedDoubleSpend) {
      doubleSpendDetected = true;
      fallbackFlaggedTxid ??= out.txid;
      continue;
    }

    totalReceivedGrains += out.amountGrains;
    if (out.confirmations >= 1) {
      confirmedGrains += out.amountGrains;
    } else {
      mempoolGrains += out.amountGrains;
    }

    if (
      !bestValid ||
      out.confirmations > bestValid.confirmations ||
      (out.confirmations === bestValid.confirmations && out.amountGrains > bestValid.amountGrains)
    ) {
      bestValid = out;
    }
  }

  return {
    addrHash: normalizedHash,
    totalReceivedGrains,
    confirmedGrains,
    mempoolGrains,
    doubleSpendDetected,
    txid: bestValid?.txid ?? fallbackFlaggedTxid,
    confirmations: bestValid?.confirmations ?? 0,
    outputs,
  };
}
