import assert from "node:assert/strict";
import test from "node:test";
import { ATTENTION_STATE_KEY, ATTENTION_STATE_LIMIT, RESOLVED_RETENTION_MS, attentionFingerprint, createAttentionStateStore, reconcileDismissals, type AttentionDismissal } from "../src/attention-state.js";

function memoryKv() {
  const values = new Map<string, unknown>();
  return { values, kv: { get: async <T>(key: string) => structuredClone(values.get(key)) as T | undefined, set: async (key: string, value: unknown) => { values.set(key, structuredClone(value)); } } };
}
const NOW = Date.parse("2026-10-14T12:00:00Z");
const fp = (n: number) => attentionFingerprint(`thread-${n}`, "decision", `nudger:message-${n}:1`);

test("a fingerprint names one ending: stable for the same thread, kind and source revision, different otherwise", () => {
  const one = attentionFingerprint("thr", "decision", "nudger:msg:7");
  assert.match(one, /^[0-9a-f]{64}$/);
  assert.equal(attentionFingerprint("thr", "decision", "nudger:msg:7"), one);
  assert.notEqual(attentionFingerprint("thr", "decision", "nudger:msg:8"), one);
  assert.notEqual(attentionFingerprint("thr", "blocker", "nudger:msg:7"), one);
  assert.notEqual(attentionFingerprint("other", "decision", "nudger:msg:7"), one);
});

test("a dismissal persists across a reload of the store", async () => {
  const { kv, values } = memoryKv();
  await createAttentionStateStore(kv).dismiss(fp(1), "thread-1", NOW);
  assert.deepEqual(values.get(ATTENTION_STATE_KEY), { version: 1, dismissals: [{ fingerprint: fp(1), threadId: "thread-1", dismissedAt: new Date(NOW).toISOString(), resolvedAt: null }] });
  const reloaded = createAttentionStateStore(kv);
  assert.deepEqual((await reloaded.dismissals()).map(entry => entry.fingerprint), [fp(1)]);
});

test("an unreadable stored record yields no dismissals instead of failing the card", async () => {
  const { kv, values } = memoryKv();
  values.set(ATTENTION_STATE_KEY, { version: 9 });
  assert.deepEqual(await createAttentionStateStore(kv).dismissals(), []);
});

test("dismissals whose ending is gone are resolved, revived if it returns, and pruned after retention", async () => {
  const { kv } = memoryKv();
  const store = createAttentionStateStore(kv);
  await store.dismiss(fp(1), "thread-1", NOW);
  await store.dismiss(fp(2), "thread-2", NOW);
  const resolved = await store.reconcile(new Set([fp(2)]), NOW + 1000);
  assert.deepEqual(resolved.map(entry => [entry.fingerprint, entry.resolvedAt]), [[fp(1), new Date(NOW + 1000).toISOString()], [fp(2), null]]);
  // The same ending re-published (e.g. Nudger restarted) is still dismissed and current again.
  assert.equal((await store.reconcile(new Set([fp(1), fp(2)]), NOW + 2000))[0]!.resolvedAt, null);
  await store.reconcile(new Set([fp(2)]), NOW + 3000);
  const pruned = await createAttentionStateStore(kv).reconcile(new Set([fp(2)]), NOW + 3000 + RESOLVED_RETENTION_MS + 1);
  assert.deepEqual(pruned.map(entry => entry.fingerprint), [fp(2)]);
});

test("storage stays bounded: resolved dismissals go first, then the oldest", () => {
  const at = (offset: number) => new Date(NOW + offset).toISOString();
  const entries: AttentionDismissal[] = Array.from({ length: ATTENTION_STATE_LIMIT + 2 }, (_, index) => ({ fingerprint: fp(index), threadId: `thread-${index}`, dismissedAt: at(index), resolvedAt: null }));
  const current = new Set(entries.map(entry => entry.fingerprint).filter(value => value !== fp(400)));
  const bounded = reconcileDismissals(entries, current, NOW + 10_000);
  assert.equal(bounded.length, ATTENTION_STATE_LIMIT);
  // fp(400) was just resolved and goes first; then the oldest current one.
  assert.equal(bounded.some(entry => entry.fingerprint === fp(400) || entry.fingerprint === fp(0)), false);
  assert.equal(reconcileDismissals(bounded, current, NOW + 10_000), bounded);
});
