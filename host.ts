import { experimental_defineHostEntry } from '@get-bb/plugin-sdk/host';
import { join } from 'node:path';
import { hostContract, discoveredProfileSchema, profileStatusSchema, resolvedProfileSchema } from './host-contract.js';
import { hermesMetadata } from './hermes-host.js';
import { readBinding, writeBinding } from './bot-bindings.js';
import { readMachineMetrics } from './telemetry-host.js';
import { readCheckoutRemotes } from './repo-remotes-host.js';
import { envelopeSchema } from './cofounder-contract.js';

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    machineMetrics: readMachineMetrics,
    checkoutRemotes: readCheckoutRemotes,
    cofounderVerify: async (input, context) => envelopeSchema.parse(await hermesMetadata({ operation: 'cofounder-verify', ...input }, context.signal)),
    cofounderGate: async (input, context) => envelopeSchema.parse(await hermesMetadata({ operation: 'cofounder-gate', ...input }, context.signal)),
    discoverProfiles: async (_input, context) => {
      const result = await hermesMetadata<{ machineName: string; sourceRevision: string; profiles: unknown[] }>({ operation: 'discover' }, context.signal);
      return { ...result, bindingDir: join(context.experimental_paths.dataDir, 'bot-bindings'), profiles: result.profiles.map(p => discoveredProfileSchema.parse(p)) };
    },
    prepareProfile: async (input, context) => discoveredProfileSchema.parse(await hermesMetadata({ operation: 'prepare', ...input }, context.signal)),
    profileStatus: async (input, context) => profileStatusSchema.parse(await hermesMetadata({ operation: 'status', ...input }, context.signal)),
    registerBot: async (input, context) => {
      const profile = discoveredProfileSchema.parse(await hermesMetadata({ operation: 'prepare', name: input.profileName }, context.signal));
      if (profile.homePath !== input.homePath) throw new Error('Selected profile home changed');
      return { bindingDir: await writeBinding(context.experimental_paths.dataDir, input) };
    },
    readBotFiles: async (input, context) => {
      const bot = await readBinding(join(context.experimental_paths.dataDir, 'bot-bindings'), input.threadId);
      const contents = await hermesMetadata<Array<string | null>>({ operation: 'read-many', name: bot.profileName, homePath: bot.homePath, projectId: bot.projectId, relativePaths: input.relativePaths }, context.signal);
      if (!Array.isArray(contents) || contents.length !== input.relativePaths.length) throw new Error('Hermes returned a mismatched memory batch');
      return { contents };
    },
    writeBotFile: async (input, context) => {
      const bot = await readBinding(join(context.experimental_paths.dataDir, 'bot-bindings'), input.threadId);
      await hermesMetadata({ operation: 'write', name: bot.profileName, homePath: bot.homePath, projectId: bot.projectId, relativePath: input.relativePath, content: input.content }, context.signal);
      return {};
    },
    resolveProfile: async (input, context) => resolvedProfileSchema.parse(await hermesMetadata({ operation: 'profile-resolve', profile: input.profile }, context.signal)),
    readProfileFiles: async (input, context) => {
      const contents = await hermesMetadata<Array<string | null>>({ operation: 'profile-read-many', profile: input.profile, homePath: input.homePath, relativePaths: input.relativePaths }, context.signal);
      if (!Array.isArray(contents) || contents.length !== input.relativePaths.length) throw new Error('Hermes returned a mismatched memory batch');
      return { contents };
    },
    writeProfileFile: async (input, context) => {
      await hermesMetadata({ operation: 'profile-write', profile: input.profile, homePath: input.homePath, relativePath: input.relativePath, content: input.content }, context.signal);
      return {};
    },
  },
});
