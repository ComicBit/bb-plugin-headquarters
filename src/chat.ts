import type { BbPluginApi, PluginThreadEventPayloads } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { attachmentsProblem, type ChatAttachment } from "./chat-attachments.js";
import { liveExecutionState } from "./workflow-steps.js";
import type { ThreadEventRow } from "./bot-contract.js";

/**
 * The dashboard's own chat with the selected Headquarters conversation: BB's ThreadChat timeline shows the
 * history, and these calls carry the composer's sends, Stop and answers to pending interactions.
 * Every call is confined to the currently authorized native conversation.
 */

type NativeInteraction = PluginThreadEventPayloads["interaction.pending"]["interaction"];
// The SDK names no resolution type; the resolve argument is its only public spelling.
type NativeResolution = Parameters<BbPluginApi["sdk"]["threads"]["interactions"]["resolve"]>[0]["resolution"];
type PluginInteraction = Extract<NativeInteraction, { origin: { kind: "plugin" } }>;
type ApprovalPayload = Extract<NativeInteraction, { payload: { kind: "approval" } }>["payload"];
type GrantedPermissions = Extract<NativeResolution, { decision: "allow_once" }>["grantedPermissions"];

export const CHAT_MESSAGE_MAX = 20_000;
export const NOT_ORCHESTRATOR_THREAD = "The dashboard chat only talks to the selected Headquarters conversation. Choose or replace it in plugin settings.";
/** History announcements, run changes and new interactions of the conversation refresh the chat. */
export const chatEvents = ["thread.active", "thread.idle", "thread.failed", "interaction.pending", "experimental_thread.events"] as const;
/** Bubbles the hero shows. */
export const CHAT_REPLY_COUNT = 2;

const permissionDecisionSchema = z.enum(["allow_once", "allow_for_session", "deny"]);
const interactionBase = { id: z.string(), title: z.string(), details: z.string().nullable(), createdAt: z.number(), expiresAt: z.number().nullable() };
const chatQuestionSchema = z.object({
  id: z.string(), prompt: z.string(), shortLabel: z.string().nullable(), multiSelect: z.boolean(), allowFreeText: z.boolean(),
  options: z.array(z.object({ label: z.string(), value: z.string(), description: z.string().nullable() }).strict()),
}).strict();
export const chatInteractionSchema = z.discriminatedUnion("kind", [
  /** Provider approval: the decisions its payload offers, in a fixed order. */
  z.object({ ...interactionBase, kind: z.literal("permission"), decisions: z.array(permissionDecisionSchema) }).strict(),
  z.object({ ...interactionBase, kind: z.literal("question"), questions: z.array(chatQuestionSchema) }).strict(),
  /** A plugin's form: rendered by its renderer when the dashboard has it, otherwise answered in the full chat. */
  z.object({ ...interactionBase, kind: z.literal("plugin"), pluginId: z.string(), rendererId: z.string(), payload: z.json() }).strict(),
  /** Anything else (provider-specific requests) is answered in the full chat. */
  z.object({ ...interactionBase, kind: z.literal("other") }).strict(),
]);
export const chatStateSchema = z.object({
  threadId: z.string(),
  /** The conversation's project: the composer uploads attachments there, where the conversation's sends resolve them. */
  projectId: z.string(),
  /** The dashboard's status for the thread: BB's display status, with a busy thread whose runtime still reads idle counted active. */
  status: z.string(),
  running: z.boolean(),
  /** True only until this running root turn has emitted visible text; old replies never hide its placeholder. */
  awaitingReply: z.boolean(),
  /** The latest failure, only while the thread is in its error state. */
  error: z.string().nullable(),
  interactions: z.array(chatInteractionSchema),
  /** Hermes's latest top-level replies, oldest first; an unfinished reply keeps its item ID at completion. */
  replies: z.array(z.object({ id: z.string(), text: z.string(), at: z.number(), streaming: z.boolean() }).strict()).max(CHAT_REPLY_COUNT),
  /** Recent user inputs from BB's native request history, retained after their replies complete. */
  userMessages: z.array(z.object({ id: z.string(), seq: z.number(), text: z.string(), files: z.number(), at: z.number() }).strict()).max(CHAT_REPLY_COUNT),
}).strict();
const chatResolutionSchema = z.union([
  /** Approval decisions; granted permissions are taken from the pending request itself. */
  z.object({ decision: permissionDecisionSchema }).strict(),
  z.object({
    kind: z.literal("user_answer"),
    answers: z.record(z.string().min(1), z.object({ selected: z.array(z.string()).max(100), freeText: z.string().max(CHAT_MESSAGE_MAX).optional() }).strict()),
  }).strict(),
]);
export const chatAnswerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("resolve"), resolution: chatResolutionSchema }).strict(),
  z.object({ kind: z.literal("respond"), value: z.json() }).strict(),
  z.object({ kind: z.literal("cancel") }).strict(),
]);
export type ChatPermissionDecision = z.infer<typeof permissionDecisionSchema>;
export type ChatQuestion = z.infer<typeof chatQuestionSchema>;
export type ChatInteraction = z.infer<typeof chatInteractionSchema>;
export type ChatState = z.infer<typeof chatStateSchema>;
export type ChatAnswer = z.infer<typeof chatAnswerSchema>;

const decisionOrder: readonly ChatPermissionDecision[] = ["allow_once", "allow_for_session", "deny"];

function isPluginInteraction(interaction: NativeInteraction): interaction is PluginInteraction {
  return interaction.origin?.kind === "plugin";
}

function describeApproval(payload: ApprovalPayload): { title: string; details: string | null } {
  const { subject } = payload;
  const [title, lines]: [string, string[]] = subject.kind === "command" ? ["Allow the agent to run a command?", [subject.command, ...(subject.cwd ? [`in ${subject.cwd}`] : [])]]
    : subject.kind === "file_change" ? ["Allow the agent to change files?", subject.writeScope ? [`Write root: ${subject.writeScope}`] : []]
    : subject.kind === "permission_grant" ? [subject.toolName ? `Allow ${subject.toolName} extra access?` : "Allow the agent extra access?", [
      ...(subject.permissions.network?.enabled ? ["Network access"] : []),
      ...(subject.permissions.fileSystem?.read.length ? [`Read: ${subject.permissions.fileSystem.read.join(", ")}`] : []),
      ...(subject.permissions.fileSystem?.write.length ? [`Write: ${subject.permissions.fileSystem.write.join(", ")}`] : []),
    ]]
    : subject.kind === "plan" ? ["Approve the agent's plan?", [subject.plan]]
    : [subject.presentation.title ?? subject.presentation.label.pending, [subject.presentation.detail ?? `Tool: ${subject.tool}`]];
  const details = [...lines, ...(payload.reason ? [payload.reason] : [])].join("\n").trim();
  return { title, details: details.length > 4_000 ? `${details.slice(0, 3_999)}…` : details || null };
}

interface ReplyHistory {
  messages: Map<string, { id: string; text: string; at: number; turnId: string | null; completed: boolean }>;
  compactionTurns: Set<string>;
  currentTurn: string | null;
  ended: boolean;
}

/** Fold the SDK's stored event data, in sequence order. Completion is authoritative, never another delta. */
function appendReplyEvent(history: ReplyHistory, row: ThreadEventRow): void {
  const turnId = row.scope.kind === "turn" ? row.scope.turnId : null;
  if (row.type === "turn/started" && !row.data.parentToolCallId) {
    history.currentTurn = turnId;
    history.ended = false;
  } else if (row.type === "turn/completed" && turnId === history.currentTurn) history.ended = true;
  else if (row.type === "item/started" || row.type === "item/completed") {
    const { item } = row.data;
    if (item.type === "contextCompaction" && turnId) history.compactionTurns.add(turnId);
    if (item.type !== "agentMessage" || item.parentToolCallId) return;
    if (history.currentTurn === null) history.currentTurn = turnId;
    // A repeated started row must not erase deltas; a completed row replaces the partial under the same ID.
    if (row.type === "item/started" && history.messages.has(item.id)) return;
    history.messages.set(item.id, { id: item.id, text: item.text, at: row.createdAt, turnId, completed: row.type === "item/completed" });
  } else if (row.type === "item/agentMessage/delta" && !row.data.parentToolCallId) {
    const message = history.messages.get(row.data.itemId);
    // Without the started item we cannot prove its ancestry or recover its prefix.
    if (message && !message.completed && message.turnId === turnId) message.text += row.data.delta;
  }
}

function historyReplies(history: ReplyHistory, running: boolean): ChatState["replies"] {
  return [...history.messages.values()]
    .filter(message => (message.completed || message.turnId === history.currentTurn) && !(message.turnId && history.compactionTurns.has(message.turnId)) && message.text.trim())
    .sort((a, b) => a.at - b.at).slice(-CHAT_REPLY_COUNT)
    .map(message => ({ id: message.id, text: message.text.trim(), at: message.at,
      streaming: running && !history.ended && !message.completed && message.turnId === history.currentTurn }));
}

/** Latest root replies from newest-first SDK history, including an in-progress item when its start is available. */
export function latestReplies(rows: readonly ThreadEventRow[], running = false): ChatState["replies"] {
  const history: ReplyHistory = { messages: new Map(), compactionTurns: new Set(), currentTurn: null, ended: false };
  const seen = new Set<string>();
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index]!;
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    appendReplyEvent(history, row);
  }
  return historyReplies(history, running);
}

/** One pending native interaction as the dashboard renders it; null once it is no longer pending. */
export function chatInteraction(interaction: NativeInteraction): ChatInteraction | null {
  if (interaction.status !== "pending") return null;
  const base = { id: interaction.id, createdAt: interaction.createdAt, expiresAt: interaction.expiresAt ?? null };
  if (isPluginInteraction(interaction)) {
    return { ...base, kind: "plugin", title: interaction.payload.title, details: interaction.payload.presentation?.detail ?? null,
      pluginId: interaction.origin.pluginId, rendererId: interaction.origin.rendererId, payload: interaction.payload.data };
  }
  const { payload } = interaction;
  if (payload.kind === "approval") {
    return { ...base, kind: "permission", ...describeApproval(payload), decisions: decisionOrder.filter(decision => payload.availableDecisions.includes(decision)) };
  }
  if (payload.kind === "user_question") {
    const [first] = payload.questions;
    return { ...base, kind: "question", details: null,
      title: payload.questions.length === 1 ? first?.shortLabel ?? "The agent has a question" : `The agent has ${payload.questions.length} questions`,
      questions: payload.questions.map(question => ({ id: question.id, prompt: question.prompt, shortLabel: question.shortLabel ?? null,
        multiSelect: question.multiSelect, allowFreeText: question.allowFreeText,
        options: (question.options ?? []).map(option => ({ label: option.label, value: option.value, description: option.description ?? null })) })) };
  }
  return { ...base, kind: "other", title: payload.title, details: null };
}

/** Approvals grant what BB's own approval card grants: the requested permissions, or for a session approval of a command or file change its session grant. */
function approvalResolution(payload: ApprovalPayload, decision: ChatPermissionDecision): NativeResolution {
  if (!payload.availableDecisions.includes(decision)) throw new Error("That choice is not offered for this request.");
  if (decision === "deny") return { decision };
  const { subject } = payload;
  const grantedPermissions: GrantedPermissions = subject.kind === "permission_grant"
    ? { network: subject.permissions.network?.enabled === true ? { enabled: true } : null,
      fileSystem: subject.permissions.fileSystem ? { read: [...subject.permissions.fileSystem.read], write: [...subject.permissions.fileSystem.write] } : null }
    : decision === "allow_for_session" && (subject.kind === "command" || subject.kind === "file_change") ? subject.sessionGrant
    : null;
  return { decision, grantedPermissions };
}

export interface ChatSubmission {
  pluginId: string;
  data: { kind: "headquarters-chat"; selectionRevision: number };
}
export interface ChatOptions {
  bb: BbPluginApi;
  /** Every chat call is refused for any conversation other than the currently validated selection. */
  isOrchestratorThread(threadId: string): boolean | Promise<boolean>;
  pluginSubmission?(): ChatSubmission;
}
export interface ChatService {
  state(threadId: string): Promise<ChatState>;
  invalidate(): void;
  /** Starts a turn, or queues behind the running one. Attachments are stored names from BB's upload to the conversation's project. */
  send(threadId: string, text: string, attachments?: readonly ChatAttachment[]): Promise<{ delivery: "sent" | "queued" }>;
  stop(threadId: string): Promise<ChatState>;
  answer(threadId: string, interactionId: string, answer: ChatAnswer): Promise<ChatState>;
}

export function createChat({ bb, isOrchestratorThread, pluginSubmission }: ChatOptions): ChatService {
  // Keep only this turn's assistant items, not a transcript. Each request has a fixed read budget;
  // the cursor survives refreshes so even a late-mounted dashboard recovers streams longer than one page.
  const streams = new Map<string, { turnId: string; boundary: number; cursor: number; history: ReplyHistory; reading?: Promise<void> }>();
  // Only the admitted conversation is retained, including after an operator changes the registration.
  const pageSize = 100;
  const streamTypes = ["item/started", "item/agentMessage/delta", "item/completed", "turn/completed"] as const;
  async function readReplies(threadId: string, items: ThreadEventRow[], turns: ThreadEventRow[], running: boolean): Promise<Pick<ChatState, "replies" | "awaitingReply">> {
    const start = turns.find(row => row.type === "turn/started" && row.scope.kind === "turn" && !row.data.parentToolCallId);
    const completed = latestReplies(items);
    if (!start || start.scope.kind !== "turn") return { replies: completed, awaitingReply: running };
    let stream = streams.get(threadId);
    if (!stream || start.seq > stream.boundary) {
      const history: ReplyHistory = { messages: new Map(), compactionTurns: new Set(), currentTurn: null, ended: false };
      appendReplyEvent(history, start);
      stream = { turnId: start.scope.turnId, boundary: start.seq, cursor: start.seq, history };
      streams.clear();
      streams.set(threadId, stream);
    }
    const current = stream;
    // The completed-only read can already know a compaction whose marker is beyond this request's page budget.
    for (const row of items) {
      if (row.type === "item/completed" && row.data.item.type === "contextCompaction" && row.scope.kind === "turn") current.history.compactionTurns.add(row.scope.turnId);
    }
    if (!current.reading) {
      current.reading = (async () => {
        for (let page = 0; page < 4; page++) {
          const rows = await bb.sdk.threads.events.list({ threadId, afterSeq: String(current.cursor), order: "asc", limit: String(pageSize), types: streamTypes });
          for (const row of rows) {
            if (row.seq <= current.cursor) continue;
            current.cursor = row.seq;
            if (row.scope.kind === "turn" && row.scope.turnId === current.turnId) appendReplyEvent(current.history, row);
          }
          if (rows.length < pageSize) break;
        }
      })().finally(() => { current.reading = undefined; });
    }
    await current.reading;
    const replies = new Map(historyReplies(current.history, running).map(reply => [reply.id, reply]));
    // A fresh completion wins even if hydration has not caught up, unless its turn is known maintenance.
    const visibleCompleted = current.history.compactionTurns.size
      ? latestReplies(items.filter(row => row.scope.kind !== "turn" || !current.history.compactionTurns.has(row.scope.turnId)))
      : completed;
    for (const reply of visibleCompleted) replies.set(reply.id, reply);
    const hasCurrentText = !current.history.compactionTurns.has(current.turnId) && (
      [...current.history.messages.values()].some(message => message.turnId === current.turnId && message.text.trim()) ||
      items.some(row => row.type === "item/completed" && row.scope.kind === "turn" && row.scope.turnId === current.turnId &&
        row.data.item.type === "agentMessage" && !row.data.item.parentToolCallId && row.data.item.text.trim()));
    return { replies: [...replies.values()].sort((a, b) => a.at - b.at).slice(-CHAT_REPLY_COUNT),
      awaitingReply: running && !current.history.ended && !hasCurrentText };
  }
  async function admit(threadId: string): Promise<void> {
    if (!await isOrchestratorThread(threadId)) throw new Error(NOT_ORCHESTRATOR_THREAD);
  }
  async function state(threadId: string): Promise<ChatState> {
    await admit(threadId);
    const [thread, interactions, items, turns, requests] = await Promise.all([bb.sdk.threads.get({ threadId }), bb.sdk.threads.interactions.list({ threadId }),
      bb.sdk.threads.events.list({ threadId, order: "desc", limit: "100", types: ["item/completed"] }),
      bb.sdk.threads.events.list({ threadId, order: "desc", limit: "100", types: ["turn/started"] }),
      bb.sdk.threads.events.list({ threadId, order: "desc", limit: "100", types: ["client/turn/requested"] })]);
    await admit(threadId);
    // Same reading as the dashboard's inventory: a busy thread whose runtime still reads idle is active.
    const status = thread.status === "active" && thread.runtime.displayStatus === "idle" ? "active" : thread.runtime.displayStatus;
    let error: string | null = null;
    if (thread.status === "error" || status === "error") {
      // BB's thread.failed carries this same latest system/error message.
      const [failure] = await bb.sdk.threads.events.list({ threadId, order: "desc", limit: "1", types: ["system/error"] }).catch(() => []);
      const message = failure?.type === "system/error" ? failure.data.message.replace(/\s+/g, " ").trim() : "";
      error = message.length > 280 ? `${message.slice(0, 279)}…` : message || "The latest run failed.";
    }
    const running = liveExecutionState(status);
    const userMessages: ChatState["userMessages"] = [];
    for (const row of requests) {
      if (row.type !== "client/turn/requested" || row.data.direction !== "outbound" || row.data.initiator !== "user" || row.data.senderThreadId) continue;
      let text = "";
      let files = 0;
      for (const part of row.data.input) {
        if (part.visibility === "agent-only") continue;
        if (part.type === "text") text += `${text ? "\n" : ""}${part.text}`;
        else files++;
      }
      text = text.trim();
      if (!text && files === 0) continue;
      userMessages.push({ id: row.data.requestId, seq: row.seq, text, files, at: row.createdAt });
      if (userMessages.length === CHAT_REPLY_COUNT) break;
    }
    userMessages.reverse();
    const replies = await readReplies(threadId, items, turns, running);
    await admit(threadId);
    return { threadId, projectId: thread.projectId, status, running, error, interactions: interactions.flatMap(interaction => chatInteraction(interaction) ?? []),
      userMessages, ...replies };
  }
  return {
    state,
    invalidate: () => streams.clear(),
    async send(threadId, text, attachments = []) {
      const submission = pluginSubmission?.();
      await admit(threadId);
      const message = text.trim();
      if (!message && attachments.length === 0) throw new Error("Write a message first.");
      if (message.length > CHAT_MESSAGE_MAX) throw new Error(`Messages are limited to ${CHAT_MESSAGE_MAX.toLocaleString("en-US")} characters.`);
      const problem = attachmentsProblem(attachments.map(({ name, sizeBytes, mimeType }) => ({ name, size: sizeBytes, type: mimeType ?? "" })));
      if (problem) throw new Error(problem);
      // BB hands a localImage to the model as a picture; anything else goes as a file.
      const notImage = attachments.find(({ type, mimeType }) => type === "localImage" && !mimeType?.startsWith("image/"));
      if (notImage) throw new Error(`“${notImage.name}” isn't an image.`);
      const files = attachments.map(({ type, path, name, mimeType, sizeBytes }) => type === "localImage" ? { type, path } : { type, path, name, mimeType, sizeBytes });
      const input = [...message ? [{ type: "text" as const, text: message, mentions: [] }] : [], ...files];
      await admit(threadId);
      const result = await bb.sdk.threads.send({ threadId, input, mode: "queue-if-active", ...submission ? { pluginSubmission: submission } : {} });
      return { delivery: result.delivery };
    },
    async stop(threadId) {
      await admit(threadId);
      await bb.sdk.threads.stop({ threadId });
      return state(threadId);
    },
    async answer(threadId, interactionId, answer) {
      await admit(threadId);
      if (answer.kind === "cancel") await bb.sdk.threads.interactions.cancel({ threadId, interactionId });
      else if (answer.kind === "respond") await bb.sdk.threads.interactions.respond({ threadId, interactionId, value: answer.value });
      else if ("kind" in answer.resolution) await bb.sdk.threads.interactions.resolve({ threadId, interactionId, resolution: answer.resolution });
      else {
        const interaction = await bb.sdk.threads.interactions.get({ threadId, interactionId });
        if (interaction.payload.kind !== "approval") throw new Error("That request is not a permission request.");
        await admit(threadId);
        await bb.sdk.threads.interactions.resolve({ threadId, interactionId, resolution: approvalResolution(interaction.payload, answer.resolution.decision) });
      }
      return state(threadId);
    },
  };
}

/** Announces changes of the selected Headquarters conversation; listeners stop announcing once `signal` aborts. */
export function watchChat({ bb, signal, isOrchestratorThread, onChange }: { bb: BbPluginApi; signal: AbortSignal; isOrchestratorThread(threadId: string): boolean; onChange(threadId: string): void }): void {
  for (const event of chatEvents) {
    bb.events.on(event, ({ thread }) => { if (!signal.aborted && isOrchestratorThread(thread.id)) onChange(thread.id); });
  }
}

