import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { hostTelemetryContract } from './telemetry-contract.js';
import { envelopeSchema, executionScopeSchema, inboundBridgeOpSchema } from './cofounder-contract.js';

export const profileNameSchema = z.literal('bb_orchestrator');
export const discoveredProfileSchema = z.object({
  name: profileNameSchema, homePath: z.string(), gatewayRunning: z.boolean().nullable(),
  model: z.string().nullable(), provider: z.string().nullable(),
});
export type DiscoveredProfile = z.infer<typeof discoveredProfileSchema>;
export const profileStatusSchema = z.object({
  profile: discoveredProfileSchema, ready: z.boolean(), reason: z.string().nullable(),
  toolPolicyReady: z.boolean(), sourceRevision: z.string(),
  // Installed configuration evidence; live MCP and cancellation behavior need separate proof.
  policySourceMatched: z.boolean(), acpToolsetsConfined: z.boolean(),
  // Minimum configured native MCP/sequential/concurrent deadline, not a live attestation.
  toolTimeoutMs: z.number().int().nonnegative().nullable(),
  reasoningEffort: z.string().nullable().default(null),
  operatingContractVersion: z.number().int().positive().nullable().default(null),
  operatingContextInstalled: z.boolean().default(false),
});
export type ProfileStatus = z.infer<typeof profileStatusSchema>;
export const bindingSchema = z.object({
  profileName: profileNameSchema, homePath: z.string(), threadId: z.string().min(1),
  environmentId: z.string().min(1), projectId: z.string().min(1), hostId: z.string().min(1),
  providerId: z.string().min(1), cwd: z.string().min(1),
});
export type HostBotBinding = z.infer<typeof bindingSchema>;
/** Paths per `readBotFiles`/`readProfileFiles` host call; each file is bounded to 1 MB by the host. */
export const botFileBatchLimit = 64;
/** Hermes's own profile id grammar (`hermes_constants.PROFILE_ID_RE`); `default` names the root Hermes home. */
export const hermesProfileNameSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
/** An existing Hermes profile as Hermes resolves it on the host. */
export const resolvedProfileSchema = z.object({ name: hermesProfileNameSchema, homePath: z.string().min(1), model: z.string().nullable() });
export type ResolvedProfile = z.infer<typeof resolvedProfileSchema>;
/** Paths per `checkoutRemotes` host call. */
export const checkoutRemoteBatchLimit = 200;
/** One checkout's remote URL; `url: null, error: null` means no remote (including a valid non-Git directory). Unknown/read failures retain an error. */
export const checkoutRemoteReadSchema = z.object({ path: z.string(), url: z.string().nullable(), remoteName: z.string().nullable(), error: z.string().nullable() });
export type CheckoutRemoteRead = z.infer<typeof checkoutRemoteReadSchema>;
export const hostContract = defineRpcContract({
  ...hostTelemetryContract,
  discoverProfiles: { input: z.object({}), output: z.object({ machineName: z.string(), sourceRevision: z.string(), bindingDir: z.string(), profiles: z.array(discoveredProfileSchema) }) },
  prepareProfile: { input: z.object({ name: profileNameSchema }), output: discoveredProfileSchema },
  profileStatus: { input: z.object({ name: profileNameSchema }), output: profileStatusSchema },
  registerBot: { input: bindingSchema, output: z.object({ bindingDir: z.string() }) },
  readBotFiles: { input: z.object({ threadId: z.string(), relativePaths: z.array(z.string()).min(1).max(botFileBatchLimit) }), output: z.object({ contents: z.array(z.string().nullable()) }) },
  writeBotFile: { input: z.object({ threadId: z.string(), relativePath: z.string(), content: z.string().max(1_000_000) }), output: z.object({}) },
  /** Any existing Hermes profile (a Hermes Chats bot's). Separate from the bb_orchestrator-only registration ops above. */
  resolveProfile: { input: z.object({ profile: hermesProfileNameSchema }), output: resolvedProfileSchema },
  /** Files beneath `orchestrator/projects/<project>/` of a profile whose home Hermes still resolves to `homePath`. */
  readProfileFiles: { input: z.object({ profile: hermesProfileNameSchema, homePath: z.string().min(1), relativePaths: z.array(z.string()).min(1).max(botFileBatchLimit) }), output: z.object({ contents: z.array(z.string().nullable()) }) },
  writeProfileFile: { input: z.object({ profile: hermesProfileNameSchema, homePath: z.string().min(1), relativePath: z.string(), content: z.string().max(1_000_000) }), output: z.object({}) },
  /** Read-only `git remote` lookups for BB project checkouts on this host; per-path errors, never a batch failure. */
  checkoutRemotes: { input: z.object({ paths: z.array(z.string()).min(1).max(checkoutRemoteBatchLimit) }), output: z.object({ remotes: z.array(checkoutRemoteReadSchema) }) },
  cofounderVerify: { input: z.object({ profile: hermesProfileNameSchema, homePath: z.string().min(1), botKey: z.string().min(1).max(256), expectedOp: inboundBridgeOpSchema, envelope: envelopeSchema }).strict(), output: envelopeSchema },
  cofounderGate: { input: z.object({ profile: hermesProfileNameSchema, homePath: z.string().min(1), botKey: z.string().min(1).max(256), policyRevision: z.number().int().positive(), scope: executionScopeSchema }).strict(), output: envelopeSchema },
});
