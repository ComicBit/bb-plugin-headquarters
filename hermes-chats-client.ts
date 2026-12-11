import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';

export const hermesChatsPluginId = 'hermes-chats';

/**
 * The parts of a Hermes Chats `BotView` (bb-plugin-hermes-chats contract.ts) Headquarters reads. Objects are not
 * strict, so fields Hermes Chats adds later are stripped instead of failing the read.
 */
const botViewSchema = z.object({
  key: z.string(), hostId: z.string(), hostName: z.string(), hostConnected: z.boolean(), profile: z.string(),
  name: z.string(), nickname: z.string().nullable(), model: z.string().nullable(),
  avatar: z.object({ shape: z.string(), color: z.string(), expression: z.string() }).nullable().catch(null),
  conversation: z.object({ routable: z.boolean(), unroutableReason: z.string().nullable() }),
  threadId: z.string().nullable(),
  sendBlockedReason: z.string().nullable(),
});
export type HermesChatsBot = z.infer<typeof botViewSchema>;
const stateSchema = z.object({ bots: z.array(botViewSchema) });

export type HermesChatsReading = { available: true; reason: null; bots: HermesChatsBot[] } | { available: false; reason: string; bots: [] };

const caseReferenceSchema = z.object({ threadId: z.string().min(1), generation: z.number().int().positive() });
export type HermesChatsCase = z.infer<typeof caseReferenceSchema>;
export interface HermesChatsCaseKey { key: string; caseKey: string }
export interface HermesChatsAlignmentKey { key: string; alignmentKey: string }
export interface HermesChatsOnboardingKey { key: string; onboardingKey: string }
export type HermesChatsOnboarding = z.infer<typeof caseReferenceSchema>;
/** Alignment references are not cases and carry no source-thread authority. */
export type HermesChatsAlignment = z.infer<typeof caseReferenceSchema>;

export interface HermesChatsClient {
  /** Hermes Chats' cached bot list. Never opens threads, edits bots or forces a refresh. */
  read(): Promise<HermesChatsReading>;
  /** Hermes Chats' `openThread`: the bot's Bot Chat thread, created hidden when it has none. Explicit operator actions only. */
  openThread(key: string): Promise<string>;
  /** Case conversations are distinct from Bot Chat. Unsupported RPCs reject; never fall back to openThread. */
  openCase(input: HermesChatsCaseKey & { title: string }): Promise<HermesChatsCase>;
  findCase(input: HermesChatsCaseKey): Promise<HermesChatsCase | null>;
  retireCase(input: HermesChatsCaseKey): Promise<null>;
  openAlignment(input: HermesChatsAlignmentKey & { title?: string }): Promise<HermesChatsAlignment>;
  findAlignment(input: HermesChatsAlignmentKey): Promise<HermesChatsAlignment | null>;
  retireAlignment(input: HermesChatsAlignmentKey): Promise<null>;
  openOnboarding(input: HermesChatsOnboardingKey & { title?: string }): Promise<HermesChatsOnboarding>;
  findOnboarding(input: HermesChatsOnboardingKey): Promise<HermesChatsOnboarding | null>;
  retireOnboarding(input: HermesChatsOnboardingKey): Promise<null>;
}

export function createHermesChatsClient({ bb, signal }: { bb: BbPluginApi; signal: AbortSignal }): HermesChatsClient {
  return {
    async read() {
      try {
        const { plugins } = await bb.sdk.plugins.list();
        signal.throwIfAborted();
        const installed = plugins.find(plugin => plugin.id === hermesChatsPluginId);
        if (!installed) return { available: false, reason: 'Hermes Chats is not installed.', bots: [] };
        if (!installed.enabled) return { available: false, reason: 'Hermes Chats is disabled.', bots: [] };
        if (installed.status !== 'running' && installed.status !== 'degraded') return { available: false, reason: `Hermes Chats is ${installed.status}.`, bots: [] };
        const state = await bb.sdk.plugins.callRpc({ pluginId: hermesChatsPluginId, method: 'state', input: null, outputSchema: stateSchema, signal });
        signal.throwIfAborted();
        return { available: true, reason: null, bots: state.bots };
      } catch (cause) {
        if (signal.aborted) return { available: false, reason: 'Headquarters has stopped.', bots: [] };
        // A missing, incompatible or failing Hermes Chats never takes down Headquarters settings.
        return { available: false, reason: `Hermes Chats could not be read: ${cause instanceof Error ? cause.message : String(cause)}`, bots: [] };
      }
    },
    async openThread(key) {
      const { threadId } = await bb.sdk.plugins.callRpc({ pluginId: hermesChatsPluginId, method: 'openThread', input: { key }, outputSchema: z.object({ threadId: z.string().min(1) }), signal });
      signal.throwIfAborted();
      return threadId;
    },
    async openCase(input) {
      const result = await bb.sdk.plugins.callRpc({ pluginId: hermesChatsPluginId, method: 'openCase', input: { ...input }, outputSchema: caseReferenceSchema, signal });
      signal.throwIfAborted();
      return result;
    },
    async findCase(input) {
      const result = await bb.sdk.plugins.callRpc({ pluginId: hermesChatsPluginId, method: 'findCase', input: { ...input }, outputSchema: caseReferenceSchema.nullable(), signal });
      signal.throwIfAborted();
      return result;
    },
    async retireCase(input) {
      const result = await bb.sdk.plugins.callRpc({ pluginId: hermesChatsPluginId, method: 'retireCase', input: { ...input }, outputSchema: z.null(), signal });
      signal.throwIfAborted();
      return result;
    },
    async openAlignment(input) {
      const result = await bb.sdk.plugins.callRpc({ pluginId: hermesChatsPluginId, method: 'openAlignment', input: { ...input }, outputSchema: caseReferenceSchema, signal });
      signal.throwIfAborted();
      return result;
    },
    async findAlignment(input) {
      const result = await bb.sdk.plugins.callRpc({ pluginId: hermesChatsPluginId, method: 'findAlignment', input: { ...input }, outputSchema: caseReferenceSchema.nullable(), signal });
      signal.throwIfAborted();
      return result;
    },
    async retireAlignment(input) {
      const result = await bb.sdk.plugins.callRpc({ pluginId: hermesChatsPluginId, method: 'retireAlignment', input: { ...input }, outputSchema: z.null(), signal });
      signal.throwIfAborted();
      return result;
    },
    async openOnboarding(input) {
      const result = await bb.sdk.plugins.callRpc({ pluginId: hermesChatsPluginId, method: 'openOnboarding', input: { ...input }, outputSchema: caseReferenceSchema, signal });
      signal.throwIfAborted();
      return result;
    },
    async findOnboarding(input) {
      const result = await bb.sdk.plugins.callRpc({ pluginId: hermesChatsPluginId, method: 'findOnboarding', input: { ...input }, outputSchema: caseReferenceSchema.nullable(), signal });
      signal.throwIfAborted();
      return result;
    },
    async retireOnboarding(input) {
      const result = await bb.sdk.plugins.callRpc({ pluginId: hermesChatsPluginId, method: 'retireOnboarding', input: { ...input }, outputSchema: z.null(), signal });
      signal.throwIfAborted();
      return result;
    },
  };
}
