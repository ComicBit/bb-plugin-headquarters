import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { dashboardSyncInputSchema, dashboardSyncSchema } from "./dashboard-contract.js";
import { CHAT_MESSAGE_MAX, chatAnswerSchema, chatStateSchema } from "./chat.js";
import { chatAttachmentSchema } from "./chat-attachments.js";
import { projectOnboardingActionSchema, projectOnboardingListSchema, projectOnboardingPageSchema, projectOnboardingResultSchema, projectWalkRecordSchema } from "./project-onboarding-contract.js";

const threadSchema = z.object({ threadId: z.string().min(1) }).strict();
export const rpcContract = defineRpcContract({
  /** Delta read of the dashboard: current versions plus only the cards and header that differ from the client's. Also keeps timed sources running. */
  dashboard_sync: { input: dashboardSyncInputSchema, output: dashboardSyncSchema },
  bot_prepare: {
    input: z.object({ profileName: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/), repair: z.boolean().default(false) }).strict(),
    output: z.object({ botId: z.string(), threadId: z.string() }).strict(),
  },
  nudger_pause: {
    input: z.object({ paused: z.boolean() }).strict(),
    output: z.object({ paused: z.boolean() }).strict(),
  },
  /** Hides one attention row until its thread produces a different ending; `dismissed` is false when the row is no longer current. */
  attention_dismiss: { input: z.object({ fingerprint: z.string().regex(/^[0-9a-f]{64}$/) }).strict(), output: z.object({ dismissed: z.boolean() }).strict() },
  /** Replaces the dashboard picture with an uploaded image (base64; JPEG, PNG or WebP, at most 8 MB). */
  panorama_set: { input: z.object({ data: z.string().min(1).max(12 * 1024 * 1024) }).strict(), output: z.object({ url: z.string() }).strict() },
  /** Forgets the uploaded picture so the packaged lighthouse shows again; `cleared` is false when none was uploaded. */
  panorama_clear: { input: z.object({}).strict(), output: z.object({ cleared: z.boolean() }).strict() },
  /** The dashboard chat's selected Headquarters conversation; other threads are refused. */
  chat_state: { input: threadSchema, output: chatStateSchema },
  /**
   * Sends from the dashboard composer; while a turn runs the message queues behind it. Text may be empty when files
   * are attached. The array bound only caps the payload: the send applies the attachment limits with readable errors.
   */
  chat_send: {
    input: z.object({ threadId: z.string().min(1), text: z.string().trim().max(CHAT_MESSAGE_MAX), attachments: z.array(chatAttachmentSchema).max(100).default([]) }).strict(),
    output: z.object({ delivery: z.enum(["sent", "queued"]) }).strict(),
  },
  /** Stops the conversation's running turn; returns the new state. */
  chat_stop: { input: threadSchema, output: chatStateSchema },
  /** Answers one pending interaction (approval or question decision, plugin form response, or cancel); returns the new state. */
  chat_answer: { input: z.object({ threadId: z.string().min(1), interactionId: z.string().min(1), answer: chatAnswerSchema }).strict(), output: chatStateSchema },
  /**
   * Marks a gardener's findings as seen by the operator, through the newest one the card shows waiting on him; only
   * findings new or changed after that surface again. `seenAt`: the marker now stored (null when nothing was waiting).
   */
  gardening_seen: { input: z.object({ profile: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/) }).strict(), output: z.object({ seenAt: z.string().nullable() }).strict() },
});

export const projectOnboardingRpcContract = defineRpcContract({
  project_onboarding_list: { input: projectOnboardingListSchema, output: projectOnboardingPageSchema },
  project_onboarding_action: { input: projectOnboardingActionSchema, output: projectOnboardingPageSchema },
  project_onboarding_result: { input: projectOnboardingResultSchema, output: projectWalkRecordSchema.nullable() },
});
