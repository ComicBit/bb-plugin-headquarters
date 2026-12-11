import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject } from "react";
import { experimental_usePluginId, Markdown, ThreadChat, useBbNavigate, useRealtime, useRealtimeConnectionState, useRpc, useSdk } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./rpc-contract.js";
import type { ChatAnswer, ChatInteraction, ChatPermissionDecision, ChatQuestion, ChatState } from "./chat.js";
import { attachmentsProblem, formatAttachmentSize, type ChatAttachment } from "./chat-attachments.js";
import { confirmationRendererId } from "./confirmation-contract.js";
import { ProposalConfirmation } from "./confirmation-view.js";
import { ReferenceIcon as Icon } from "./reference-icons.js";
import "./dashboard-chat.css";

/** BB's display statuses, as the dashboard words them. */
export const runtimeLabels: Record<string, string> = { idle: "Idle", active: "Working", pending: "Starting", provisioning: "Starting", starting: "Starting", stopping: "Stopping", error: "Run failed", "waiting-for-host": "Offline" };
const decisionLabels: Record<ChatPermissionDecision, string> = { allow_once: "Allow once", allow_for_session: "Allow for this chat", deny: "Deny" };
const DRAFT_SAVE_MS = 400;
/** Within this distance of the bottom, the open history keeps following new output. */
const STICK_PX = 4;
/** How long after opening the history is held at its newest message while BB lays it out. */
const OPEN_SETTLE_MS = 1_500;
/** Both boundaries require resisted travel; a single large wheel tick cannot change modes. */
const HISTORY_PULL_PX = 360;
const HISTORY_PULL_DEADZONE_PX = 72;
const WHEEL_RELEASE_MS = 220;
const MODE_GESTURE_GUARD_MS = 500;

type AnswerFor = (answer: ChatAnswer) => Promise<void>;
const messageOf = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);
function readStored(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
/** An empty value removes the key; a storage failure only costs the next visit its restore. */
function writeStored(key: string, value: string): void {
  try { if (value) localStorage.setItem(key, value); else localStorage.removeItem(key); } catch { /* Storage unavailable on this device. */ }
}

/** Recent messages crossfade into BB's native timeline, with stationary composers sharing one draft. */
export function DashboardChat({ threadId, botName }: { threadId: string; botName: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const pluginId = experimental_usePluginId();
  const connected = useRealtimeConnectionState() === "connected";
  const baseId = useId();
  const draftKey = `${pluginId}:chat-draft-v1:${threadId}`;
  // v2: the bubbles view; the earlier strip's open/closed state doesn't carry over.
  const expandedKey = `${pluginId}:chat-expanded-v2:${threadId}`;
  const [received, setReceived] = useState<ChatState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState(() => readStored(draftKey) ?? "");
  const [expanded, setExpanded] = useState(() => readStored(expandedKey) === "1");
  const [historyMounted, setHistoryMounted] = useState(expanded);
  const [historyProgress, setHistoryProgress] = useState(expanded ? 1 : 0);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [composerError, setComposerError] = useState<string | null>(null);
  /** The status the thread had when a send queued; the note clears at its next status change. */
  const [queuedAt, setQueuedAt] = useState<string | null>(null);
  /** Optimistic send until BB's native request history contains this input. */
  const [sent, setSent] = useState<{ threadId: string; text: string; files: number; at: number; afterSeq: number } | null>(null);
  /** Files picked for the next message. Each is uploaded once, when the message is sent, so removing one costs nothing. */
  const [files, setFiles] = useState<File[]>([]);
  const uploads = useRef(new WeakMap<File, ChatAttachment>());
  const [clock, setClock] = useState(() => Date.now());
  const sdk = useSdk();
  const input = useRef<HTMLTextAreaElement>(null);
  const history = useRef<HTMLDivElement>(null);
  const historyContent = useRef<HTMLDivElement>(null);
  const chat = useRef<HTMLElement>(null);
  const composer = useRef<HTMLDivElement>(null);
  const fullInput = useRef<HTMLTextAreaElement>(null);
  const fullComposer = useRef<HTMLDivElement>(null);
  const interactionRegion = useRef<HTMLDivElement>(null);
  const errors = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef<HTMLElement | null>(null);
  const revealAnimation = useRef<number | null>(null);
  const progressNow = useRef(historyProgress);
  /** Whether the open history follows new output; reading older messages releases it until the bottom is reached again. */
  const stick = useRef(true);
  const lastScrollTop = useRef(0);
  const expandedNow = useRef(expanded);
  expandedNow.current = expanded;
  const current = received?.threadId === threadId ? received : null;

  // One fetch in flight; announcements arriving meanwhile collapse into one trailing fetch. Older responses never win.
  const request = useRef(0);
  const live = useRef({ running: false, again: false });
  const thread = useRef(threadId);
  thread.current = threadId;
  const refresh = useCallback(async () => {
    if (live.current.running) { live.current.again = true; return; }
    live.current.running = true;
    try {
      do {
        live.current.again = false;
        const id = thread.current;
        const sequence = ++request.current;
        try {
          const next = await rpc.call("chat_state", { threadId: id });
          if (sequence === request.current) { setReceived(next); setLoadError(null); }
        } catch (cause) { if (sequence === request.current) setLoadError(messageOf(cause)); }
      } while (live.current.again);
    } finally { live.current.running = false; }
  }, [rpc]);
  useEffect(() => () => { request.current++; }, []);
  useEffect(() => { void refresh(); }, [refresh, threadId, connected]);
  useRealtime("chat-changed", payload => { if ((payload as { threadId?: unknown } | null)?.threadId === threadId) void refresh(); });
  const accept = useCallback(async (call: () => Promise<ChatState>) => {
    const sequence = ++request.current;
    try {
      const next = await call();
      if (sequence === request.current) { setReceived(next); setLoadError(null); }
    } catch (cause) { void refresh(); throw cause; }
  }, [refresh]);

  const status = current?.status ?? null;
  useEffect(() => { setQueuedAt(previous => previous !== null && status !== null && status !== previous ? null : previous); }, [status]);

  // Drafts survive navigation and reloads, per conversation.
  const latestDraft = useRef(draft);
  latestDraft.current = draft;
  useEffect(() => {
    const timer = setTimeout(() => writeStored(draftKey, draft), DRAFT_SAVE_MS);
    return () => clearTimeout(timer);
  }, [draftKey, draft]);
  useEffect(() => () => writeStored(draftKey, latestDraft.current), [draftKey]);

  // BB's timeline grows with its content here (document layout), so this container scrolls it. Open, it follows
  // new output while the reader is at the bottom.
  useLayoutEffect(() => {
    const scroller = history.current;
    const content = historyContent.current;
    if (!scroller || !content) return;
    const pin = () => {
      if (expandedNow.current && stick.current) scroller.scrollTop = scroller.scrollHeight;
      lastScrollTop.current = scroller.scrollTop;
    };
    pin();
    const observer = new ResizeObserver(pin);
    observer.observe(scroller);
    observer.observe(content);
    return () => observer.disconnect();
  }, [historyMounted]);
  // BB lays its timeline out (and may reset its scroll) for a moment after opening; hold the newest message in view meanwhile.
  const settleUntil = useRef(0);
  useLayoutEffect(() => {
    const scroller = history.current;
    if (!scroller || !expanded) return;
    stick.current = true;
    settleUntil.current = Date.now() + OPEN_SETTLE_MS;
    scroller.scrollTop = scroller.scrollHeight;
  }, [expanded]);
  useEffect(() => {
    const scroller = history.current;
    if (!scroller) return;
    const releasePin = () => { settleUntil.current = 0; stick.current = false; };
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      releasePin();
      if (event.deltaY > 0 && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= STICK_PX) stick.current = true;
    };
    const keys = (event: globalThis.KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey
        || (event.target instanceof Element && event.target.closest("textarea, input, select, [contenteditable]"))
        || !["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) return;
      releasePin();
      if ((["ArrowDown", "PageDown", "End"].includes(event.key) || (event.key === " " && !event.shiftKey))
        && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= STICK_PX) stick.current = true;
    };
    scroller.addEventListener("wheel", wheel, { passive: true, capture: true });
    scroller.addEventListener("touchstart", releasePin, { passive: true, capture: true });
    scroller.addEventListener("pointerdown", releasePin, { passive: true, capture: true });
    scroller.addEventListener("keydown", keys, true);
    return () => {
      scroller.removeEventListener("wheel", wheel, true);
      scroller.removeEventListener("touchstart", releasePin, true);
      scroller.removeEventListener("pointerdown", releasePin, true);
      scroller.removeEventListener("keydown", keys, true);
    };
  }, [historyMounted]);
  // "2 min ago" stays true while the page is open.
  useEffect(() => {
    const timer = setInterval(() => setClock(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  const followScroll = () => {
    const scroller = history.current;
    if (!scroller || !expandedNow.current) return;
    if (Date.now() < settleUntil.current) scroller.scrollTop = scroller.scrollHeight;
    else if (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= STICK_PX) stick.current = true;
    else if (scroller.scrollTop < lastScrollTop.current) stick.current = false;
    lastScrollTop.current = scroller.scrollTop;
  };
  const cancelReveal = useCallback(() => {
    if (revealAnimation.current !== null) cancelAnimationFrame(revealAnimation.current);
    revealAnimation.current = null;
  }, []);
  const reveal = useCallback((progress: number) => {
    progressNow.current = progress;
    setHistoryProgress(progress);
    if (progress > 0) setHistoryMounted(true);
  }, []);
  const animateHistory = useCallback((target: number, complete?: () => void) => {
    cancelReveal();
    const from = progressNow.current;
    if (from === target) { complete?.(); return; }
    const start = performance.now();
    const duration = matchMedia("(prefers-reduced-motion: reduce)").matches ? 80 : target === 0 ? 180 : 280;
    const frame = (now: number) => {
      const elapsed = Math.min(1, (now - start) / duration);
      reveal(from + (target - from) * (1 - Math.pow(1 - elapsed, 3)));
      if (elapsed < 1) revealAnimation.current = requestAnimationFrame(frame);
      else { revealAnimation.current = null; complete?.(); }
    };
    revealAnimation.current = requestAnimationFrame(frame);
  }, [cancelReveal, reveal]);
  const capturePageOffset = useCallback(() => {
    const dashboard = chat.current?.closest<HTMLElement>(".orch-dashboard");
    chat.current?.style.setProperty("--orch-chat-page-scroll", `${dashboard?.scrollTop ?? 0}px`);
  }, []);
  const expand = useCallback((next: boolean) => {
    if (next) {
      if (!expandedNow.current) {
        restoreFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        capturePageOffset();
        expandedNow.current = true;
        stick.current = true;
        setHistoryMounted(true);
        setExpanded(true);
        writeStored(expandedKey, "1");
      }
      animateHistory(1);
    } else {
      animateHistory(0, () => {
        if (!expandedNow.current) return;
        capturePageOffset();
        expandedNow.current = false;
        settleUntil.current = 0;
        setExpanded(false);
        writeStored(expandedKey, "");
      });
    }
  }, [animateHistory, capturePageOffset, expandedKey]);
  const pullHistory = useCallback((progress: number) => {
    cancelReveal();
    capturePageOffset();
    reveal(expandedNow.current ? 1 - progress : progress);
  }, [cancelReveal, capturePageOffset, reveal]);
  const releaseHistory = useCallback(() => {
    animateHistory(expandedNow.current ? 1 : 0);
  }, [animateHistory]);
  useBoundaryPull(history, expanded, 1, pullHistory, releaseHistory, () => expand(false));
  useEffect(() => () => cancelReveal(), [cancelReveal]);
  useLayoutEffect(() => {
    const root = chat.current;
    const dashboard = root?.closest<HTMLElement>(".orch-dashboard");
    if (!expanded || !root || !dashboard) return;
    const previousFocus = restoreFocus.current ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    const previousOverflow = dashboard.style.overflow;
    const pageTop = dashboard.scrollTop;
    const syncOffset = () => root.style.setProperty("--orch-chat-page-scroll", `${dashboard.scrollTop}px`);
    syncOffset();
    dashboard.addEventListener("scroll", syncOffset, { passive: true });
    dashboard.style.overflow = "hidden";
    // Only our dashboard siblings are inert; no BB host selectors or ownership assumptions.
    const siblings: { node: HTMLElement; inert: boolean }[] = [];
    for (let branch: HTMLElement = root; branch !== dashboard && branch.parentElement; branch = branch.parentElement) {
      for (const sibling of branch.parentElement.children) {
        if (sibling instanceof HTMLElement && sibling !== branch) {
          siblings.push({ node: sibling, inert: sibling.inert });
          sibling.inert = true;
        }
      }
    }
    if (!(document.activeElement instanceof Element) || !root.contains(document.activeElement) || document.activeElement.closest("[inert]")) {
      (back.current ?? root).focus({ preventScroll: true });
    }
    let lastFocus = document.activeElement instanceof HTMLElement ? document.activeElement : back.current;
    const keepFocus = (event: FocusEvent) => {
      if (event.target instanceof HTMLElement && root.contains(event.target)) { lastFocus = event.target; return; }
      if (lastFocus?.isConnected && !lastFocus.closest("[inert]")) lastFocus.focus({ preventScroll: true });
      else (back.current ?? root).focus({ preventScroll: true });
    };
    const keys = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key === "Escape") { event.preventDefault(); expand(false); return; }
      if (event.key !== "Tab") return;
      const nodes = [...root.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])')]
        .filter(node => !node.closest("[inert], [hidden]") && node.getClientRects().length > 0);
      const active = document.activeElement;
      if (nodes.length === 0) { event.preventDefault(); root.focus({ preventScroll: true }); return; }
      const index = nodes.indexOf(active as HTMLElement);
      if (event.shiftKey && index <= 0) { event.preventDefault(); nodes.at(-1)!.focus({ preventScroll: true }); }
      else if (!event.shiftKey && (index < 0 || index === nodes.length - 1)) { event.preventDefault(); nodes[0]!.focus({ preventScroll: true }); }
    };
    document.addEventListener("focusin", keepFocus, true);
    document.addEventListener("keydown", keys);
    return () => {
      document.removeEventListener("focusin", keepFocus, true);
      document.removeEventListener("keydown", keys);
      for (const sibling of siblings) sibling.node.inert = sibling.inert;
      dashboard.style.overflow = previousOverflow;
      dashboard.scrollTop = pageTop;
      root.style.removeProperty("--orch-chat-page-scroll");
      dashboard.removeEventListener("scroll", syncOffset);
      restoreFocus.current = null;
      if (previousFocus?.isConnected && !previousFocus.closest("[inert]")) previousFocus.focus({ preventScroll: true });
      else input.current?.focus({ preventScroll: true });
    };
  }, [expanded, expand]);

  const send = async () => {
    const text = draft.trim();
    if ((!text && files.length === 0) || sending) return;
    setSending(true);
    setComposerError(null);
    try {
      if (files.length > 0 && !current) throw new Error("The chat is still loading. Try again in a moment.");
      // BB's own upload, into the conversation's project where its sends resolve them. A failed send keeps each upload for the retry.
      const attachments = current ? await Promise.all(files.map(async file => {
        const known = uploads.current.get(file);
        if (known) return known;
        const uploaded = await sdk.projects.attachments.upload({ projectId: current.projectId, clientFile: file });
        uploads.current.set(file, uploaded);
        return uploaded;
      })) : [];
      const { delivery } = await rpc.call("chat_send", { threadId, text, attachments });
      setDraft("");
      writeStored(draftKey, "");
      setFiles([]);
      setSent({ threadId, text, files: attachments.length, at: Date.now(), afterSeq: current?.userMessages.at(-1)?.seq ?? 0 });
      setQueuedAt(delivery === "queued" ? status ?? "" : null);
      void refresh();
    } catch (cause) { setComposerError(messageOf(cause)); }
    finally { setSending(false); (expandedNow.current ? fullInput : input).current?.focus({ preventScroll: true }); }
  };
  const attach = (event: ChangeEvent<HTMLInputElement>) => {
    const picked = [...event.currentTarget.files ?? []];
    event.currentTarget.value = "";
    if (picked.length === 0) return;
    const next = [...files, ...picked];
    // Checked before anything uploads: the whole pick is refused with the reason.
    const problem = attachmentsProblem(next);
    setComposerError(problem);
    if (!problem) setFiles(next);
    (expandedNow.current ? fullInput : input).current?.focus({ preventScroll: true });
  };
  const stop = async () => {
    if (stopping) return;
    setStopping(true);
    setComposerError(null);
    try { await accept(() => rpc.call("chat_stop", { threadId })); }
    catch (cause) { setComposerError(messageOf(cause)); }
    finally { setStopping(false); }
  };

  const running = current?.running ?? false;
  const interactions = current?.interactions ?? [];
  const replies = current?.replies ?? [];
  const latest = replies.at(-1) ?? null;
  const hasStreamingText = replies.some(reply => reply.streaming);
  const userMessages = current?.userMessages ?? [];
  const sentRecorded = sent?.threadId === threadId && userMessages.some(message =>
    message.seq > sent.afterSeq && message.text === sent.text && message.files === sent.files);
  const outgoing = sent?.threadId === threadId && !sentRecorded ? sent : null;
  useEffect(() => { if (sentRecorded) setSent(null); }, [sentRecorded]);
  const bubbles = useMemo(() => [
    ...(current?.replies ?? []).map(reply => ({ ...reply, role: "assistant" as const, files: 0 })),
    ...(current?.userMessages ?? []).map(message => ({ ...message, role: "user" as const, streaming: false })),
    ...(outgoing ? [{ ...outgoing, id: "pending-user", role: "user" as const, streaming: false }] : []),
  ].sort((a, b) => a.at - b.at), [current?.replies, current?.userMessages, outgoing]);
  const historyId = `${baseId}-history`;
  const errorId = `${baseId}-error`;
  const openFullChat = () => navigate.toThread(threadId);
  const openFromBubble = (event: MouseEvent) => {
    // Links inside a reply open; anywhere else on a bubble opens the conversation.
    if ((event.target as Element).closest("a")) return;
    expand(true);
  };
  const bubbleKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
    event.preventDefault();
    expand(true);
  };
  const label = hasStreamingText ? "Replying…" : latest ? ago(latest.at, clock) : current ? "No replies yet" : "Loading…";
  const canSend = draft.trim() !== "" || files.length > 0;
  useLayoutEffect(() => {
    const root = chat.current;
    const field = fullComposer.current;
    const notices = errors.current;
    if (!root || !field || !notices) return;
    const measure = () => {
      const composerHeight = field.offsetHeight;
      const errorHeight = notices.offsetHeight;
      const interactionHeight = interactionRegion.current?.offsetHeight ?? 0;
      root.style.setProperty("--orch-chat-composer-height", `${composerHeight}px`);
      root.style.setProperty("--orch-chat-errors-height", `${errorHeight}px`);
      root.style.setProperty("--orch-chat-errors-gap", errorHeight ? "12px" : "0px");
      root.style.setProperty("--orch-chat-footer-height", `${24 + composerHeight + errorHeight + interactionHeight + (errorHeight ? 12 : 0) + (interactionHeight ? 12 : 0)}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(field);
    observer.observe(notices);
    if (interactionRegion.current) observer.observe(interactionRegion.current);
    return () => observer.disconnect();
  }, [interactions.length, expanded]);
  return <section ref={chat} className="orch-chat" aria-label="Chat with your Headquarters assistant"
    role={expanded ? "dialog" : undefined} aria-modal={expanded || undefined} tabIndex={expanded ? -1 : undefined}
    data-expanded={expanded || undefined} data-history-revealing={historyProgress > 0 || undefined}
    style={{ "--orch-history-progress": historyProgress } as CSSProperties}>
    <div className="orch-chat-messages" inert={expanded} aria-hidden={expanded || undefined}>
      <p className="orch-chat-label">{botName} · {label}</p>
      <ChatPreview key={threadId} bubbles={bubbles} awaitingReply={current?.awaitingReply ?? false}
        expanded={expanded} historyProgress={historyProgress} onPull={pullHistory} onRelease={releaseHistory} onOpen={() => expand(true)}
        renderBubble={(bubble, tail) => <div
          className={`orch-chat-bubble ${bubble.role === "user" ? "orch-chat-bubble-out" : "dark"}`}
          data-tail={tail ? bubble.role === "user" ? "out" : "in" : undefined}
          role="button" tabIndex={0} aria-controls={historyId} aria-expanded={false} aria-busy={bubble.streaming || undefined}
          data-streaming={bubble.streaming || undefined} title="Open the conversation" onClick={openFromBubble} onKeyDown={bubbleKeys}>
          {bubble.role === "assistant" ? <Markdown content={bubble.text} className="orch-chat-bubble-text" />
            : <>{bubble.text && <p className="orch-chat-bubble-text">{bubble.text}</p>}
              {bubble.files > 0 && <span className="orch-chat-bubble-files"><Icon name="paperclip" size={14} />{bubble.files === 1 ? "1 file" : `${bubble.files} files`}</span>}</>}
        </div>} />
      <button type="button" className="orch-chat-open" aria-expanded={expanded} aria-controls={historyId} onClick={() => expand(true)}><Icon name="maximize-2" size={14} color="#69AFFF" />Open full chat</button>
    </div>
    <div className="orch-chat-fullscreen-layer" inert={!expanded} aria-hidden={!expanded}>
      <div className="orch-chat-head">
        <button ref={back} type="button" className="orch-chat-toggle" aria-controls={historyId} onClick={() => expand(false)}>Back to dashboard</button>
        <span>{botName}</span>
        <button type="button" className="orch-chat-toggle" onClick={openFullChat}>Open in BB<Icon name="arrow-up-right" size={14} /></button>
      </div>
      {/* First reveal preloads the native timeline; opacity/inert, not hidden, preserve its layout and state. */}
      <div id={historyId} ref={history} className="orch-chat-history" role="region" aria-label="Conversation history" tabIndex={0} onScroll={followScroll}>
        {historyMounted && <div ref={historyContent} className="dark orch-chat-transcript">
          <ThreadChat threadId={threadId} variant="timeline" layout="document" />
        </div>}
      </div>
      <ChatComposer inputRef={fullInput} containerRef={fullComposer} fullscreen
        draft={draft} setDraft={setDraft} files={files} setFiles={setFiles} sending={sending} running={running}
        queued={queuedAt !== null} stopping={stopping} stop={stop} send={send} attach={attach}
        errorId={composerError ? errorId : undefined} canSend={canSend} />
    </div>
    {interactions.length > 0 && <div ref={interactionRegion} className="orch-chat-interactions" role="region" aria-label="Waiting for your answer">
      {interactions.map(interaction => <InteractionCard key={interaction.id} interaction={interaction} threadId={threadId} pluginId={pluginId}
        answer={value => accept(() => rpc.call("chat_answer", { threadId, interactionId: interaction.id, answer: value }))} openFullChat={openFullChat} />)}
    </div>}
    <div className="orch-chat-dashboard-composer" inert={expanded} aria-hidden={expanded || undefined}>
      <ChatComposer inputRef={input} containerRef={composer}
        draft={draft} setDraft={setDraft} files={files} setFiles={setFiles} sending={sending} running={running}
        queued={queuedAt !== null} stopping={stopping} stop={stop} send={send} attach={attach}
        errorId={composerError ? errorId : undefined} canSend={canSend} />
    </div>
    <div ref={errors} className="orch-chat-errors">
      {composerError && <p id={errorId} className="orch-chat-composer-error" role="alert">{composerError}</p>}
      {current?.error && <p className="orch-chat-error" role="status">{current.error}</p>}
      {loadError && <p className="orch-chat-error" role="status">Couldn’t refresh the chat: {loadError}</p>}
    </div>
    <span className="orch-chat-sr" role="status">{interactions.length === 0 ? "" : interactions.length === 1 ? "Your assistant is waiting for your answer." : `Your assistant is waiting for ${interactions.length} answers.`}</span>
  </section>;
}

/** Each mode owns its DOM input/picker/IME state; only message data and actions are shared. */
function ChatComposer({ inputRef, containerRef, fullscreen = false, draft, setDraft, files, setFiles,
  sending, running, queued, stopping, stop, send, attach, errorId, canSend }: {
  inputRef: RefObject<HTMLTextAreaElement | null>;
  containerRef: RefObject<HTMLDivElement | null>;
  fullscreen?: boolean;
  draft: string;
  setDraft: (text: string) => void;
  files: File[];
  setFiles: (update: (files: File[]) => File[]) => void;
  sending: boolean;
  running: boolean;
  queued: boolean;
  stopping: boolean;
  stop: () => Promise<void>;
  send: () => Promise<void>;
  attach: (event: ChangeEvent<HTMLInputElement>) => void;
  errorId?: string;
  canSend: boolean;
}) {
  const inputId = useId();
  const picker = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  useLayoutEffect(() => {
    const field = inputRef.current;
    if (!field) return;
    field.style.height = "auto";
    field.style.height = `${field.scrollHeight}px`;
  }, [draft, inputRef]);
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey || composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    void send();
  };
  return <div ref={containerRef} className={`orch-chat-composer${fullscreen ? " orch-chat-composer-full" : ""}`}>
    <div className="orch-chat-context" aria-live="polite">
      {queued && <span>Queued</span>}
      {running && <span>Working…</span>}
      {running && <button type="button" className="orch-chat-stop" title="Stop assistant" disabled={stopping} onClick={() => { void stop(); }}><Icon name="square" size={9} />Stop</button>}
    </div>
    <form className="orch-chat-box" aria-busy={sending || undefined} onSubmit={event => { event.preventDefault(); void send(); }}>
      <div className="orch-chat-input">
        <label htmlFor={inputId} className="orch-chat-sr">Message your assistant</label>
        <textarea id={inputId} ref={inputRef} rows={1} value={draft} placeholder="Do anything..." readOnly={sending}
          aria-describedby={errorId} onChange={event => setDraft(event.currentTarget.value)} onKeyDown={onKeyDown}
          onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }} />
        {files.length > 0 && <ul className="orch-chat-files" aria-label="Attached files">
          {files.map((file, index) => <li key={`${index}:${file.name}:${file.size}:${file.lastModified}`} className="orch-chat-file">
            <Icon name={file.type.startsWith("image/") ? "image" : "file"} size={14} />
            <span className="orch-chat-file-name" title={file.name}>{file.name}</span>
            <span className="orch-chat-file-size">{formatAttachmentSize(file.size)}</span>
            <button type="button" aria-label={`Remove ${file.name}`} title="Remove" disabled={sending} onClick={() => setFiles(list => list.filter(item => item !== file))}><Icon name="x" size={12} /></button>
          </li>)}
        </ul>}
      </div>
      <div className="orch-chat-toolbar">
        <button type="button" className="orch-chat-attach" aria-label="Attach files" title="Attach files" disabled={sending} onClick={() => picker.current?.click()}><Icon name="paperclip" size={22} color="#B4B5B8" /></button>
        <input ref={picker} type="file" multiple hidden tabIndex={-1} onChange={attach} />
        <button type="submit" className="orch-chat-send" aria-label={running ? "Queue message" : "Send message"} title={running ? "Queue message" : "Send"} disabled={sending || !canSend}><Icon name="arrow-up" size={18} color="#1C1C1E" /></button>
      </div>
    </form>
  </div>;
}

/** Local, bidirectional boundary gesture. Never routes input from the surrounding dashboard. */
function useBoundaryPull(scrollerRef: RefObject<HTMLDivElement | null>, enabled: boolean, direction: -1 | 1,
  onPull: (progress: number) => void, onRelease: () => void, onCommit: () => void, scroll?: (delta: number) => number) {
  const controls = useRef({ enabled, onPull, onRelease, onCommit, scroll });
  controls.current = { enabled, onPull, onRelease, onCommit, scroll };
  const guardUntil = useRef(0);
  const wasEnabled = useRef(enabled);
  if (wasEnabled.current !== enabled) {
    wasEnabled.current = enabled;
    guardUntil.current = performance.now() + MODE_GESTURE_GUARD_MS;
  }
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    let distance = 0;
    let timer: number | undefined;
    const release = () => {
      window.clearTimeout(timer);
      timer = undefined;
      if (distance > 0) controls.current.onRelease();
      distance = 0;
    };
    const route = (target: EventTarget | null, delta: number) => {
      const c = controls.current;
      if (!c.enabled || !delta || !(target instanceof Element)
        || target.closest("textarea, input, select, button, [contenteditable]")) return false;
      for (let node: Element | null = target; node && node !== scroller; node = node.parentElement) {
        if (node.scrollHeight > node.clientHeight && /auto|scroll/.test(getComputedStyle(node).overflowY)) return false;
      }
      const towardEdge = delta * direction;
      if (towardEdge < 0 && distance > 0) {
        distance = Math.max(0, distance + towardEdge);
        c.onPull(Math.max(0, distance - HISTORY_PULL_DEADZONE_PX) / (HISTORY_PULL_PX - HISTORY_PULL_DEADZONE_PX));
        return true;
      }
      const atEdge = direction < 0 ? scroller.scrollTop <= .5
        : scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= .5;
      const before = scroller.scrollTop;
      if (c.scroll) c.scroll(delta);
      else scroller.scrollTop += delta;
      // Reaching an edge is ordinary scrolling, not consent to switch modes.
      if (!atEdge || towardEdge <= 0 || performance.now() < guardUntil.current) { release(); return true; }
      if (Math.abs(scroller.scrollTop - before) > .5) return true;
      distance = Math.min(HISTORY_PULL_PX, distance + Math.min(towardEdge, 64));
      if (distance >= HISTORY_PULL_PX) {
        distance = 0;
        window.clearTimeout(timer);
        guardUntil.current = performance.now() + MODE_GESTURE_GUARD_MS;
        c.onCommit();
      } else c.onPull(Math.max(0, distance - HISTORY_PULL_DEADZONE_PX) / (HISTORY_PULL_PX - HISTORY_PULL_DEADZONE_PX));
      return true;
    };
    const wheel = (event: WheelEvent) => {
      if (!event.cancelable || event.ctrlKey || event.metaKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
      const delta = event.deltaY * (event.deltaMode === 1 ? 17 : event.deltaMode === 2 ? scroller.clientHeight : 1);
      if (!route(event.target, delta)) return;
      event.preventDefault();
      window.clearTimeout(timer);
      timer = distance > 0 ? window.setTimeout(release, WHEEL_RELEASE_MS) : undefined;
    };
    let touch: { x: number; y: number; target: EventTarget | null; axis: "vertical" | "horizontal" | null } | null = null;
    const touchStart = (event: TouchEvent) => {
      release();
      const point = event.touches.length === 1 ? event.touches[0] : null;
      touch = point ? { x: point.clientX, y: point.clientY, target: event.target, axis: null } : null;
    };
    const touchMove = (event: TouchEvent) => {
      if (!touch || event.touches.length !== 1) { release(); touch = null; return; }
      const point = event.touches[0]!;
      const delta = touch.y - point.clientY;
      const across = touch.x - point.clientX;
      if (touch.axis === null) {
        if (Math.max(Math.abs(delta), Math.abs(across)) < 3) return;
        touch.axis = Math.abs(across) > Math.abs(delta) ? "horizontal" : "vertical";
      }
      touch.x = point.clientX;
      touch.y = point.clientY;
      if (touch.axis === "vertical" && event.cancelable && route(touch.target, delta)) event.preventDefault();
    };
    const touchEnd = () => { touch = null; release(); };
    scroller.addEventListener("wheel", wheel, { passive: false });
    scroller.addEventListener("touchstart", touchStart, { passive: true });
    scroller.addEventListener("touchmove", touchMove, { passive: false });
    scroller.addEventListener("touchend", touchEnd, { passive: true });
    scroller.addEventListener("touchcancel", touchEnd, { passive: true });
    return () => {
      window.clearTimeout(timer);
      scroller.removeEventListener("wheel", wheel);
      scroller.removeEventListener("touchstart", touchStart);
      scroller.removeEventListener("touchmove", touchMove);
      scroller.removeEventListener("touchend", touchEnd);
      scroller.removeEventListener("touchcancel", touchEnd);
    };
  }, [scrollerRef, direction, enabled]);
}

type PreviewBubble = { id: string; role: "user" | "assistant"; text: string; files: number; at: number; streaming: boolean };
const previewKey = (bubble: PreviewBubble) => `${bubble.role}:${bubble.id}`;

/** Scrollable recent messages: follow the bottom until the reader scrolls back. */
function ChatPreview({ bubbles, awaitingReply, renderBubble, expanded, historyProgress, onPull, onRelease, onOpen }: {
  bubbles: PreviewBubble[];
  awaitingReply: boolean;
  renderBubble: (bubble: PreviewBubble, tail: boolean) => ReactNode;
  expanded: boolean;
  historyProgress: number;
  onPull: (progress: number) => void;
  onRelease: () => void;
  onOpen: () => void;
}) {
  const [displayed, setDisplayed] = useState({ source: bubbles, bubbles });
  if (displayed.source !== bubbles) {
    const incoming = new Set(bubbles.map(previewKey));
    setDisplayed({ source: bubbles, bubbles: [
      ...displayed.bubbles.filter(bubble => bubble.id !== "pending-user" && !incoming.has(previewKey(bubble))),
      ...bubbles,
    ].sort((a, b) => a.at - b.at) });
  }
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const positions = useRef(new Map<string, { top: number; height: number }>());
  const motion = useRef<number | null>(null);
  const following = useRef(true);
  const lastTop = useRef(0);
  const initialized = useRef(false);
  const cancelMotion = useCallback(() => {
    if (motion.current !== null) cancelAnimationFrame(motion.current);
    motion.current = null;
  }, []);
  const scrollPreview = useCallback((delta: number) => {
    const scroller = viewport.current;
    if (!scroller) return 0;
    cancelMotion();
    const before = scroller.scrollTop;
    scroller.scrollTop = Math.max(0, Math.min(scroller.scrollHeight - scroller.clientHeight, before + delta));
    lastTop.current = scroller.scrollTop;
    following.current = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= STICK_PX;
    return scroller.scrollTop - before;
  }, [cancelMotion]);
  const prune = useCallback(() => {
    const scroller = viewport.current;
    const list = content.current;
    if (!scroller || !list || !following.current) return;
    const incoming = new Set(bubbles.map(previewKey));
    const visible = new Set([...list.querySelectorAll<HTMLElement>("[data-preview-key]")]
      .filter(node => node.offsetTop + node.offsetHeight > scroller.scrollTop).map(node => node.dataset.previewKey));
    setDisplayed(previous => {
      const kept = previous.bubbles.filter(bubble => incoming.has(previewKey(bubble)) || visible.has(previewKey(bubble)));
      return kept.length === previous.bubbles.length ? previous : { ...previous, bubbles: kept };
    });
  }, [bubbles]);

  useLayoutEffect(() => {
    const scroller = viewport.current;
    const list = content.current;
    if (!scroller || !list) return;
    cancelMotion();
    const nodes = [...list.querySelectorAll<HTMLElement>("[data-preview-key]")];
    // Preserve the first visible message when earlier rows grow, reconcile or leave the recent window.
    const anchor = nodes.find(node => {
      const previous = positions.current.get(node.dataset.previewKey!);
      return previous && previous.top + previous.height > lastTop.current;
    });
    if (anchor) scroller.scrollTop += anchor.offsetTop - positions.current.get(anchor.dataset.previewKey!)!.top;
    lastTop.current = scroller.scrollTop;
    positions.current = new Map(nodes.map(node => [node.dataset.previewKey!, { top: node.offsetTop, height: node.offsetHeight }]));
    if (!following.current) return;
    const target = scroller.scrollHeight - scroller.clientHeight;
    const from = scroller.scrollTop;
    if (!initialized.current || matchMedia("(prefers-reduced-motion: reduce)").matches || Math.abs(target - from) < .5) {
      scroller.scrollTop = target;
      lastTop.current = scroller.scrollTop;
      initialized.current ||= nodes.length > 0;
      prune();
      return;
    }
    const start = performance.now();
    const frame = (now: number) => {
      const progress = Math.min(1, (now - start) / 240);
      scroller.scrollTop = from + (target - from) * (1 - Math.pow(1 - progress, 3));
      lastTop.current = scroller.scrollTop;
      if (progress < 1) motion.current = requestAnimationFrame(frame);
      else { motion.current = null; prune(); }
    };
    motion.current = requestAnimationFrame(frame);
  }, [displayed, bubbles, awaitingReply, cancelMotion, prune]);

  useBoundaryPull(viewport, !expanded, -1, progress => {
    following.current = false;
    onPull(progress);
  }, onRelease, onOpen, scrollPreview);
  useEffect(() => () => cancelMotion(), [cancelMotion]);

  const onScroll = () => {
    const scroller = viewport.current;
    if (!scroller) return;
    if (scroller.scrollTop < lastTop.current - .5) { following.current = false; cancelMotion(); }
    lastTop.current = scroller.scrollTop;
    if (historyProgress === 0 && scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= STICK_PX) { following.current = true; prune(); }
  };
  const onKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || (event.target as Element).closest("textarea, input, select, button, [contenteditable]")) return;
    const height = viewport.current?.clientHeight ?? 224;
    let delta: number;
    switch (event.key) {
      case "ArrowUp": delta = -34; break;
      case "ArrowDown": delta = 34; break;
      case "PageUp": delta = -height; break;
      case "PageDown": delta = height; break;
      case "Home": delta = -Infinity; break;
      case "End": delta = Infinity; break;
      default: return;
    }
    event.preventDefault();
    onRelease();
    scrollPreview(delta);
  };
  return <div ref={viewport} className="orch-chat-preview" role="region" aria-label="Recent conversation" tabIndex={0} onScroll={onScroll} onKeyDown={onKeys}>
    <div ref={content} className="orch-chat-preview-content">
      {displayed.bubbles.map((bubble, index) => <div key={previewKey(bubble)} data-preview-key={previewKey(bubble)} className="orch-chat-preview-row">
        {renderBubble(bubble, displayed.bubbles[index + 1]?.role !== bubble.role)}
      </div>)}
      {awaitingReply && <div className="orch-chat-bubble orch-chat-typing" data-tail="in" role="status" aria-label="Your assistant is replying"><span /><span /><span /></div>}
    </div>
  </div>;
}

const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
/** "just now", "2 min ago", "3 hours ago", "yesterday". */
function ago(at: number, now: number): string {
  const seconds = Math.max(0, (now - at) / 1_000);
  if (seconds < 45) return "just now";
  if (seconds < 3_600) return relative.format(-Math.round(seconds / 60), "minute").replace("minutes", "min").replace("minute", "min");
  if (seconds < 86_400) return relative.format(-Math.round(seconds / 3_600), "hour");
  return relative.format(-Math.round(seconds / 86_400), "day");
}

function InteractionCard({ interaction, threadId, pluginId, answer, openFullChat }: { interaction: ChatInteraction; threadId: string; pluginId: string; answer: AnswerFor; openFullChat: () => void }) {
  const titleId = useId();
  if (interaction.kind === "plugin" && interaction.pluginId === pluginId && interaction.rendererId === confirmationRendererId) {
    return <div className="orch-chat-interaction" data-kind="plugin">
      <ProposalConfirmation interaction={{ id: interaction.id, threadId, title: interaction.title, payload: interaction.payload, createdAt: interaction.createdAt, expiresAt: interaction.expiresAt }}
        submit={value => answer({ kind: "respond", value })} cancel={() => answer({ kind: "cancel" })} />
    </div>;
  }
  if (interaction.kind === "permission") return <PermissionCard interaction={interaction} answer={answer} />;
  if (interaction.kind === "question") return <QuestionCard interaction={interaction} answer={answer} />;
  return <article className="orch-chat-interaction" aria-labelledby={titleId}>
    <h3 id={titleId}><Icon name="circle-alert" size={14} />{interaction.title}</h3>
    {interaction.details && <p>{interaction.details}</p>}
    <div className="orch-chat-interaction-actions">
      <button type="button" onClick={openFullChat}><Icon name="maximize-2" size={12} />Answer in full chat</button>
    </div>
  </article>;
}

function PermissionCard({ interaction, answer }: { interaction: Extract<ChatInteraction, { kind: "permission" }>; answer: AnswerFor }) {
  const titleId = useId();
  const [pending, setPending] = useState<ChatPermissionDecision | null>(null);
  const [error, setError] = useState<string | null>(null);
  const decide = async (decision: ChatPermissionDecision) => {
    setPending(decision);
    setError(null);
    // On success the request leaves the stack with the returned state.
    try { await answer({ kind: "resolve", resolution: { decision } }); }
    catch (cause) { setError(messageOf(cause)); setPending(null); }
  };
  return <article className="orch-chat-interaction" aria-labelledby={titleId}>
    <h3 id={titleId}><Icon name="shield-check" size={14} />{interaction.title}</h3>
    {interaction.details && <pre>{interaction.details}</pre>}
    {error && <p className="orch-chat-interaction-error" role="alert">{error}</p>}
    <div className="orch-chat-interaction-actions">
      {interaction.decisions.map(decision => <button key={decision} type="button" data-tone={decision === "allow_once" ? "primary" : undefined}
        disabled={pending !== null} onClick={() => { void decide(decision); }}>{pending === decision ? "Sending…" : decisionLabels[decision]}</button>)}
    </div>
  </article>;
}

interface Draft { selected: string[]; freeText: string }
const noAnswer: Draft = { selected: [], freeText: "" };

function QuestionCard({ interaction, answer }: { interaction: Extract<ChatInteraction, { kind: "question" }>; answer: AnswerFor }) {
  const titleId = useId();
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [only] = interaction.questions;
  // One single-choice question without free text answers on the first click.
  const immediate = interaction.questions.length === 1 && only !== undefined && !only.multiSelect && !only.allowFreeText && only.options.length > 0;
  const complete = interaction.questions.every(question => (drafts[question.id]?.selected.length ?? 0) > 0 || (drafts[question.id]?.freeText.trim() ?? "") !== "");
  const submit = async (next: Record<string, Draft>) => {
    setBusy(true);
    setError(null);
    const answers = Object.fromEntries(interaction.questions.map(question => {
      const { selected, freeText } = next[question.id] ?? noAnswer;
      return [question.id, freeText.trim() ? { selected, freeText: freeText.trim() } : { selected }];
    }));
    try { await answer({ kind: "resolve", resolution: { kind: "user_answer", answers } }); }
    catch (cause) { setError(messageOf(cause)); setBusy(false); }
  };
  const choose = (question: ChatQuestion, value: string) => {
    const prior = drafts[question.id] ?? noAnswer;
    const selected = !question.multiSelect ? [value] : prior.selected.includes(value) ? prior.selected.filter(item => item !== value) : [...prior.selected, value];
    const next = { ...drafts, [question.id]: { ...prior, selected } };
    setDrafts(next);
    if (immediate) void submit(next);
  };
  return <article className="orch-chat-interaction" aria-labelledby={titleId}>
    <h3 id={titleId}><Icon name="message-circle" size={14} />{interaction.title}</h3>
    {interaction.questions.map(question => <fieldset key={question.id} className="orch-chat-question" disabled={busy}>
      <legend>{question.prompt}</legend>
      {question.options.length > 0 && <div className="orch-chat-options">
        {question.options.map(option => <button key={option.value} type="button" aria-pressed={(drafts[question.id]?.selected ?? []).includes(option.value)} onClick={() => choose(question, option.value)}>
          <span>{option.label}</span>{option.description && <small>{option.description}</small>}
        </button>)}
      </div>}
      {question.allowFreeText && <input type="text" aria-label={`Your answer: ${question.shortLabel ?? question.prompt}`} placeholder={question.options.length ? "Or type your answer" : "Type your answer"}
        value={drafts[question.id]?.freeText ?? ""}
        onChange={event => { const freeText = event.currentTarget.value; setDrafts(previous => ({ ...previous, [question.id]: { ...(previous[question.id] ?? noAnswer), freeText } })); }}
        onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing && complete) { event.preventDefault(); void submit(drafts); } }} />}
    </fieldset>)}
    {error && <p className="orch-chat-interaction-error" role="alert">{error}</p>}
    {!immediate && <div className="orch-chat-interaction-actions">
      <button type="button" data-tone="primary" disabled={busy || !complete} onClick={() => { void submit(drafts); }}>{busy ? "Sending…" : "Send answer"}</button>
    </div>}
  </article>;
}
