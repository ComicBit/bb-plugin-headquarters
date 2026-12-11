import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { createFakePluginHost, type FakePluginHost } from '@get-bb/plugin-sdk/testing';
import { createOperatorConfirmation } from '../src/confirmation.js';
import { confirmationPayloadSchema } from '../src/confirmation-contract.js';
import { operatorReceiptSchema } from '../src/knowledge-contract.js';

const input = () => ({ threadId: 'bot-chat', proposalId: randomUUID(), digest: 'exact-digest', title: 'Exact approval', intro: 'Approve only these exact bytes.', rows: [{ label: 'Scope', value: 'owner/repo' }], details: '{"exact":true}' });
async function pendingForm(host: FakePluginHost) {
  for (let attempt = 0; attempt < 1000; attempt++) {
    const form = host.harness.inspection.pendingInteractions[0];
    if (form) return form;
    await setImmediate();
  }
  assert.fail('The native form did not open');
}

test('native timeout is durable and never reopened with a fresh budget', async t => {
  const host = createFakePluginHost(); t.after(() => host.harness.lifecycle.dispose());
  const proposal = input();
  const confirmation = createOperatorConfirmation(host.bb, async () => 100);
  assert.equal(await confirmation.confirm(proposal), null);
  let budgetCalls = 0; let reopened = 0;
  const replacement = createOperatorConfirmation(host.bb, async () => { budgetCalls++; return 60_000; });
  assert.equal(await replacement.confirm({ ...proposal, onReopen: async () => { reopened++; } }), null);
  assert.equal(budgetCalls, 0);
  assert.equal(reopened, 0);
  assert.equal(host.harness.inspection.pendingInteractions.length, 0);
});

test('reload preserves the original deadline and refuses an expired retained request explicitly', async t => {
  let host = createFakePluginHost(); t.after(() => host.harness.lifecycle.dispose());
  const lifetime = new AbortController();
  host.bb.onDispose(() => { lifetime.abort(new Error('reload')); });
  const proposal = input(); const key = `confirmation/proposals/${proposal.threadId}/${proposal.proposalId}`;
  const original = createOperatorConfirmation(host.bb, async () => 60_000);
  const pending = original.confirm({ ...proposal, signal: lifetime.signal, lifetimeSignal: lifetime.signal });
  const rejected = assert.rejects(pending, /reload/);
  await pendingForm(host);
  host = await host.harness.lifecycle.reload(() => {}); await rejected;
  const saved = await host.bb.storage.kv.get<object>(key); assert.ok(saved);
  await host.bb.storage.kv.set(key, { ...saved, deadline: Date.now() - 1 });
  let reopened = 0;
  const replacement = createOperatorConfirmation(host.bb, async () => { throw new Error('Must not renew the original budget'); });
  await assert.rejects(replacement.confirm({ ...proposal, onReopen: async () => { reopened++; } }), /original.*deadline expired/);
  assert.equal(await replacement.confirm(proposal), null);
  assert.equal(reopened, 0);
  assert.equal(host.harness.inspection.pendingInteractions.length, 0);
});

test('an actual native nonce mismatch is terminal, cannot issue a receipt, and does not reopen', async t => {
  const host = createFakePluginHost(); t.after(() => host.harness.lifecycle.dispose());
  const proposal = input();
  const confirmation = createOperatorConfirmation(host.bb, async () => 60_000);
  const pending = confirmation.confirm(proposal);
  const rejected = assert.rejects(pending, /does not match/);
  const form = await pendingForm(host);
  host.harness.behavior.submitInteraction(form.id, { nonce: randomUUID(), decision: 'approve' });
  await rejected;
  assert.deepEqual(await host.bb.storage.kv.list('confirmation/receipts/'), []);
  const replacement = createOperatorConfirmation(host.bb, async () => 60_000);
  assert.equal(await replacement.confirm(proposal), null);
  assert.equal(host.harness.inspection.pendingInteractions.length, 0);
});

test('accepted native receipt is atomic even if unload interrupts the secondary receipt index', async t => {
  let host = createFakePluginHost(); t.after(() => host.harness.lifecycle.dispose());
  const lifetime = new AbortController();
  host.bb.onDispose(() => { lifetime.abort(new Error('reload')); });
  const proposal = input();
  const set = host.bb.storage.kv.set.bind(host.bb.storage.kv);
  host.bb.storage.kv.set = async (key, value) => {
    if (key.startsWith('confirmation/receipts/')) { lifetime.abort(new Error('Unload after atomic receipt')); throw new Error('Receipt index interrupted'); }
    await set(key, value);
  };
  const original = createOperatorConfirmation(host.bb, async () => 60_000);
  const pending = original.confirm({ ...proposal, signal: lifetime.signal, lifetimeSignal: lifetime.signal });
  const rejected = assert.rejects(pending, /Receipt index interrupted/);
  const form = await pendingForm(host);
  host.harness.behavior.submitInteraction(form.id, { nonce: confirmationPayloadSchema.parse(form.payload).nonce, decision: 'approve' });
  await rejected;
  assert.deepEqual(await host.bb.storage.kv.list('confirmation/receipts/'), []);
  host = await host.harness.lifecycle.reload(() => {});
  let reopened = 0;
  const replacement = createOperatorConfirmation(host.bb, async () => { throw new Error('Accepted receipt must not request another approval'); });
  const receipt = operatorReceiptSchema.parse(await replacement.confirm({ ...proposal, onReopen: async () => { reopened++; } }));
  assert.equal(await replacement.verify(receipt, proposal), true);
  assert.equal(reopened, 0);
  assert.equal(host.harness.inspection.pendingInteractions.length, 0);
});

test('recovery refuses changed exact native details without reopening the retained proposal', async t => {
  let host = createFakePluginHost(); t.after(() => host.harness.lifecycle.dispose());
  const lifetime = new AbortController();
  host.bb.onDispose(() => { lifetime.abort(new Error('reload')); });
  const proposal = input();
  const pending = createOperatorConfirmation(host.bb, async () => 60_000).confirm({ ...proposal, signal: lifetime.signal, lifetimeSignal: lifetime.signal });
  const rejected = assert.rejects(pending, /reload/);
  await pendingForm(host); host = await host.harness.lifecycle.reload(() => {}); await rejected;
  const replacement = createOperatorConfirmation(host.bb, async () => 60_000);
  await assert.rejects(replacement.confirm({ ...proposal, details: '{"exact":false}' }), /payload changed/);
  assert.equal(host.harness.inspection.pendingInteractions.length, 0);
});
