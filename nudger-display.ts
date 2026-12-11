import type { NudgerSnapshot } from "bb-plugin-nudger/contract";

export const NUDGER_POLICY = "Each thread's eye toggles it; your message, Stop or Cancel suppress pending continuation.";

/** One shared summary for the optional controls and the enforced-boundaries card. */
export function nudgerSummary({ enabled, paused }: Pick<NudgerSnapshot["status"], "enabled" | "paused">): string {
  return enabled ? `Auto-continue is on for every eligible thread. ${NUDGER_POLICY}`
    : paused ? "Auto-continue paused. Resume from Nudger settings or this dashboard."
    : "Auto-continue isn't set up. Choose a detector in Nudger settings.";
}

/** Includes the historical ledger error recorded before TypeSafe billing had a dedicated reason. */
export function isNoCreditsError(reason: string): boolean {
  return reason.includes("Jev is out of TypeSafe credits") || reason.includes("Jev evaluation failed with HTTP 402");
}
