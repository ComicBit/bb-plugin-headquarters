import assert from 'node:assert/strict';
import test from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { createHeadquartersIntegration, headquartersIntegrationContract } from '../src/headquarters-integration.js';
import { controlThreadsSchema, migrationSchema } from 'bb-plugin-nudger/contract';

const nudger = { experimental_caller: { kind: 'plugin' as const, pluginId: 'nudger' } };
function fixture(settings: Record<string, unknown> = {}) {
  const { bb, harness } = createFakePluginHost({ pluginId: 'orchestrator' });
  bb.rpc.register(headquartersIntegrationContract, createHeadquartersIntegration({ bb, controls: async () => ['selected-native', 'original-hermes'], legacySettings: async () => settings }));
  return { bb, harness };
}

test('migration and control RPCs reject clients and foreign plugins before reading legacy state', async t => {
  const h = fixture({ typesafeApiKey: 'server-only-secret' }); t.after(() => h.harness.dispose());
  for (const method of ['nudger_export_v1', 'headquarters_controls_v1']) {
    await assert.rejects(h.harness.callRpc(method, { version: 1 }), /authenticated Nudger/);
    await assert.rejects(h.harness.callRpc(method, { version: 1 }, { experimental_caller: { kind: 'plugin', pluginId: 'another-plugin' } }), /authenticated Nudger/);
  }
  const controls = controlThreadsSchema.parse(await h.harness.callRpc('headquarters_controls_v1', { version: 1 }, nudger));
  assert.deepEqual(controls.threadIds, ['selected-native', 'original-hermes']);
  const exported = migrationSchema.parse(await h.harness.callRpc('nudger_export_v1', { version: 1 }, nudger));
  assert.equal(exported.settings.typesafeApiKey, 'server-only-secret');
  assert.equal(h.harness.logEntries.some(entry => entry.message.includes('server-only-secret')), false);
  assert.deepEqual(h.harness.realtimeSignals, []);
});

test('authenticated export preserves exact legacy toggles, counts, pending records and history while excluding unrelated data', async t => {
  const h = fixture({ detector: 'jev', hostId: 'enrolled-host', typesafeApiKey: 'legacy-key', forwardNeedsYouToOrchestrator: true }); t.after(() => h.harness.dispose());
  const allowed = {
    'continuation.off.thread': true,
    'continuation.sentCounts': { thread: 8 },
    'continuation.log': [{ outcome: 'sent', at: 1 }],
    'continuation.nudge.pending': { state: 'countdown', sendAt: 1000 },
    'recovery.paused': true,
    'recovery.records.thread': [{ action: 'reported' }],
    'recovery.stopped.thread': 123,
    'usage.detector.jev.2026-10-10': { requests: 3, errors: 1, inputTokens: 200, outputTokens: 20 },
    'detector/synthetic-shadow': { stored: 'comparison' },
  };
  for (const [key, value] of Object.entries(allowed)) await h.bb.storage.kv.set(key, value);
  await h.bb.storage.kv.set('conversation/selection-v1', { selected: 'private' });
  await h.bb.storage.kv.set('knowledge/proposal/private', { approval: 'private' });
  const result = migrationSchema.parse(await h.harness.callRpc('nudger_export_v1', { version: 1 }, nudger));
  assert.deepEqual(Object.fromEntries(result.entries.map(entry => [entry.key, entry.value])), allowed);
  assert.deepEqual(result.settings, { detector: 'jev', hostId: 'enrolled-host', typesafeApiKey: 'legacy-key' });
  assert.equal(result.nextCursor, null);
  assert.equal(await h.bb.storage.kv.get('recovery.paused'), true);
  assert.deepEqual(h.harness.sdk.calls, []);
});

test('migration export paginates every key deterministically with bounded rows and bytes and omits unreachable secrets', async t => {
  const h = fixture({ hostId: 'host' }); t.after(() => h.harness.dispose());
  for (let index = 0; index < 205; index++) await h.bb.storage.kv.set(`recovery.stopped.${String(index).padStart(3, '0')}`, index);
  const first = migrationSchema.parse(await h.harness.callRpc('nudger_export_v1', { version: 1 }, nudger));
  assert.equal(first.entries.length, 200); assert.ok(first.nextCursor);
  const second = migrationSchema.parse(await h.harness.callRpc('nudger_export_v1', { version: 1, cursor: first.nextCursor }, nudger));
  assert.equal(second.entries.length, 5); assert.equal(second.nextCursor, null);
  assert.equal(new Set([...first.entries, ...second.entries].map(entry => entry.key)).size, 205);
  assert.equal(first.settings.typesafeApiKey, undefined);
  assert.equal(first.settings.detector, undefined);
  for (let index = 0; index < 5; index++) await h.bb.storage.kv.set(`continuation.nudge.large-${index}`, { text: 'x'.repeat(150_000) });
  const large = migrationSchema.parse(await h.harness.callRpc('nudger_export_v1', { version: 1 }, nudger));
  assert.ok(Buffer.byteLength(JSON.stringify(large)) < 512 * 1024);
  assert.ok(large.nextCursor);
  await assert.rejects(h.harness.callRpc('nudger_export_v1', { version: 1, cursor: 'knowledge/private' }, nudger));
});
