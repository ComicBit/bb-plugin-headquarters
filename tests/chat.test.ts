import assert from "node:assert/strict";
import { test } from "node:test";
import type { MessageDispatchHookContext, PluginThreadEventPayloads } from "@get-bb/plugin-sdk";
import { createFakePluginHost, makeMessageDispatchHookContext, makeQueueEntry, makeThreadResponse, type FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import { legacyOperatingContractVersion as operatingContractVersion } from "../src/bot-contract.js";
import { createBotRuntime, hermesAgentProviderId } from "../src/bots.js";
import { chatInteraction, chatStateSchema, createChat, latestReplies, NOT_ORCHESTRATOR_THREAD, watchChat, type ChatAnswer } from "../src/chat.js";
import { attachmentsProblem, CHAT_ATTACHMENT_MAX_COUNT, chatAttachmentSchema, formatAttachmentSize } from "../src/chat-attachments.js";
import { confirmationRendererId } from "../src/confirmation-contract.js";
import type { ThreadEventRow } from "../src/bot-contract.js";

type Interaction = PluginThreadEventPayloads["interaction.pending"]["interaction"];

const pluginId = "orchestrator";
const ownThreadId = "thr_orchestrator";
const foreignThreadId = "thr_someone_else";
const provider = { createdAt: 10, expiresAt: null, providerId: hermesAgentProviderId, providerRequestId: "request", providerThreadId: "session",
  resolution: null, resolvedAt: null, status: "pending" as const, statusReason: null, threadId: ownThreadId, turnId: "turn" };
const sessionGrant = { network: null, fileSystem: { read: ["/checkout"], write: ["/checkout/out"] } };
const commandApproval: Interaction = { ...provider, id: "command", payload: { kind: "approval", availableDecisions: ["deny", "allow_once", "allow_for_session"], reason: "Needs the repository status",
  subject: { kind: "command", command: "git status", cwd: "/checkout", itemId: "item-1", actions: [], sessionGrant } } };
const grantApproval: Interaction = { ...provider, id: "grant", payload: { kind: "approval", availableDecisions: ["allow_once", "deny"], reason: null,
  subject: { kind: "permission_grant", itemId: "item-2", toolName: "orchestrator_publish", permissions: { network: { enabled: true }, fileSystem: { read: ["/notes"], write: [] } } } } };
const question: Interaction = { ...provider, id: "question", payload: { kind: "user_question", questions: [{ id: "q1", prompt: "Which project first?", shortLabel: "Project",
  multiSelect: false, allowFreeText: true, options: [{ label: "Studio", value: "studio", description: "The app" }, { label: "Build host", value: "build-host" }] }] } };
const proposal: Interaction = { id: "proposal", createdAt: 20, expiresAt: 99, origin: { kind: "plugin", pluginId, rendererId: confirmationRendererId },
  payload: { kind: "plugin", title: "Publish the sprint plan", data: { nonce: "n", proposalId: "p" }, presentation: { icon: { glyph: "Orbit" }, label: { pending: "Approve", completed: "Approved" }, detail: "Three issues" } },
  resolution: null, resolvedAt: null, status: "pending", statusReason: null, threadId: ownThreadId, turnId: null };
const providerRequest: Interaction = { ...provider, id: "request", payload: { kind: "hermes/clarify", title: "Pick a model", data: { choices: 2 } } };

async function fixture() {
  const profile = { name: "bb_orchestrator" as const, homePath: "/home/operator/.hermes/profiles/bb_orchestrator", gatewayRunning: false, model: "model", provider: "provider" };
  const status = { profile, ready: true, reason: null, toolPolicyReady: true, sourceRevision: "revision", policySourceMatched: true, acpToolsetsConfined: true, toolTimeoutMs: 300_000, reasoningEffort: null, operatingContractVersion, operatingContextInstalled: true };
  const thread = makeThreadResponse({ id: ownThreadId, environmentId: "environment", providerId: hermesAgentProviderId, projectId: "project" });
  const environment = { id: "environment", hostId: "build-host", projectId: "project", path: "/checkout" };
  const interactions: Interaction[] = [];
  const failures: ThreadEventRow[] = [];
  const core = { busy: false };
  const queuedRow = makeQueueEntry({ id: "queued_chat", threadId: ownThreadId, origin: "plugin", originPluginId: pluginId });
  const { bb, harness } = createFakePluginHost({ pluginId,
    experimental_callHostRpc: ({ method }) => {
      if (method === "prepareProfile") return profile;
      if (method === "profileStatus") return status;
      if (method === "registerBot") return { bindingDir: "/private/bindings" };
      throw new Error(`Unexpected host call ${method}`);
    },
    sdk: {
      hosts: { get: async () => ({ id: "build-host", name: "Build host" }) },
      environments: { get: async () => environment },
      threads: {
        get: async ({ threadId }) => { if (threadId !== thread.id) throw new Error("missing thread"); return thread; },
        // Core's queue-if-active: a busy thread queues the row; idle, the inline attempt passes the dispatch hook first.
        send: async ({ threadId }) => {
          if (core.busy) return { ok: true, delivery: "queued", queuedMessage: queuedRow };
          const decision = await dispatch(dispatchContext(threadId, []));
          if (decision.action !== "proceed") throw new Error(decision.message);
          return { ok: true, delivery: "sent" };
        },
        stop: async () => ({ ok: true }),
        events: { list: async ({ types, afterSeq, beforeSeq, order, limit }) => {
          if (Number(limit ?? 100) > 100) throw new Error("Thread event limit cannot exceed 100");
          return failures.filter(row => (!types || (types as readonly string[]).includes(row.type)) && (afterSeq === undefined || row.seq > Number(afterSeq)) && (beforeSeq === undefined || row.seq < Number(beforeSeq)))
            .sort((a, b) => order === "asc" ? a.seq - b.seq : b.seq - a.seq).slice(0, Number(limit ?? 100));
        } },
        interactions: {
          list: async () => interactions,
          get: async ({ interactionId }) => interactions.find(interaction => interaction.id === interactionId),
          resolve: async () => ({}), respond: async () => ({}), cancel: async () => ({}),
        },
      },
    },
  });
  const bots = createBotRuntime({ bb, legacyHostId: "build-host", projectId: "project", environmentId: "environment" });
  await bots.attachExisting(ownThreadId);
  const dispatch = (context: MessageDispatchHookContext) => bots.admitDispatch(context);
  /** A plugin-origin dispatch attempt, inline (no rows) or draining queued rows. */
  function dispatchContext(threadId: string, queuedMessages: MessageDispatchHookContext["queuedMessages"]): MessageDispatchHookContext {
    const own = threadId === ownThreadId;
    return makeMessageDispatchHookContext({
      thread: own ? thread : { id: threadId, providerId: "codex" }, environment: own ? environment : null, host: { id: "build-host" }, project: { id: own ? "project" : "elsewhere" },
      requestedExecution: { providerId: own ? hermesAgentProviderId : "codex" }, attempt: "start-turn", origin: "plugin", originPluginId: pluginId, queuedMessages,
    });
  }
  const chat = createChat({ bb, isOrchestratorThread: threadId => bots.isRegistered(threadId) });
  return { bb, harness, bots, chat, dispatch, dispatchContext, thread, interactions, failures, core, queuedRow };
}
const callsFor = (harness: FakePluginHarness, threadId: string) => harness.sdk.calls.filter(call => (call.args[0] as { threadId?: string } | undefined)?.threadId === threadId);

test("every chat call refuses a thread other than the registered Orchestrator conversation, before touching it", async () => {
  const h = await fixture();
  const refused = { message: NOT_ORCHESTRATOR_THREAD };
  await assert.rejects(h.chat.state(foreignThreadId), refused);
  await assert.rejects(h.chat.send(foreignThreadId, "hello"), refused);
  await assert.rejects(h.chat.stop(foreignThreadId), refused);
  await assert.rejects(h.chat.answer(foreignThreadId, "command", { kind: "cancel" }), refused);
  assert.deepEqual(callsFor(h.harness, foreignThreadId), []);
});

test("chat state reads the conversation's run status, its failure and only pending interactions", async () => {
  const h = await fixture();
  h.interactions.push(commandApproval, { ...grantApproval, status: "resolved" });
  const idle = await h.chat.state(ownThreadId);
  assert.deepEqual({ ...idle, interactions: idle.interactions.map(interaction => interaction.id) }, { threadId: ownThreadId, projectId: "project", status: "idle", running: false, awaitingReply: false, error: null, interactions: ["command"], replies: [], userMessages: [] });
  assert.equal(chatStateSchema.safeParse(idle).success, true);
  // A busy thread whose runtime still reads idle is working, as on the dashboard.
  h.thread.status = "active";
  assert.deepEqual(await h.chat.state(ownThreadId).then(({ status, running }) => ({ status, running })), { status: "active", running: true });
  h.thread.status = "error"; h.thread.runtime.displayStatus = "error";
  assert.equal((await h.chat.state(ownThreadId)).error, "The latest run failed.");
  h.failures.push({ id: "failure", threadId: ownThreadId, seq: 9, createdAt: 9, scope: { kind: "thread" }, type: "system/error", data: { message: "Provider   exited\nwith code 1" } });
  const failed = await h.chat.state(ownThreadId);
  assert.deepEqual({ status: failed.status, running: failed.running, error: failed.error }, { status: "error", running: false, error: "Provider exited with code 1" });
});

test("bubbles are Hermes's two latest top-level replies, never tool-call children or compaction notes", () => {
  const item = (seq: number, turnId: string, item: Record<string, unknown>) => ({ id: `row-${seq}`, threadId: ownThreadId, seq, createdAt: seq * 1_000, scope: { kind: "turn", turnId }, type: "item/completed", data: { item } }) as unknown as ThreadEventRow;
  const newestFirst = [
    item(6, "t3", { type: "agentMessage", id: "compacted", text: "Compaction complete. Tokens: 9 -> 1" }),
    item(5, "t3", { type: "contextCompaction", id: "compaction" }),
    item(4, "t2", { type: "agentMessage", id: "child", text: "Sub-agent notes", parentToolCallId: "call" }),
    item(3, "t2", { type: "agentMessage", id: "latest", text: "  Studio is ready to ship.  " }),
    item(2, "t1", { type: "agentMessage", id: "earlier", text: "The checkout fix is ready." }),
    item(1, "t1", { type: "agentMessage", id: "oldest", text: "Starting." }),
  ];
  assert.deepEqual(latestReplies(newestFirst), [{ id: "earlier", text: "The checkout fix is ready.", at: 2_000, streaming: false }, { id: "latest", text: "Studio is ready to ship.", at: 3_000, streaming: false }]);
  assert.deepEqual(latestReplies([]), []);
});

function chatEvent(seq: number, turnId: string, type: ThreadEventRow["type"], data: Record<string, unknown>): ThreadEventRow {
  return { id: `event-${seq}`, threadId: ownThreadId, seq, createdAt: seq * 1_000, scope: { kind: "turn", turnId }, type,
    data: { providerThreadId: "session", ...data } } as unknown as ThreadEventRow;
}
const started = (seq: number, turnId = "live") => chatEvent(seq, turnId, "turn/started", {});
const messageStarted = (seq: number, id: string, text = "", turnId = "live", parentToolCallId?: string) =>
  chatEvent(seq, turnId, "item/started", { item: { type: "agentMessage", id, text, ...(parentToolCallId ? { parentToolCallId } : {}) } });
const delta = (seq: number, itemId: string, text: string, turnId = "live", parentToolCallId?: string) =>
  chatEvent(seq, turnId, "item/agentMessage/delta", { itemId, delta: text, ...(parentToolCallId ? { parentToolCallId } : {}) });
const completed = (seq: number, id: string, text: string, turnId = "live") =>
  chatEvent(seq, turnId, "item/completed", { item: { type: "agentMessage", id, text } });

test("real SDK started and delta rows grow one root bubble, then completion replaces it once", async () => {
  const h = await fixture();
  h.thread.status = "active";
  h.failures.push(started(1), messageStarted(2, "reply", "Checking "));
  assert.deepEqual((await h.chat.state(ownThreadId)).replies, [{ id: "reply", text: "Checking", at: 2_000, streaming: true }]);
  h.failures.push(delta(3, "reply", "the "), delta(4, "reply", "checkout."));
  const partial = (await h.chat.state(ownThreadId)).replies;
  assert.deepEqual(partial, [{ id: "reply", text: "Checking the checkout.", at: 2_000, streaming: true }]);
  assert.equal(chatStateSchema.safeParse(await h.chat.state(ownThreadId)).success, true);
  assert.deepEqual((await h.chat.state(ownThreadId)).replies, partial, "refreshing never reapplies a delta");
  h.failures.push(completed(5, "reply", "The checkout is ready."), delta(6, "reply", "stale delta"),
    chatEvent(7, "live", "turn/completed", { status: "completed" }));
  h.thread.status = "idle";
  assert.deepEqual((await h.chat.state(ownThreadId)).replies, [{ id: "reply", text: "The checkout is ready.", at: 5_000, streaming: false }]);
});

test("sent user messages remain alongside completed replies and survive chat service reload", async () => {
  const h = await fixture();
  h.failures.push({ ...chatEvent(1, "live", "client/turn/requested", {
    requestId: "request-1", direction: "outbound", initiator: "user", senderThreadId: null,
    input: [{ type: "text", text: "Keep my message visible.", mentions: [] }],
  }), scope: { kind: "thread" } }, started(2));
  const expected = [{ id: "request-1", seq: 1, text: "Keep my message visible.", files: 0, at: 1_000 }];
  h.thread.status = "active";
  assert.deepEqual((await h.chat.state(ownThreadId)).userMessages, expected);
  h.failures.push(messageStarted(3, "reply"), delta(4, "reply", "Your message stays."));
  assert.deepEqual((await h.chat.state(ownThreadId)).userMessages, expected);
  h.failures.push(completed(5, "reply", "Your message stays."), chatEvent(6, "live", "turn/completed", { status: "completed" }));
  h.thread.status = "idle";
  const final = await h.chat.state(ownThreadId);
  assert.deepEqual(final.userMessages, expected);
  assert.deepEqual(final.replies, [{ id: "reply", text: "Your message stays.", at: 5_000, streaming: false }]);
  const reloaded = createChat({ bb: h.bb, isOrchestratorThread: id => id === ownThreadId });
  assert.deepEqual((await reloaded.state(ownThreadId)).userMessages, expected);
});

test("typing is reserved for a running turn without text, not old history or an already completed reply", async () => {
  const h = await fixture();
  h.thread.status = "active";
  h.failures.push(completed(1, "old", "An older turn.", "old"), started(2), messageStarted(3, "reply"));
  assert.equal((await h.chat.state(ownThreadId)).awaitingReply, true);
  h.failures.push(delta(4, "reply", "Already visible."));
  assert.equal((await h.chat.state(ownThreadId)).awaitingReply, false);
  h.failures.push(completed(5, "reply", "Finished text."));
  const completedWhileActive = await h.chat.state(ownThreadId);
  assert.equal(completedWhileActive.awaitingReply, false);
  assert.equal(completedWhileActive.replies.at(-1)?.streaming, false);
  h.failures.push(started(6, "next"), messageStarted(7, "next-reply", "", "next"));
  assert.equal((await h.chat.state(ownThreadId)).awaitingReply, true);
  h.thread.status = "idle";
  assert.equal((await h.chat.state(ownThreadId)).awaitingReply, false);
});

test("overlapping dashboard readers share hydration without multiplying deltas", async () => {
  const h = await fixture();
  h.thread.status = "active";
  h.failures.push(started(1), messageStarted(2, "reply"), delta(3, "reply", "One "), delta(4, "reply", "reply."));
  const snapshots = await Promise.all([h.chat.state(ownThreadId), h.chat.state(ownThreadId)]);
  for (const state of snapshots) assert.deepEqual(state.replies, [{ id: "reply", text: "One reply.", at: 2_000, streaming: true }]);
  assert.deepEqual((await h.chat.state(ownThreadId)).replies, snapshots[0]!.replies);
});

test("only proven root message text streams, never orphan deltas, tool children or compaction output", async () => {
  const h = await fixture();
  h.thread.status = "active";
  h.failures.push(completed(1, "previous", "Earlier reply.", "old"), started(2),
    delta(3, "unknown", "Not proven root"), messageStarted(4, "child", "", "live", "tool"),
    delta(5, "child", "Private tool output", "live", "tool"), messageStarted(6, "root"), delta(7, "root", "Visible reply"));
  assert.deepEqual((await h.chat.state(ownThreadId)).replies.map(({ id, text, streaming }) => ({ id, text, streaming })), [
    { id: "previous", text: "Earlier reply.", streaming: false }, { id: "root", text: "Visible reply", streaming: true },
  ]);
  h.failures.push(chatEvent(8, "live", "item/started", { item: { id: "compact", type: "contextCompaction" } }),
    completed(9, "root", "Compaction complete."));
  assert.deepEqual((await h.chat.state(ownThreadId)).replies.map(reply => reply.id), ["previous"]);
});

test("idle and failure retire the streaming flag; a new root turn drops an old unfinished item", async () => {
  const h = await fixture();
  h.thread.status = "active";
  h.failures.push(started(1), messageStarted(2, "partial"), delta(3, "partial", "Work so far."));
  assert.equal((await h.chat.state(ownThreadId)).replies[0]?.streaming, true);
  h.thread.status = "idle";
  assert.deepEqual((await h.chat.state(ownThreadId)).replies, [{ id: "partial", text: "Work so far.", at: 2_000, streaming: false }]);
  h.thread.status = "error"; h.thread.runtime.displayStatus = "error";
  h.failures.push({ id: "failure", threadId: ownThreadId, seq: 4, createdAt: 4_000, scope: { kind: "thread" }, type: "system/error", data: { message: "Disconnected" } });
  const failed = await h.chat.state(ownThreadId);
  assert.equal(failed.replies[0]?.streaming, false);
  assert.equal(failed.error, "Disconnected");
  h.thread.status = "active"; h.thread.runtime.displayStatus = "active";
  h.failures.push(started(5, "next"), messageStarted(6, "next-reply", "", "next"), delta(7, "next-reply", "New reply", "next"),
    chatEvent(8, "tool-child-turn", "turn/started", { parentToolCallId: "tool" }));
  assert.deepEqual((await h.chat.state(ownThreadId)).replies, [{ id: "next-reply", text: "New reply", at: 6_000, streaming: true }]);
  h.failures.push(chatEvent(9, "next", "turn/completed", { status: "interrupted" }));
  assert.equal((await h.chat.state(ownThreadId)).replies[0]?.streaming, false, "a settled native turn outranks stale active runtime status");
});

test("late mounting recovers a long stream with bounded reads and continues from its cursor", async () => {
  const h = await fixture();
  h.thread.status = "active";
  h.failures.push(started(1), messageStarted(2, "long", "Prefix:"),
    ...Array.from({ length: 1_200 }, (_, index) => delta(index + 3, "long", `${index},`)));
  const first = await h.chat.state(ownThreadId);
  const fullText = `Prefix:${Array.from({ length: 1_200 }, (_, index) => `${index},`).join("")}`;
  assert.ok(fullText.startsWith(first.replies[0]!.text));
  assert.notEqual(first.replies[0]?.text, fullText, "a late mount hydrates across requests rather than an unbounded read");
  let recovered = first;
  for (let refresh = 0; refresh < 12 && recovered.replies[0]?.text !== fullText; refresh++) {
    const previous = recovered.replies[0]!.text;
    recovered = await h.chat.state(ownThreadId);
    assert.ok(recovered.replies[0]!.text.startsWith(previous), "later pages preserve the existing prefix without duplicating deltas");
  }
  assert.deepEqual(recovered.replies, [{ id: "long", text: fullText, at: 2_000, streaming: true }]);
  assert.deepEqual((await h.chat.state(ownThreadId)).replies, recovered.replies);
  h.failures.push(completed(1_203, "long", `${fullText}Finished.`));
  assert.deepEqual((await h.chat.state(ownThreadId)).replies, [{ id: "long", text: `${fullText}Finished.`, at: 1_203_000, streaming: false }]);
});

test("completion reconciles immediately even before a very long stream has fully hydrated", async () => {
  const h = await fixture();
  h.thread.status = "active";
  h.failures.push(started(1), messageStarted(2, "long"), ...Array.from({ length: 1_500 }, (_, index) => delta(index + 3, "long", "partial")),
    completed(1_503, "long", "Authoritative final reply."));
  assert.deepEqual((await h.chat.state(ownThreadId)).replies, [{ id: "long", text: "Authoritative final reply.", at: 1_503_000, streaming: false }]);
});

test("interactions normalize into permission, question, plugin and other cards", () => {
  const permission = chatInteraction(commandApproval);
  assert.ok(permission);
  const { title, ...command } = permission;
  assert.ok(title.trim());
  assert.deepEqual(command, { id: "command", kind: "permission", createdAt: 10, expiresAt: null,
    details: "git status\nin /checkout\nNeeds the repository status", decisions: ["allow_once", "allow_for_session", "deny"] });
  assert.deepEqual(chatInteraction(grantApproval), { id: "grant", kind: "permission", createdAt: 10, expiresAt: null, title: "Allow orchestrator_publish extra access?",
    details: "Network access\nRead: /notes", decisions: ["allow_once", "deny"] });
  assert.deepEqual(chatInteraction(question), { id: "question", kind: "question", createdAt: 10, expiresAt: null, title: "Project", details: null, questions: [{
    id: "q1", prompt: "Which project first?", shortLabel: "Project", multiSelect: false, allowFreeText: true,
    options: [{ label: "Studio", value: "studio", description: "The app" }, { label: "Build host", value: "build-host", description: null }] }] });
  assert.deepEqual(chatInteraction(proposal), { id: "proposal", kind: "plugin", createdAt: 20, expiresAt: 99, title: "Publish the sprint plan", details: "Three issues",
    pluginId, rendererId: confirmationRendererId, payload: { nonce: "n", proposalId: "p" } });
  assert.deepEqual(chatInteraction(providerRequest), { id: "request", kind: "other", createdAt: 10, expiresAt: null, title: "Pick a model", details: null });
  assert.equal(chatInteraction({ ...commandApproval, status: "resolving" }), null);
});

test("chat sends the trimmed text with queue-if-active and reports whether it started or queued", async () => {
  const h = await fixture();
  assert.deepEqual(await h.chat.send(ownThreadId, "  Plan the sprint \n"), { delivery: "sent" });
  h.core.busy = true;
  assert.deepEqual(await h.chat.send(ownThreadId, "And the next one"), { delivery: "queued" });
  const sends = h.harness.sdk.callsTo("threads.send").map(([args]) => args as { input: unknown; mode: string });
  assert.deepEqual(sends.map(({ input, mode }) => ({ input, mode })), [
    { input: [{ type: "text", text: "Plan the sprint", mentions: [] }], mode: "queue-if-active" },
    { input: [{ type: "text", text: "And the next one", mentions: [] }], mode: "queue-if-active" },
  ]);
  await assert.rejects(h.chat.send(ownThreadId, "   "), /Write a message/);
  await assert.rejects(h.chat.send(ownThreadId, "x".repeat(20_001)), /limited to 20,000/);
  assert.equal(h.harness.sdk.callsTo("threads.send").length, 2);
});

test("chat sends uploaded attachments after the text, images as pictures and anything else as files", async () => {
  const h = await fixture();
  const screenshot = { type: "localImage" as const, path: "screen-1791-ab12cd.png", name: "screen.png", mimeType: "image/png", sizeBytes: 2_048 };
  const notes = { type: "localFile" as const, path: "notes-1791-ef34gh.md", name: "notes.md", mimeType: "text/markdown", sizeBytes: 512 };
  assert.deepEqual(await h.chat.send(ownThreadId, " Look at these ", [screenshot, notes]), { delivery: "sent" });
  // Files alone are a message too.
  await h.chat.send(ownThreadId, "  ", [screenshot]);
  const inputs = h.harness.sdk.callsTo("threads.send").map(([args]) => args && typeof args === "object" && "input" in args ? args.input : undefined);
  assert.deepEqual(inputs, [
    [{ type: "text", text: "Look at these", mentions: [] }, { type: "localImage", path: "screen-1791-ab12cd.png" },
      { type: "localFile", path: "notes-1791-ef34gh.md", name: "notes.md", mimeType: "text/markdown", sizeBytes: 512 }],
    [{ type: "localImage", path: "screen-1791-ab12cd.png" }],
  ]);
});

test("chat refuses attachments over the limits, or mislabelled, before sending anything", async () => {
  const h = await fixture();
  const file = (name: string, sizeBytes: number, mimeType = "application/pdf", type: "localImage" | "localFile" = "localFile") => ({ type, path: `${name}-1-abc`, name, mimeType, sizeBytes });
  const megabytes = 1024 * 1024;
  await assert.rejects(h.chat.send(ownThreadId, "hi", Array.from({ length: CHAT_ATTACHMENT_MAX_COUNT + 1 }, (_, index) => file(`f${index}`, 10))), { message: `Attach at most ${CHAT_ATTACHMENT_MAX_COUNT} files to one message.` });
  await assert.rejects(h.chat.send(ownThreadId, "hi", [file("huge.zip", 40 * megabytes)]), { message: "“huge.zip” is 40 MB, over the 35 MB limit per file." });
  await assert.rejects(h.chat.send(ownThreadId, "hi", [file("a.zip", 30 * megabytes), file("b.zip", 30 * megabytes), file("c.zip", 5.5 * megabytes)]),
    { message: "These files add up to 65.5 MB, over the 64 MB limit per message." });
  await assert.rejects(h.chat.send(ownThreadId, "hi", [file("empty.txt", 0)]), { message: "“empty.txt” is empty." });
  await assert.rejects(h.chat.send(ownThreadId, "hi", [file("photo.heic", 10, "image/heic", "localImage")]), { message: "“photo.heic” is a HEIC image. Convert it to JPEG or PNG first." });
  await assert.rejects(h.chat.send(ownThreadId, "hi", [file("report.pdf", 10, "application/pdf", "localImage")]), { message: "“report.pdf” isn't an image." });
  await assert.rejects(h.chat.send(ownThreadId, "", []), /Write a message/);
  assert.equal(h.harness.sdk.callsTo("threads.send").length, 0);
});

test("only bare stored names from BB's upload pass as attachment paths", () => {
  const attachment = (path: string) => chatAttachmentSchema.safeParse({ type: "localFile", path, name: "x", sizeBytes: 1 }).success;
  assert.equal(attachment("notes-1791391240398-4voaqa.md"), true);
  assert.equal(attachment(".env-1791391240398-4voaqa"), true);
  for (const path of ["/etc/passwd", "../secrets", "..", ".", "dir/notes.md", "C:\\notes.md", "", "notes .md"]) assert.equal(attachment(path), false, path);
});

test("the composer's pre-upload check speaks the same limits, and allows what fits", () => {
  assert.equal(attachmentsProblem([{ name: "a.png", size: 1_000, type: "image/png" }, { name: "b.md", size: 20, type: "" }]), null);
  assert.equal(attachmentsProblem([{ name: "c.heif", size: 10, type: "image/HEIF; q=1" }]), "“c.heif” is a HEIC image. Convert it to JPEG or PNG first.");
  assert.equal(formatAttachmentSize(1_500), "1 KB");
  assert.equal(formatAttachmentSize(1.25 * 1024 * 1024), "1.3 MB");
});

test("native profile admission accepts dashboard chat inline and queued sends", async () => {
  const h = await fixture();
  // Inline: core passes the send through the hook, where native admission takes its registered-thread branch.
  assert.deepEqual(await h.chat.send(ownThreadId, "Status?"), { delivery: "sent" });
  // Queued behind a running turn, then drained through the hook once the thread is free.
  h.core.busy = true;
  assert.deepEqual(await h.chat.send(ownThreadId, "Then plan the sprint"), { delivery: "queued" });
  const drain = h.dispatchContext(ownThreadId, [h.queuedRow]);
  assert.deepEqual(await h.bots.admitDispatch(drain), { action: "proceed" });
  assert.deepEqual(await h.dispatch(drain), { action: "proceed" });
  const elsewhere = h.dispatchContext(foreignThreadId, [makeQueueEntry({ threadId: foreignThreadId, origin: "plugin", originPluginId: pluginId })]);
  assert.equal((await h.dispatch(elsewhere)).action, "proceed");
});

test("answers route approvals and questions to resolve, plugin forms to respond and cancel to cancel", async () => {
  const h = await fixture();
  h.interactions.push(commandApproval, grantApproval, question, proposal);
  const answer = (interactionId: string, value: ChatAnswer) => h.chat.answer(ownThreadId, interactionId, value);
  await answer("command", { kind: "resolve", resolution: { decision: "allow_for_session" } });
  await answer("command", { kind: "resolve", resolution: { decision: "allow_once" } });
  await answer("command", { kind: "resolve", resolution: { decision: "deny" } });
  await answer("grant", { kind: "resolve", resolution: { decision: "allow_once" } });
  await assert.rejects(answer("grant", { kind: "resolve", resolution: { decision: "allow_for_session" } }), /not offered/);
  await assert.rejects(answer("question", { kind: "resolve", resolution: { decision: "allow_once" } }), /not a permission request/);
  const answers = { q1: { selected: ["studio"], freeText: "Start with the API" } };
  await answer("question", { kind: "resolve", resolution: { kind: "user_answer", answers } });
  const responded = await answer("proposal", { kind: "respond", value: { nonce: "n", decision: "approve" } });
  await answer("proposal", { kind: "cancel" });
  assert.deepEqual(h.harness.sdk.callsTo("threads.interactions.resolve").map(([args]) => args), [
    { threadId: ownThreadId, interactionId: "command", resolution: { decision: "allow_for_session", grantedPermissions: sessionGrant } },
    { threadId: ownThreadId, interactionId: "command", resolution: { decision: "allow_once", grantedPermissions: null } },
    { threadId: ownThreadId, interactionId: "command", resolution: { decision: "deny" } },
    { threadId: ownThreadId, interactionId: "grant", resolution: { decision: "allow_once", grantedPermissions: { network: { enabled: true }, fileSystem: { read: ["/notes"], write: [] } } } },
    { threadId: ownThreadId, interactionId: "question", resolution: { kind: "user_answer", answers } },
  ]);
  assert.deepEqual(h.harness.sdk.callsTo("threads.interactions.respond").map(([args]) => args), [{ threadId: ownThreadId, interactionId: "proposal", value: { nonce: "n", decision: "approve" } }]);
  assert.deepEqual(h.harness.sdk.callsTo("threads.interactions.cancel").map(([args]) => args), [{ threadId: ownThreadId, interactionId: "proposal" }]);
  // Each answer returns the conversation's fresh state.
  assert.deepEqual(responded.interactions.map(interaction => interaction.kind), ["permission", "permission", "question", "plugin"]);
  const stopped = await h.chat.stop(ownThreadId);
  assert.deepEqual(h.harness.sdk.callsTo("threads.stop").map(([args]) => args), [{ threadId: ownThreadId }]);
  assert.equal(stopped.threadId, ownThreadId);
});

test("chat changes are announced only for the Orchestrator conversation, until the plugin stops", async () => {
  const h = await fixture();
  const lifetime = new AbortController();
  const changes: string[] = [];
  watchChat({ bb: h.bb, signal: lifetime.signal, isOrchestratorThread: threadId => h.bots.isRegistered(threadId), onChange: threadId => changes.push(threadId) });
  await h.harness.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id: ownThreadId }), lastAssistantText: "Done." });
  await h.harness.emitThreadEvent("interaction.pending", { thread: makeThreadResponse({ id: ownThreadId }), interaction: commandApproval });
  await h.harness.emitThreadEvent("thread.active", { thread: makeThreadResponse({ id: ownThreadId }) });
  await h.harness.emitThreadEvent("experimental_thread.events", { thread: makeThreadResponse({ id: ownThreadId }), sequence: 42 });
  await h.harness.emitThreadEvent("experimental_thread.events", { thread: makeThreadResponse({ id: foreignThreadId }), sequence: 3 });
  lifetime.abort();
  await h.harness.emitThreadEvent("thread.failed", { thread: makeThreadResponse({ id: ownThreadId }), error: "boom" });
  assert.deepEqual(changes, [ownThreadId, ownThreadId, ownThreadId, ownThreadId]);
});
