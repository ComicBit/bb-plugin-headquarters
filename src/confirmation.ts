import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { OperatorConfirmation, OperatorReceipt } from "./knowledge-contract.js";
import { operatorReceiptSchema } from "./knowledge-contract.js";
import { confirmationPayloadSchema, confirmationResponseSchema, confirmationRendererId } from "./confirmation-contract.js";

/** BB's cap on how long a plugin form may wait for the operator. */
const MAX_CONFIRMATION_MS = 7 * 24 * 60 * 60 * 1000;
const requestSchema = z.object({
  threadId: z.string().min(1), payload: confirmationPayloadSchema,
  createdAt: z.number().finite(), deadline: z.number().finite(),
  state: z.enum(["pending", "accepted", "cancelled", "expired", "failed"]),
  receipt: operatorReceiptSchema.nullable(),
}).strict();

export function createOperatorConfirmation(bb: BbPluginApi, confirmationBudget: (threadId: string) => Promise<number>): OperatorConfirmation {
  const inFlight = new Set<string>();
  const proposalKey = (threadId: string, id: string) => `confirmation/proposals/${threadId}/${id}`;
  const receiptKey = (id: string) => `confirmation/receipts/${id}`;
  async function storedReceipt(receipt: OperatorReceipt): Promise<OperatorReceipt | null> {
    const legacy = operatorReceiptSchema.safeParse(await bb.storage.kv.get(receiptKey(receipt.id)));
    if (legacy.success) return legacy.data;
    // The accepted request is the atomic receipt commit. The secondary legacy index may not have been written at unload.
    const request = requestSchema.safeParse(await bb.storage.kv.get(proposalKey(receipt.threadId, receipt.proposalId)));
    return request.success && request.data.state === "accepted" ? request.data.receipt : null;
  }
  return {
    async confirm(input) {
      const key = proposalKey(input.threadId, input.proposalId);
      if (inFlight.has(key)) throw new Error("This exact proposal already has a confirmation request");
      inFlight.add(key);
      let request: z.infer<typeof requestSchema> | undefined;
      try {
        input.signal?.throwIfAborted();
        const saved = await bb.storage.kv.get(key);
        // Preserve receipt indices produced by earlier versions without replacing their original bytes.
        if (typeof saved === "string") {
          const receipt = operatorReceiptSchema.parse(await bb.storage.kv.get(receiptKey(saved)));
          if (receipt.threadId !== input.threadId || receipt.proposalId !== input.proposalId || receipt.digest !== input.digest) throw new Error("Stored confirmation does not match this exact proposal");
          return receipt;
        }
        const reopening = saved != null;
        if (reopening) {
          request = requestSchema.parse(saved);
          const expected = confirmationPayloadSchema.parse({ nonce: request.payload.nonce, proposalId: input.proposalId, digest: input.digest, title: input.title, intro: input.intro, rows: input.rows, details: input.details });
          if (request.threadId !== input.threadId || JSON.stringify(request.payload) !== JSON.stringify(expected)) throw new Error("Stored confirmation payload changed; do not reopen it");
          if (request.state === "accepted") {
            const receipt = operatorReceiptSchema.parse(request.receipt);
            if (receipt.threadId !== input.threadId || receipt.proposalId !== input.proposalId || receipt.digest !== input.digest) throw new Error("Stored receipt does not match this exact proposal");
            return receipt;
          }
          if (request.state !== "pending") return null;
        } else {
          const timeoutMs = Math.min(await confirmationBudget(input.threadId), MAX_CONFIRMATION_MS);
          if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new Error("The selected ACP configuration has no usable operator-confirmation time budget.");
          const createdAt = Date.now();
          request = { threadId: input.threadId, payload: confirmationPayloadSchema.parse({ nonce: randomUUID(), proposalId: input.proposalId, digest: input.digest, title: input.title, intro: input.intro, rows: input.rows, details: input.details }), createdAt, deadline: createdAt + timeoutMs, state: "pending", receipt: null };
          await bb.storage.kv.set(key, request);
        }
        const timeoutMs = Math.min(request.deadline - Date.now(), MAX_CONFIRMATION_MS);
        if (timeoutMs <= 0) {
          request.state = "expired"; await bb.storage.kv.set(key, request);
          throw new Error("The original operator-confirmation deadline expired");
        }
        input.signal?.throwIfAborted();
        await input.onReopen?.();
        input.signal?.throwIfAborted();
        const payload = request.payload;
        const result = await bb.ui.requestInput({
          threadId: input.threadId, rendererId: confirmationRendererId,
          title: input.title, payload, timeoutMs,
          presentation: { label: { pending: "Awaiting exact proposal approval", completed: "Proposal approved" }, icon: { glyph: "ShieldCheck" } },
          describeSubmission(value) {
            const parsed = confirmationResponseSchema.safeParse(value);
            return parsed.success && parsed.data.nonce === payload.nonce
              ? { title: "Approved", detail: `**${input.title}**\n\n${input.rows.map(row => `- ${row.label}: ${row.value.replaceAll("\n", ", ")}`).join("\n")}` }
              : { title: "Invalid proposal response" };
          },
        }, { signal: input.signal });
        if (result.outcome !== "submitted") {
          if ((result.reason === "request-aborted" || result.reason === "plugin-disposed") && input.lifetimeSignal?.aborted) {
            input.signal?.throwIfAborted();
            throw new Error("Plugin lifetime ended while awaiting approval");
          }
          request.state = Date.now() >= request.deadline ? "expired" : "cancelled";
          await bb.storage.kv.set(key, request);
          return null;
        }
        const response = confirmationResponseSchema.safeParse(result.value);
        if (!response.success || response.data.nonce !== payload.nonce) {
          request.state = "failed"; await bb.storage.kv.set(key, request);
          throw new Error("The native confirmation response does not match this request");
        }
        const receipt: OperatorReceipt = { id: randomUUID(), proposalId: input.proposalId, threadId: input.threadId, digest: input.digest, approvedAt: new Date().toISOString() };
        request.state = "accepted"; request.receipt = receipt;
        await bb.storage.kv.set(key, request);
        await bb.storage.kv.set(receiptKey(receipt.id), receipt);
        input.signal?.throwIfAborted();
        return receipt;
      } catch (error) {
        // Only plugin-lifetime cancellation is resumable. Keep the native signal attached and let its promise settle.
        if (request?.state === "pending" && !input.lifetimeSignal?.aborted) {
          request.state = input.signal?.aborted ? "cancelled" : "failed";
          await bb.storage.kv.set(key, request);
        }
        throw error;
      } finally { inFlight.delete(key); }
    },
    async verify(receipt, input) {
      const saved = await storedReceipt(receipt);
      return !!saved && saved.id === receipt.id && saved.threadId === input.threadId && saved.proposalId === input.proposalId && saved.digest === input.digest && saved.approvedAt === receipt.approvedAt && receipt.threadId === saved.threadId && receipt.proposalId === saved.proposalId && receipt.digest === saved.digest;
    },
  };
}
