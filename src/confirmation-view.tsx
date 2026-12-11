import { useState } from "react";
import type { PluginPendingInteractionProps } from "@get-bb/plugin-sdk/app";
import { confirmationPayloadSchema } from "./confirmation-contract.js";

export function ProposalConfirmation({ interaction, submit, cancel }: PluginPendingInteractionProps) {
  const parsed = confirmationPayloadSchema.safeParse(interaction.payload);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!parsed.success) return <div role="alert">The proposal could not be read. <button onClick={() => { void cancel(); }}>Dismiss</button></div>;
  const payload = parsed.data;
  const approve = async () => {
    if (busy) return;
    setBusy(true); setError(null);
    try { await submit({ nonce: payload.nonce, decision: "approve" }); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); setBusy(false); }
  };
  return <section className="orch-confirmation" aria-labelledby={`proposal-${payload.proposalId}`}>
    <h3 id={`proposal-${payload.proposalId}`}>{payload.title}</h3>
    <p>{payload.intro}</p>
    <dl>{payload.rows.map((row, index) => <div key={index}><dt>{row.label}</dt><dd>{row.value}</dd></div>)}</dl>
    <details>
      <summary>Exact proposal</summary>
      <pre>{payload.details}</pre>
      <small>Proposal {payload.proposalId} · Digest {payload.digest}</small>
    </details>
    {error && <p role="alert">{error}</p>}
    <div><button disabled={busy} onClick={() => { void cancel().catch(cause => setError(String(cause))); }}>Decline</button><button className="orch-confirmation-approve" disabled={busy} onClick={() => { void approve(); }}>{busy ? "Approving…" : "Approve"}</button></div>
  </section>;
}
