import { defineRpcContract, type BbPluginApi, type ExperimentalPluginRpcHandlerContext } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { controlThreadsSchema, migrationKeySchema, migrationRequestSchema, migrationSchema, migrationSettingsSchema, versionSchema, type MigrationPage } from 'bb-plugin-nudger/contract';

export const headquartersIntegrationContract = defineRpcContract({
  headquarters_controls_v1: { input: versionSchema, output: controlThreadsSchema },
  nudger_export_v1: { input: migrationRequestSchema, output: migrationSchema },
});
export function createHeadquartersIntegration({ bb, controls, legacySettings }: {
  bb: BbPluginApi; controls(): Promise<string[]>; legacySettings(): Promise<unknown>;
}) {
  function authenticate(context: ExperimentalPluginRpcHandlerContext) {
    if (context.experimental_caller.kind !== 'plugin' || context.experimental_caller.pluginId !== 'nudger') throw new Error('This migration/control endpoint is available only to the authenticated Nudger plugin.');
  }
  return {
    async headquarters_controls_v1(_input: { version: 1 }, context: ExperimentalPluginRpcHandlerContext) {
      authenticate(context);
      return { version: 1 as const, threadIds: await controls() };
    },
    async nudger_export_v1({ cursor }: { version: 1; cursor: string | null }, context: ExperimentalPluginRpcHandlerContext) {
      authenticate(context);
      if (cursor !== null) migrationKeySchema.parse(cursor);
      const keys = (await bb.storage.kv.list()).filter(key => migrationKeySchema.safeParse(key).success).sort();
      const remaining = keys.filter(key => cursor === null || key > cursor);
      const entries: MigrationPage['entries'] = [];
      let bytes = 0;
      let lastKey: string | null = cursor;
      for (const key of remaining) {
        const value = await bb.storage.kv.get<unknown>(key);
        const entry = value === undefined ? null : { key, value: z.json().parse(value) };
        const entryBytes = entry ? Buffer.byteLength(JSON.stringify(entry)) : 0;
        if (entries.length && (entries.length === 200 || bytes + entryBytes > 512 * 1024)) break;
        if (entry) { entries.push(entry); bytes += entryBytes; }
        lastKey = key;
      }
      // Secret fields are returned only if the public server-side settings handle still exposes them.
      // Public getSettings intentionally omits secrets; never inspect BB's database or secret files.
      const raw = await legacySettings();
      const values = z.record(z.string(), z.unknown()).parse(raw);
      const settings = migrationSettingsSchema.parse({
        ...typeof values.detector === 'string' && ['none', 'luna', 'jev'].includes(values.detector) ? { detector: values.detector } : {},
        ...typeof values.typesafeApiKey === 'string' && values.typesafeApiKey ? { typesafeApiKey: values.typesafeApiKey } : {},
        ...typeof values.hostId === 'string' && values.hostId ? { hostId: values.hostId } : {},
      });
      return migrationSchema.parse({ version: 1, entries, settings, nextCursor: remaining.some(key => lastKey === null || key > lastKey) ? lastKey : null });
    },
  };
}
