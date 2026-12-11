import { z } from 'zod';
import type { BbPluginApi, PluginThreadEventPayloads } from '@get-bb/plugin-sdk';

/** Native public DTOs, independent of optional Nudger implementation. */
export type NativeConversationThread = PluginThreadEventPayloads['thread.created']['thread'];
export type NativeConversationListRow = Awaited<ReturnType<BbPluginApi['sdk']['threads']['list']>>[number];
export type ThreadEventRow = Awaited<ReturnType<BbPluginApi['sdk']['threads']['events']['list']>>[number];

export interface BotProfile {
  id: string;
  name: string;
  hostId: string;
  homePath: string;
  providerId: string;
  threadId: string;
  /**
   * `native`: a selected thread; memory in plugin KV. `hermes-bot`: a Hermes Chats bot; memory in its own Hermes profile home.
   * Older durable registrations (the legacy bb_orchestrator path) omit this field.
   */
  kind?: 'native' | 'hermes-profile' | 'hermes-bot';
  /** Ephemeral authority for this operation; never part of durable bot IDs or memory keys. */
  selectionRevision?: number;
}

/** One source stop, carried without mixing threads or truncating its obstacle text. */
export interface ObstacleDelivery {
  id: string;
  sourceThreadId: string;
  projectId: string;
  source: string;
  text: string;
  kind: string;
  stopId: string;
}

export interface BotRuntime {
  list(): Promise<BotProfile[]>;
  get(botId: string): Promise<BotProfile>;
  forCaller(threadId: string): Promise<BotProfile>;
  /** Reads confined bot-home files; result `i` is the content of `relativePaths[i]`, or null when absent. */
  readFiles(bot: BotProfile, relativePaths: readonly string[]): Promise<Array<string | null>>;
  writeFile(bot: BotProfile, relativePath: string, content: string): Promise<void>;
  /** Revalidates retained operation authority; read access permits alignment snapshots, never mutation commits. */
  withAuthority?<T>(bot: BotProfile, commit: () => Promise<T>, access?: 'read' | 'write'): Promise<T>;
}

/** The selected Hermes Chats bot's onboarding contract: a hidden kickoff, a tool acknowledgment, then a setup conversation. */
export const operatingContractVersion = 4;
/** The legacy bb_orchestrator ACP profile's contract; its installed Hermes plugin (hermes-plugin/operating_contract.py) speaks v3. */
export const legacyOperatingContractVersion = 3;
/**
 * `required`: not onboarded in this conversation. `pending`: kickoff sent, waiting for the tool acknowledgment.
 * `setup`: acknowledged; the assistant is getting to know the projects with the operator. `failed`: a real error.
 */
export const onboardingStateSchema = z.enum(['required', 'pending', 'setup', 'ready', 'failed']);
export type OnboardingState = z.infer<typeof onboardingStateSchema>;
/** Recently active projects walked during setup, out of all recently active projects; null outside setup or without any. */
export const onboardingProgressSchema = z.object({ walked: z.number().int().nonnegative(), total: z.number().int().positive() }).strict();
export type OnboardingProgress = z.infer<typeof onboardingProgressSchema>;
export interface BotOnboardingStatus {
  configurationReady: boolean;
  operatingContractVersion: number;
  operatingContextInstalled: boolean;
  operatingContextEvidence: string | null;
  state: OnboardingState;
  acknowledgedAt: number | null;
  error: string | null;
  progress: OnboardingProgress | null;
}

export const botOnboardingStatusSchema: z.ZodType<BotOnboardingStatus> = z.object({
  configurationReady: z.boolean(), operatingContractVersion: z.number().int().positive(),
  operatingContextInstalled: z.boolean(), operatingContextEvidence: z.string().nullable(),
  state: onboardingStateSchema,
  acknowledgedAt: z.number().nullable(), error: z.string().nullable(),
  progress: onboardingProgressSchema.nullable().default(null),
}).strict();
