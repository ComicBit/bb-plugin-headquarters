import { memo, useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import { definePluginApp, useRpc, useRealtime, useRealtimeConnectionState, useBbNavigate, experimental_usePluginId } from "@get-bb/plugin-sdk/app";
import type { projectOnboardingRpcContract, rpcContract } from "./rpc-contract.js";
import type { conversationRpcContract } from "./conversation-contract.js";
import { dashboardChangeSchema, widgetIds, type DashboardCard, type DashboardRow, type WidgetId } from "./dashboard-contract.js";
import { describeAge, holdsChange, knownVersions, mergeDashboardSync, persistDashboardCache, readDashboardCache, saveDashboardCache, type CachedDashboard, type Versioned } from "./dashboard-cache.js";
import { hideWidget, moveWidget, normalizeLayout, restoreWidget, type ColumnIndex, type DashboardLayout } from "./dashboard-layout.js";
import { confirmationRendererId } from "./confirmation-contract.js";
import { ProposalConfirmation } from "./confirmation-view.js";
import { DashboardChat, runtimeLabels } from "./dashboard-chat.js";
import { ConversationSettings } from "./conversation-settings.js";
import { nudgerSummary } from "./nudger-display.js"
import { ReferenceIcon as Icon } from "./reference-icons.js";
import { ReferenceCard, referenceWidgets as widgets, type CardAction, type ProjectOnboardingControls } from "./reference-cards.js";
import "./styles.css";

const columnOf = (id: WidgetId): ColumnIndex => widgets[id].column;
const nudgerWidgets: Partial<Record<WidgetId, true>> = { slaps: true, costs: true };
interface DropTarget { column: ColumnIndex; index: number }

function Empty({ children }: { children: ReactNode }) {
  return <div className="orch-empty" role="status">{children}</div>;
}

/** An open, visible dashboard syncs at least this often: it confirms the data on screen and keeps the server's timed sources running. */
const HEARTBEAT_MS = 120_000;

/** Re-renders only when its card's content version changes. */
const LiveCard = memo(function LiveCard({ entry, open, act, onboarding, pluginId }: { entry: Versioned<DashboardCard>; open: (row: DashboardRow) => void; act: (action: CardAction) => Promise<void>; onboarding: ProjectOnboardingControls; pluginId: string }) {
  return <ReferenceCard card={entry.value} open={open} act={act} onboarding={onboarding} pluginId={pluginId} />;
}, (previous, next) => previous.entry.version === next.entry.version && previous.open === next.open && previous.act === next.act && previous.onboarding === next.onboarding && previous.pluginId === next.pluginId);

/** Scenery height before any scroll (styles.css draws it). Scrolling crops it 1:1 to its 96px minimum, so past this nothing changes. */
const SCENE_HEIGHT = 760;

/** Re-encodes a chosen picture as JPEG at most 3200 px wide, so any phone photo fits the upload; returns base64. */
async function encodePicture(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file).catch(() => { throw new Error("That file isn't a picture this browser can read."); });
  const scale = Math.min(1, 3200 / bitmap.width);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/jpeg", 0.88));
  if (!blob) throw new Error("The picture couldn't be prepared for upload.");
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}

function Dashboard() {
  const rpc = useRpc<typeof rpcContract>();
  const conversationRpc = useRpc<typeof conversationRpcContract>();
  const projectOnboardingRpc = useRpc<typeof projectOnboardingRpcContract>();
  const navigate = useBbNavigate();
  const pluginId = experimental_usePluginId();
  const connection = useRealtimeConnectionState();
  // Stale-while-revalidate: the cached cards render at once; each sync replaces only the cards that changed.
  const [data, setData] = useState<CachedDashboard | null>(() => readDashboardCache(pluginId));
  const held = useRef(data);
  const header = data?.header?.value ?? null;
  const [refreshing, setRefreshing] = useState(false);
  // Whether a sync during this visit confirmed the header and every card on screen (the ref serves the realtime handler).
  const [confirmed, setConfirmed] = useState(false);
  const complete = useRef(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [clock, setClock] = useState(() => Date.now());
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [layout, setLayout] = useState<DashboardLayout>(() => normalizeLayout(null, columnOf));
  const [dragging, setDragging] = useState<WidgetId | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  const handles = useRef(new Map<WidgetId, HTMLButtonElement>());
  const focusAfterMove = useRef<WidgetId | null>(null);
  const [imageFailed, setImageFailed] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const scrollFrame = useRef<number | null>(null);
  const scenery = useRef<HTMLDivElement>(null);
  const sceneScroll = useRef(0);
  const picturePicker = useRef<HTMLInputElement>(null);
  const report = useCallback((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)), []);
  useEffect(() => {
    // Official unmodified Inter 400/500 and JetBrains Mono 400; OFL licenses ship beside the files.
    const faces = [
      new FontFace("Inter", `url("/api/v1/plugins/${encodeURIComponent(pluginId)}/http/fonts/Inter-Regular.woff2")`, { weight: "400", display: "swap" }),
      new FontFace("Inter", `url("/api/v1/plugins/${encodeURIComponent(pluginId)}/http/fonts/Inter-Medium.woff2")`, { weight: "500", display: "swap" }),
      new FontFace("JetBrains Mono", `url("/api/v1/plugins/${encodeURIComponent(pluginId)}/http/fonts/JetBrainsMono-Regular.woff2")`, { weight: "400", display: "swap" }),
    ];
    for (const face of faces) document.fonts.add(face);
    void Promise.all(faces.map(face => face.load())).catch(report);
    return () => { for (const face of faces) document.fonts.delete(face); };
  }, [pluginId, report]);
  // One sync in flight; requests meanwhile collapse into one trailing sync that sends the versions the first brought.
  const queue = useRef({ running: false, again: false, refresh: false, settled: [] as Array<() => void> });
  const sync = useCallback((refresh = false): Promise<void> => {
    const state = queue.current;
    state.refresh ||= refresh;
    const { promise: done, resolve } = Promise.withResolvers<void>();
    state.settled.push(resolve);
    if (state.running) { state.again = true; return done; }
    state.running = true;
    setRefreshing(true);
    void (async () => {
      do {
        state.again = false;
        const force = state.refresh;
        state.refresh = false;
        const waiting = state.settled.splice(0);
        try {
          const result = await rpc.call("dashboard_sync", { known: knownVersions(held.current), refresh: force });
          const next = mergeDashboardSync(held.current, result, Date.now());
          held.current = next;
          saveDashboardCache(pluginId, next);
          setData(next);
          // A source still loading on the server leaves its cards unconfirmed until it announces them.
          complete.current = result.versions.header !== null && widgetIds.every(id => result.versions.cards[id] !== undefined);
          setConfirmed(complete.current);
          setFetchError(null);
          setError(null);
        } catch (cause) {
          complete.current = false;
          setConfirmed(false);
          setFetchError(cause instanceof Error ? cause.message : String(cause));
        }
        for (const resolve of waiting) resolve();
      } while (state.again);
      state.running = false;
      setRefreshing(false);
    })();
    return done;
  }, [rpc, pluginId]);
  useEffect(() => { void sync(); return () => { persistDashboardCache(pluginId); }; }, [sync, pluginId]);
  // An announcement lists the new versions of what changed; one this dashboard already holds needs no sync, unless the
  // last sync was incomplete: a card composed with the version already cached still has to be confirmed.
  useRealtime("dashboard-changed", payload => {
    const change = dashboardChangeSchema.safeParse(payload);
    if (!complete.current || !change.success || !holdsChange(held.current, change.data)) void sync();
  });
  // Announcements missed while disconnected are reconciled on reconnect.
  const lastConnection = useRef(connection);
  useEffect(() => {
    const previous = lastConnection.current;
    lastConnection.current = connection;
    if (connection === "connected" && previous !== "connected") void sync();
  }, [connection, sync]);
  // Hidden, the dashboard stops syncing so the server pauses its timed sources; shown again, it syncs at once.
  useEffect(() => {
    let timer: number | undefined;
    const follow = () => {
      window.clearInterval(timer);
      timer = document.visibilityState === "visible" ? window.setInterval(() => { void sync(); }, HEARTBEAT_MS) : undefined;
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") void sync();
      follow();
    };
    follow();
    document.addEventListener("visibilitychange", onVisibility);
    return () => { window.clearInterval(timer); document.removeEventListener("visibilitychange", onVisibility); };
  }, [sync]);
  useEffect(() => {
    const key = `${pluginId}:dashboard-layout-v1`;
    try {
      const stored = localStorage.getItem(key);
      if (stored !== null) { setLayout(normalizeLayout(JSON.parse(stored), columnOf)); return; }
      // One-time cutover from the earlier checkbox preference: only hidden cards existed then.
      const legacyKey = `${pluginId}:hidden-widgets`;
      const legacy: unknown = JSON.parse(localStorage.getItem(legacyKey) ?? "[]");
      const migrated = normalizeLayout({ hidden: legacy }, columnOf);
      setLayout(migrated);
      localStorage.setItem(key, JSON.stringify(migrated));
      localStorage.removeItem(legacyKey);
    } catch { setLayout(normalizeLayout(null, columnOf)); }
  }, [pluginId]);
  useEffect(() => {
    const id = focusAfterMove.current;
    if (id === null) return;
    focusAfterMove.current = null;
    handles.current.get(id)?.focus();
  }, [layout]);
  useEffect(() => {
    setImageFailed(false);
    if (!header?.panorama.url) return;
    const image = new window.Image();
    image.onerror = () => setImageFailed(true);
    image.src = header.panorama.url;
    return () => { image.onerror = null; };
  }, [header?.panorama.url]);
  useEffect(() => () => { if (scrollFrame.current !== null) cancelAnimationFrame(scrollFrame.current); }, []);
  // Only the scenery's own custom property changes, and only while the crop still moves.
  const onScroll = () => {
    if (scrollFrame.current !== null) return;
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = null;
      const node = root.current;
      if (node === null || scenery.current === null) return;
      const scroll = Math.min(node.scrollTop, SCENE_HEIGHT);
      if (scroll === sceneScroll.current) return;
      sceneScroll.current = scroll;
      scenery.current.style.setProperty("--scene-scroll", `${scroll}px`);
    });
  };
  /** One operator action at a time, then a sync so its effect shows; without `run` it is just that sync (`refresh` re-reads every source first). */
  const action = async (run: (() => Promise<unknown>) | null, refresh = false) => {
    if (busy) return;
    setBusy(true);
    try { if (run) await run(); await sync(refresh); } catch (cause) { report(cause); } finally { setBusy(false); }
  };
  // Stable whatever the navigator's identity, so unchanged cards skip re-rendering.
  const navigation = useRef(navigate);
  useEffect(() => { navigation.current = navigate; }, [navigate]);
  const open = useCallback((row: DashboardRow) => {
    if (!row.target) return;
    if (row.target.kind === "thread") navigation.current.toThread(row.target.id);
    else if (row.target.kind === "project") navigation.current.toProject(row.target.id);
    else if (row.target.kind === "url") navigation.current.openUrl(row.target.url);
  }, []);
  // Card row actions go through `action` (one at a time, then a sync); the ref keeps `act` stable for memoized cards.
  const runCardAction = (card: CardAction) => action(() => card.kind === "attention_dismiss"
    ? rpc.call("attention_dismiss", { fingerprint: card.fingerprint })
    : rpc.call("gardening_seen", { profile: card.profile }));
  const latestCardAction = useRef(runCardAction);
  latestCardAction.current = runCardAction;
  const act = useCallback((card: CardAction) => latestCardAction.current(card), []);
  const onboardingControls = useMemo<ProjectOnboardingControls>(() => ({
    list: () => projectOnboardingRpc.call("project_onboarding_list", { version: 1, includeSkipped: true }),
    act: async input => {
      try {
        const result = await projectOnboardingRpc.call("project_onboarding_action", input);
        await sync();
        return result;
      } catch (cause) {
        // Reconcile stale selection revisions without retrying an operator's action.
        await sync();
        throw cause;
      }
    },
  }), [projectOnboardingRpc, sync]);
  const commitLayout = (next: DashboardLayout) => {
    setLayout(next);
    try { localStorage.setItem(`${pluginId}:dashboard-layout-v1`, JSON.stringify(next)); } catch { setError("Dashboard layout could not be saved on this device."); }
  };
  const endDrag = () => { setDragging(null); setDropTarget(null); };
  const toggleEditing = () => { endDrag(); setEditing(value => !value); };
  const availableWidget = (id: WidgetId) => !nudgerWidgets[id] || header?.nudgerAvailable === true;
  const dragStart = (event: DragEvent<HTMLElement>, id: WidgetId) => {
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", id);
    setDragging(id);
  };
  const dragOverTile = (event: DragEvent<HTMLElement>, column: ColumnIndex, index: number) => {
    if (dragging === null) return;
    event.preventDefault();
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    const target = { column, index: event.clientY > rect.top + rect.height / 2 ? index + 1 : index };
    if (dropTarget?.column !== target.column || dropTarget.index !== target.index) setDropTarget(target);
  };
  const dragOverColumn = (event: DragEvent<HTMLElement>, column: ColumnIndex) => {
    if (dragging === null) return;
    event.preventDefault();
    if (dropTarget?.column !== column) setDropTarget({ column, index: layout.columns[column].length });
  };
  const drop = (event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    if (dragging !== null && dropTarget !== null) commitLayout(moveWidget(layout, dragging, dropTarget.column, dropTarget.index));
    endDrag();
  };
  // Keyboard equivalent of dragging: arrows move the focused card's handle within and across columns.
  const moveWithKeys = (event: KeyboardEvent<HTMLButtonElement>, id: WidgetId, column: ColumnIndex, index: number) => {
    const vertical = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
    const horizontal = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
    if (vertical === 0 && horizontal === 0) return;
    event.preventDefault();
    if (vertical !== 0) {
      let target = index + vertical;
      while (target >= 0 && target < layout.columns[column].length && !availableWidget(layout.columns[column][target])) target += vertical;
      if (target < 0 || target >= layout.columns[column].length) return;
      focusAfterMove.current = id;
      commitLayout(moveWidget(layout, id, column, vertical > 0 ? target + 1 : target));
      return;
    }
    const targetColumn = column + horizontal;
    if (targetColumn < 0 || targetColumn > 2) return;
    focusAfterMove.current = id;
    commitLayout(moveWidget(layout, id, targetColumn as ColumnIndex, Math.min(index, layout.columns[targetColumn as ColumnIndex].length)));
  };
  const placeholder = (id: WidgetId) => <section className="ref-card"><header className="ref-heading"><Icon name={widgets[id].icon} /><h2>{widgets[id].title}</h2></header><p className="ref-state-message">Loading…</p></section>;
  const renderCard = (id: WidgetId) => {
    const entry = data?.cards[id];
    return entry ? <LiveCard entry={entry} open={open} act={act} onboarding={onboardingControls} pluginId={pluginId} /> : placeholder(id);
  };
  const bot = header?.bots.find(item => item.id === header.selectedBotId);
  const onboarding = bot?.onboarding;
  // A Hermes Chats bot onboards by talking with the operator, so its chat shows from the kickoff on; other assistants once ready.
  const chatOpen = bot && (onboarding ? onboarding.state === "ready" || bot.kind === "hermes-bot" && (onboarding.state === "pending" || onboarding.state === "setup") : bot.kind === "native");
  // Shown until the chat takes this place.
  const assistantAvailability = bot?.runtimeStatus === "error" ? "The latest agent run failed. Open its chat for the error."
    : onboarding?.state === "pending" ? "Reading the project index and acknowledging the operating contract."
    : onboarding?.state === "failed" ? "Onboarding failed. Re-run it to try again."
    : onboarding?.configurationReady ? "Connected. Onboard it so it gets to know your projects."
    : "Assistant connection setup is incomplete.";
  const hour = new Date().getHours();
  const greeting = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
  const workingCard = data?.cards.working?.value;
  const projectCard = data?.cards.projects?.value;
  const runtimeCount = workingCard && workingCard.state !== "unavailable" ? String(workingCard.rows.length) : "Unknown";
  const projectCount = projectCard && projectCard.state !== "unavailable" ? String(projectCard.rows.length) : "Unknown";
  // Only data already on screen gets a quiet freshness note; with nothing cached the placeholders and error banner speak.
  // It stays until a sync confirms everything, including cards whose source is still loading on the server.
  const updating = data !== null && !confirmed && fetchError === null;
  const stale = data !== null && !refreshing && fetchError !== null;
  useEffect(() => {
    if (!stale) return;
    setClock(Date.now());
    const timer = setInterval(() => setClock(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [stale]);
  const banner = error ?? (data === null ? fetchError : null);
  return <div className="orch-dashboard" ref={root} onScroll={onScroll}>
    <div className="orch-scenery" ref={scenery} aria-hidden="true"><div className="orch-scenery-image" style={{ backgroundImage: header?.panorama.url && !imageFailed ? `url(${JSON.stringify(header.panorama.url)})` : undefined }} /><div className="orch-scene-fade" /></div>
    <div className="orch-workspace">
      <div className="orch-hero">
        <h1>{greeting}. How are you doing?</h1>
        <p className="orch-supervision">{header ? `${runtimeCount} agents working across ${projectCount} BB projects.` : "Loading your projects and machines."}</p>
        {bot && chatOpen ? <DashboardChat key={bot.threadId} threadId={bot.threadId} botName={bot.name} /> : <div className="orch-chat-connection">
          {bot ? <>
            <div className="orch-bot-identity"><Icon name="building-2" size={16} /><strong>{bot.name}</strong><span>{runtimeLabels[bot.runtimeStatus ?? ""] ?? "Offline"}</span></div>
            <p>{header?.connectionError ?? assistantAvailability}</p>
            {onboarding?.error && <p className="orch-onboarding-error" role="status">{onboarding.error}</p>}
            <div className="orch-chat-actions"><button className="orch-open-chat" onClick={() => navigate.toThread(bot.threadId)}><Icon name="maximize-2" color="#69AFFF" />Open full chat</button><button disabled={busy || onboarding?.state === "pending"} onClick={() => { void action(() => bot.kind !== "hermes-profile" ? conversationRpc.call("assistant_onboard", { repair: onboarding?.state === "failed" }) : rpc.call("bot_prepare", { profileName: "bb_orchestrator", repair: true })); }}>{onboarding?.state === "pending" ? "Onboarding…" : "Complete onboarding"}</button></div>
          </> : header ? <><p>{header.connectionError ?? "Choose the conversation you want to use as your Headquarters assistant."}</p><button onClick={() => navigate.openUrl(`${window.location.origin}/settings/plugins/${encodeURIComponent(pluginId)}`)}>Choose assistant in settings</button></> : <Empty>Loading assistant connection…</Empty>}
        </div>}
        {(header?.panorama.error || imageFailed) && <p className="orch-artwork-notice">{header?.panorama.error ?? "The dashboard picture could not be loaded."}</p>}
      </div>
      {banner && <div className="orch-error" role="alert"><Icon name="circle-alert" /><span>{banner}</span><button onClick={() => { void action(null, true); }} disabled={busy}>Try again</button></div>}
      <main className="orch-main">
        <div className="orch-dashboard-heading"><h2>Your control room</h2><div className="orch-heading-actions">
          <p className="orch-freshness" role="status">{updating ? <span className="orch-updating">Updating…</span> : stale && <>Couldn’t refresh · showing data from {describeAge(clock - data.syncedAt)}<button className="orch-retry" onClick={() => { void sync(); }}>Retry</button></>}</p>
          <button className="orch-customize-button" data-editing={editing || undefined} onClick={toggleEditing} aria-pressed={editing}><Icon name={editing ? "check" : "grid-2x2"} size={14} color={editing ? "#0f1724" : "#AAB7CD"} />{editing ? "Done" : "Customize"}</button>
        </div></div>
        {editing && <div className="orch-edit-bar">
          <p>Drag cards to rearrange them, or focus a handle and use the arrow keys. Hidden cards wait at the bottom.</p>
          <div className="orch-dashboard-actions">
            <button disabled={busy} onClick={() => { void action(null, true); }}><Icon name="refresh-cw" />Refresh</button>
            <button disabled={busy} onClick={() => picturePicker.current?.click()}><Icon name="image" />Change picture</button>
            {header?.panorama.custom && <button disabled={busy} onClick={() => { void action(() => rpc.call("panorama_clear", {})); }}><Icon name="rotate-ccw" />Use default picture</button>}
            <input ref={picturePicker} type="file" accept="image/*" hidden onChange={event => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              if (file) void action(async () => rpc.call("panorama_set", { data: await encodePicture(file) }));
            }} />
            <button onClick={() => navigate.openUrl(`${window.location.origin}/settings/plugins/${encodeURIComponent(pluginId)}`)}><Icon name="building-2" />Assistant settings</button>
            {header?.nudgerAvailable && <>
            <button disabled={busy || !header} onClick={() => { void action(() => rpc.call("nudger_pause", { paused: !header?.recovery.paused })); }}><Icon name={header?.recovery.paused ? "play" : "pause"} />{header?.recovery.paused ? "Resume classification" : "Pause classification"}</button>
            <span>Inventory watcher {header?.recovery.observing ? "running" : "not started"} · {header?.recovery.watchedCount ?? 0} active executions watched</span>
            <span>Final-message classification {header?.recovery.classifying ? "running" : header?.recovery.paused ? "paused" : "unavailable"}</span>
            {header && <span>{nudgerSummary(header.recovery)}</span>}
            </>}
          </div>
          {header?.nudgerAvailable && !header.recovery.enabled && header.recovery.gates.length > 0 && <details className="orch-recovery-gates"><summary>Auto-continue prerequisites</summary><ul>{header.recovery.gates.map(gate => <li key={gate}>{gate}</li>)}</ul></details>}
        </div>}
        <div className="orch-grid" data-editing={editing || undefined} aria-busy={data ? undefined : true}>{layout.columns.map((ids, column) => <div className="orch-column" key={column} onDragOver={editing ? event => dragOverColumn(event, column as ColumnIndex) : undefined} onDrop={editing ? drop : undefined}>
          {ids.map((id, index) => availableWidget(id) ? <div key={id} className="orch-tile-slot">
            {dropTarget?.column === column && dropTarget.index === index && <div className="orch-drop-slot" aria-hidden="true" />}
            {editing ? <div className="orch-tile" data-dragging={dragging === id || undefined} draggable onDragStart={event => dragStart(event, id)} onDragEnd={endDrag} onDragOver={event => dragOverTile(event, column as ColumnIndex, index)} onDrop={drop}>
              <div className="orch-tile-controls">
                <button ref={node => { if (node) handles.current.set(id, node); else handles.current.delete(id); }} className="orch-tile-handle" aria-label={`Move ${widgets[id].title}`} title="Drag, or use the arrow keys" onKeyDown={event => moveWithKeys(event, id, column as ColumnIndex, index)}><Icon name="grip-vertical" size={14} /></button>
                <button className="orch-tile-hide" onClick={() => commitLayout(hideWidget(layout, id))} aria-label={`Hide ${widgets[id].title}`}><Icon name="eye-off" size={13} />Hide</button>
              </div>
              <div className="orch-tile-body" inert>{renderCard(id)}</div>
            </div> : renderCard(id)}
          </div> : null)}
          {dropTarget?.column === column && dropTarget.index === ids.length && <div className="orch-drop-slot" aria-hidden="true" />}
          {editing && ids.filter(availableWidget).length === 0 && dropTarget?.column !== column && <div className="orch-column-empty">Drop a card here</div>}
        </div>)}</div>
        {editing && <section className="orch-hidden-shelf" aria-labelledby="orch-hidden-heading">
          <h3 id="orch-hidden-heading">Hidden cards <span>{layout.hidden.filter(availableWidget).length}</span></h3>
          {layout.hidden.filter(availableWidget).length === 0 ? <p className="orch-hidden-empty">Every available card is on your dashboard. Use Hide on a card to move it here.</p>
            : <div className="orch-hidden-grid">{layout.hidden.filter(availableWidget).map(id => <div className="orch-hidden-card" key={id}>
              <div className="orch-hidden-preview" inert>{renderCard(id)}</div>
              <button className="orch-hidden-add" onClick={() => commitLayout(restoreWidget(layout, id, columnOf))} aria-label={`Add ${widgets[id].title} to the dashboard`}><Icon name="plus" size={14} />Add</button>
            </div>)}</div>}
        </section>}
      </main>
    </div>
  </div>;
}

export default definePluginApp(app => {
  app.contentScripts.register({
    id: "dashboard-chrome",
    mount({ pluginId, signal }) {
      // Only the title bar immediately above this dashboard; other BB pages
      // and panel bodies are untouched. Styling uses the content-script lifecycle.
      const style = document.createElement("style");
      style.dataset.orchestratorChrome = "";
      style.textContent = `header:has(> [data-testid="app-page-header-content-row"]):has(+ div [data-bb-plugin="${CSS.escape(pluginId)}"] > .orch-dashboard) { display: none; }`;
      document.head.append(style);
      const dispose = () => style.remove();
      signal.addEventListener("abort", dispose, { once: true });
      return () => { signal.removeEventListener("abort", dispose); dispose(); };
    },
  });
  app.slots.navPanel({ id: "dashboard", title: "Headquarters", icon: "orchestrator/headquarters", path: "dashboard", component: Dashboard });
  app.slots.settingsSection({ id: "conversation", title: "Headquarters assistant", description: "The bot or thread that answers Headquarters chat. Choosing one never sends a message.", component: ConversationSettings });
  app.slots.pendingInteraction({ id: confirmationRendererId, component: ProposalConfirmation });
});
