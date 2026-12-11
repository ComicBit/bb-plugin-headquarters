import { z } from "zod";

export const confirmationRendererId = "proposal-confirmation";
/** One line of what the operator approves, e.g. Repository · example-org/project. */
export const confirmationRowSchema = z.object({ label: z.string().min(1).max(120), value: z.string().min(1).max(2000) }).strict();
export type ConfirmationRow = z.infer<typeof confirmationRowSchema>;
export const confirmationPayloadSchema = z.object({
  nonce: z.string().uuid(),
  proposalId: z.string().uuid(),
  digest: z.string().min(1),
  title: z.string().min(1),
  /** What approving does, in one or two sentences. */
  intro: z.string().min(1),
  rows: z.array(confirmationRowSchema).max(120),
  /** The exact proposal the digest covers, shown folded for verification. */
  details: z.string().min(1),
}).strict();
export const confirmationResponseSchema = z.object({
  nonce: z.string().uuid(),
  decision: z.literal("approve"),
}).strict();
