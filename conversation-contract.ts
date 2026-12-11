import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { onboardingProgressSchema, onboardingStateSchema } from './bot-contract.js';

export const conversationIdentitySchema = z.object({
  threadId: z.string().min(1).max(256), providerId: z.string().min(1).max(256), projectId: z.string().min(1).max(256),
  environmentId: z.string().max(256).nullable(), hostId: z.string().max(256).nullable(),
}).strict();
export type ConversationIdentity = z.infer<typeof conversationIdentitySchema>;
export const conversationChoiceSchema = conversationIdentitySchema.extend({
  title: z.string().max(2000), projectName: z.string().max(2000), providerName: z.string().max(2000), legacy: z.boolean(),
}).strict();
export type ConversationChoice = z.infer<typeof conversationChoiceSchema>;
/** Hermes Chats' bot key, `${hostId}:${profile}`. */
export const botKeySchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}:[a-z0-9][a-z0-9_-]{0,63}$/, 'Invalid bot key');
export const threadSelectionSchema = conversationChoiceSchema.extend({ kind: z.literal('thread') }).strict();
export type ThreadSelection = z.infer<typeof threadSelectionSchema>;
/** A Hermes Chats bot chosen as the assistant: its stable identity, plus the name shown while Hermes Chats is unreachable. */
export const botSelectionSchema = z.object({
  kind: z.literal('bot'), botKey: botKeySchema, hostId: z.string().min(1).max(128), profile: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/), name: z.string().max(2000),
}).strict();
export type BotSelection = z.infer<typeof botSelectionSchema>;
export const assistantSelectionSchema = z.discriminatedUnion('kind', [threadSelectionSchema, botSelectionSchema]);
export type AssistantSelection = z.infer<typeof assistantSelectionSchema>;
export const conversationStateSchema = z.object({
  revision: z.number().int().nonnegative(), selected: assistantSelectionSchema.nullable(), valid: z.boolean(),
  error: z.string().max(4000).nullable(), memory: z.string().max(4000).nullable(),
  /** A selected bot's live Bot Chat and onboarding; null for thread selections. */
  bot: z.object({
    threadId: z.string().nullable(),
    /** Hermes Chats lists the bot but it has no Bot Chat yet; `assistant_bot_open` can open one. */
    needsOpen: z.boolean(),
    onboarding: z.object({ state: onboardingStateSchema, error: z.string().nullable(), acknowledgedAt: z.number().nullable(), progress: onboardingProgressSchema.nullable() }).strict().nullable(),
  }).strict().nullable(),
}).strict();
export type ConversationState = z.infer<typeof conversationStateSchema>;
export const assistantBotSchema = z.object({
  key: botKeySchema, name: z.string(), nickname: z.string().nullable(), profile: z.string(), hostName: z.string(), hostConnected: z.boolean(),
  /** Hermes Chats' avatar choice; the color is one of its palette ids. */
  avatar: z.object({ shape: z.string(), color: z.string(), expression: z.string() }).strict().nullable(),
  model: z.string().nullable(), threadId: z.string().nullable(), routable: z.boolean(),
  /** Why a message cannot reach the bot right now, or null. */
  blockedReason: z.string().nullable(),
}).strict();
export type AssistantBot = z.infer<typeof assistantBotSchema>;
export const assistantBotsSchema = z.object({ available: z.boolean(), reason: z.string().nullable(), bots: z.array(assistantBotSchema) }).strict();
export type AssistantBots = z.infer<typeof assistantBotsSchema>;
export const conversationRpcContract = defineRpcContract({
  conversation_state: { input: z.object({}).strict(), output: conversationStateSchema },
  conversation_choices: {
    input: z.object({ search: z.string().max(200).default(''), offset: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(50).default(20) }).strict(),
    output: z.object({ choices: z.array(conversationChoiceSchema).max(50), offset: z.number().int().nonnegative(), hasMore: z.boolean() }).strict(),
  },
  conversation_select: {
    input: z.object({ expectedRevision: z.number().int().nonnegative(), selection: conversationIdentitySchema.nullable() }).strict(),
    output: conversationStateSchema,
  },
  /** The bots Hermes Chats lists, for the assistant picker; `available` is false (with a reason) when Hermes Chats is missing, disabled or failing. */
  assistant_bots: { input: z.object({}).strict(), output: assistantBotsSchema },
  /** Chooses a bot Hermes Chats currently lists as the assistant. Its Bot Chat becomes the Headquarters conversation once onboarded. */
  conversation_select_bot: {
    input: z.object({ expectedRevision: z.number().int().nonnegative(), botKey: botKeySchema }).strict(),
    output: conversationStateSchema,
  },
  /** Asks Hermes Chats to open the selected bot's Bot Chat thread. */
  assistant_bot_open: { input: z.object({ expectedRevision: z.number().int().nonnegative() }).strict(), output: conversationStateSchema },
  /**
   * Starts the selected bot's onboarding with a hidden kickoff in its Bot Chat, or with `repair` restarts it as a new attempt.
   * Without `expectedRevision` it applies to whatever bot is selected now (the dashboard's button).
   */
  assistant_onboard: {
    input: z.object({ expectedRevision: z.number().int().nonnegative().optional(), repair: z.boolean().default(false) }).strict(),
    output: conversationStateSchema,
  },
});
