import { z } from "zod";

/**
 * Files sent with a dashboard chat message. The browser uploads each one through BB's own project-attachment upload
 * (the path the full chat uses) only when the message is sent, and the message references the stored names BB
 * returns. Shared by the composer, which checks before uploading anything, and the server, which checks again.
 */

/** BB's own per-file limit for prompt attachments. */
export const CHAT_ATTACHMENT_MAX_BYTES = 35 * 1024 * 1024;
export const CHAT_ATTACHMENT_MAX_COUNT = 8;
export const CHAT_ATTACHMENTS_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
/** BB refuses these at upload. */
const heifTypes: Record<string, true> = { "image/heic": true, "image/heic-sequence": true, "image/heif": true, "image/heif-sequence": true };

export const chatAttachmentSchema = z.object({
  type: z.enum(["localImage", "localFile"]),
  /** The stored name BB's upload returned: a bare file name inside the conversation's project attachments. */
  path: z.string().regex(/^[A-Za-z0-9._-]{1,255}$/).refine(path => path !== "." && path !== "..", "Not an uploaded attachment."),
  name: z.string().min(1).max(255),
  mimeType: z.string().max(255).optional(),
  sizeBytes: z.number().int().nonnegative(),
}).strict();
export type ChatAttachment = z.infer<typeof chatAttachmentSchema>;
/** The facts both sides check: a picked `File` and a sent attachment both provide them. */
export interface AttachmentFacts { name: string; size: number; type: string }

/** "35 MB", "1.5 MB", "12 KB". */
export function formatAttachmentSize(bytes: number): string {
  const megabytes = bytes / (1024 * 1024);
  return megabytes >= 1 ? `${Number.isInteger(megabytes) ? megabytes : megabytes.toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** Why these files can't go with one message, worded for the composer; null when they can. */
export function attachmentsProblem(files: readonly AttachmentFacts[]): string | null {
  if (files.length > CHAT_ATTACHMENT_MAX_COUNT) return `Attach at most ${CHAT_ATTACHMENT_MAX_COUNT} files to one message.`;
  let total = 0;
  for (const file of files) {
    if (file.size === 0) return `“${file.name}” is empty.`;
    if (file.size > CHAT_ATTACHMENT_MAX_BYTES) return `“${file.name}” is ${formatAttachmentSize(file.size)}, over the ${formatAttachmentSize(CHAT_ATTACHMENT_MAX_BYTES)} limit per file.`;
    if (heifTypes[file.type.split(";")[0]!.trim().toLowerCase()]) return `“${file.name}” is a HEIC image. Convert it to JPEG or PNG first.`;
    total += file.size;
  }
  if (total > CHAT_ATTACHMENTS_MAX_TOTAL_BYTES) return `These files add up to ${formatAttachmentSize(total)}, over the ${formatAttachmentSize(CHAT_ATTACHMENTS_MAX_TOTAL_BYTES)} limit per message.`;
  return null;
}
