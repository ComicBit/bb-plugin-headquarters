/**
 * TypeSafe System One (Jev) list price: input tokens only; output tokens are free.
 * TypeSafe exposes no billing API, so the ledger stores tokens and the price applies at display time.
 */
export const JEV_USD_PER_MILLION_INPUT_TOKENS = 0.042;

export function jevCostUsd(inputTokens: number): number {
  return inputTokens * JEV_USD_PER_MILLION_INPUT_TOKENS / 1_000_000;
}

const small = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 4 });
const large = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** "$0.00" for nothing, "< $0.0001" below display precision, four decimals under a dollar, cents above. */
export function formatUsd(amount: number): string {
  if (amount <= 0) return "$0.00";
  if (amount < 0.0001) return "< $0.0001";
  return (amount < 1 ? small : large).format(amount);
}
