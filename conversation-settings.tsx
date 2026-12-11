import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useBbNavigate, useRealtime, useRpc } from '@get-bb/plugin-sdk/app';
import type { AssistantBot, AssistantBots, conversationRpcContract, ConversationChoice, ConversationState } from './conversation-contract.js';

const PAGE_SIZE = 20;
// Recipes copied from BB's native declarative settings form (SettingsRow, h-7 text-xs controls, outline Button), as in Nudger's section.
const FOCUS = 'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50';
const BUTTON = `inline-flex h-7 shrink-0 cursor-pointer items-center justify-center whitespace-nowrap rounded-md border border-input bg-transparent px-2.5 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-state-hover hover:duration-0 ${FOCUS}`;
const INPUT = `h-7 w-full min-w-0 rounded-md border border-border/60 bg-card px-2 text-xs text-foreground placeholder:text-muted-foreground ${FOCUS}`;
const LINK = 'block min-w-0 max-w-full cursor-pointer truncate text-left text-sm text-foreground underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring';
/** Hermes Chats' avatar palette; the light colors take dark initials. */
const AVATAR_COLORS: Record<string, string> = { encre: '#0a0a0c', brun: '#8b5e3c', rouge: '#e8483f', orange: '#f08a24', ambre: '#f0b429', vert: '#3ecf8e', turquoise: '#2fbfa0', bleu: '#3b93f0', violet: '#8b5cf6', rose: '#e152b0', gris: '#a3a3a3', creme: '#f1efe9' };
const LIGHT_AVATARS: Record<string, true> = { ambre: true, gris: true, creme: true, vert: true };
const ONBOARDING_LABELS = { required: 'Not onboarded', pending: 'Starting onboarding…', setup: 'Getting to know your projects', ready: 'Ready', failed: 'Onboarding failed' } as const;

const message = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);

function SettingRow({ label, description, children }: { label: string; description: ReactNode; children?: ReactNode }) {
  return <div className="@container/settings w-full min-w-0">
    <div className="flex flex-col gap-2.5 @min-[36rem]/settings:flex-row @min-[36rem]/settings:items-start @min-[36rem]/settings:justify-between @min-[36rem]/settings:gap-5">
      <div className="min-w-0 flex-1">
        <p className="block min-w-0 text-sm font-normal text-foreground">{label}</p>
        <div className="mt-0.5 text-xs leading-snug text-subtle-foreground/75">{description}</div>
      </div>
      {children && <div className="flex shrink-0 flex-wrap gap-2 @min-[36rem]/settings:justify-end">{children}</div>}
    </div>
  </div>;
}

function Avatar({ name, color }: { name: string; color: string | null }) {
  const background = color ? AVATAR_COLORS[color] : undefined;
  return <span aria-hidden="true" className={`inline-flex size-5 shrink-0 items-center justify-center rounded-full text-[10px] font-medium ${background ? '' : 'bg-state-hover text-foreground'}`}
    style={background ? { backgroundColor: background, color: color && LIGHT_AVATARS[color] ? '#0a0a0c' : '#ffffff' } : undefined}>{name.trim().charAt(0).toUpperCase() || '?'}</span>;
}

function PickerRow({ leading, title, detail, current, disabled, onUse }: { leading?: ReactNode; title: string; detail: string; current: boolean; disabled: boolean; onUse(): void }) {
  return <li className="flex items-center gap-3 py-2">
    {leading}
    <div className="min-w-0 flex-1">
      <p className="truncate text-sm text-foreground">{title}</p>
      <p className="truncate text-xs text-muted-foreground">{detail}</p>
    </div>
    {current ? <span className="shrink-0 text-xs text-muted-foreground">Current</span> : <button type="button" className={BUTTON} disabled={disabled} onClick={onUse}>Use</button>}
  </li>;
}

export function ConversationSettings() {
  const rpc = useRpc<typeof conversationRpcContract>();
  const navigate = useBbNavigate();
  const [state, setState] = useState<ConversationState | null>(null);
  const [bots, setBots] = useState<AssistantBots | null>(null);
  const [picking, setPicking] = useState(false);
  const [tab, setTab] = useState<'bot' | 'thread' | null>(null);
  const [choices, setChoices] = useState<ConversationChoice[]>([]);
  const [search, setSearch] = useState('');
  const [offset, setOffset] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [refreshRevision, setRefreshRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const request = useRef(0);
  const reload = useCallback(async () => {
    try { setState(await rpc.call('conversation_state', {})); }
    catch (cause) { setError(message(cause)); }
  }, [rpc]);
  const loadBots = useCallback(async () => {
    try { setBots(await rpc.call('assistant_bots', {})); }
    catch (cause) { setBots({ available: false, reason: message(cause), bots: [] }); }
  }, [rpc]);
  useEffect(() => { void reload(); void loadBots(); }, [reload, loadBots]);
  useRealtime('conversation-changed', () => { void reload(); });
  const open = picking || state?.selected === null;
  const activeTab = tab ?? state?.selected?.kind ?? (bots?.available && bots.bots.length > 0 ? 'bot' : 'thread');
  const listingThreads = open && activeTab === 'thread';
  useEffect(() => {
    if (!listingThreads) return;
    const generation = ++request.current;
    setLoading(true);
    const timer = window.setTimeout(() => {
      void rpc.call('conversation_choices', { search, offset, limit: PAGE_SIZE }).then(result => {
        if (generation !== request.current) return;
        setChoices(result.choices); setHasMore(result.hasMore); setError(null);
      }).catch(cause => { if (generation === request.current) setError(message(cause)); })
        .finally(() => { if (generation === request.current) setLoading(false); });
    }, search ? 200 : 0);
    return () => { window.clearTimeout(timer); request.current++; };
  }, [rpc, listingThreads, search, offset, refreshRevision]);
  async function run(call: (revision: number) => Promise<ConversationState>, done: string) {
    if (!state) return;
    setSaving(true); setError(null); setNotice(null);
    try { setState(await call(state.revision)); setPicking(false); setTab(null); setNotice(done); }
    catch (cause) { setError(message(cause)); await reload(); }
    finally { setSaving(false); }
  }
  const selectThread = (row: ConversationChoice) => run(expectedRevision => rpc.call('conversation_select', { expectedRevision, selection: { threadId: row.threadId, providerId: row.providerId, projectId: row.projectId, environmentId: row.environmentId, hostId: row.hostId } }), 'Thread saved. Headquarters tools reach it from its next turn.');
  const selectBot = (bot: AssistantBot) => run(expectedRevision => rpc.call('conversation_select_bot', { expectedRevision, botKey: bot.key }), `${bot.name} saved. Onboard it so it gets to know your projects.`);
  const selected = state?.selected ?? null;
  const selectedBot = selected?.kind === 'bot' ? bots?.bots.find(bot => bot.key === selected.botKey) : undefined;
  const onboarding = state?.bot?.onboarding ?? null;
  const botThreadId = state?.bot?.threadId ?? null;

  return <section className="space-y-4 text-foreground" aria-busy={!state || saving}>
    <SettingRow label="Assistant" description={!state ? <p role="status">Loading…</p> : <>
      {!selected && <p>None selected. Choose a bot or thread below.</p>}
      {selected?.kind === 'thread' && <>
        <button type="button" className={LINK} onClick={() => navigate.toThread(selected.threadId)}>{selected.title}</button>
        <p className="truncate">Thread · {selected.providerName} · {selected.projectName}</p>
      </>}
      {selected?.kind === 'bot' && <>
        <span className="flex min-w-0 items-center gap-1.5">
          <Avatar name={selected.name} color={selectedBot?.avatar?.color ?? null} />
          {botThreadId ? <button type="button" className={LINK} onClick={() => navigate.toThread(botThreadId)}>{selected.name}</button> : <span className="truncate text-sm text-foreground">{selected.name}</span>}
        </span>
        <p className="truncate">Bot · Hermes · {[selectedBot?.model, selectedBot?.hostName ?? selected.hostId].filter(Boolean).join(' · ')}</p>
        {state.memory && <p className="truncate text-muted-foreground" title={state.memory}>Memory: {state.memory}</p>}
      </>}
      {state.error && <p className="text-destructive" role="alert">{state.error}</p>}
    </>}>
      {selected && !open && <button type="button" className={BUTTON} disabled={saving} onClick={() => { setPicking(true); setNotice(null); void loadBots(); }}>Change</button>}
      {selected && <button type="button" className={BUTTON} disabled={saving} onClick={() => void run(expectedRevision => rpc.call('conversation_select', { expectedRevision, selection: null }), 'Assistant cleared. The dashboard and attention keep working.')}>Clear</button>}
    </SettingRow>

    {selected?.kind === 'bot' && state?.bot?.needsOpen && <SettingRow label="Bot chat" description={<p>Hermes Chats has no Bot Chat for {selected.name} yet. Opening one creates it without sending a message.</p>}>
      <button type="button" className={BUTTON} disabled={saving} onClick={() => void run(expectedRevision => rpc.call('assistant_bot_open', { expectedRevision }), 'Bot chat opened.')}>Open bot chat</button>
    </SettingRow>}

    {selected?.kind === 'bot' && onboarding && <SettingRow label="Onboarding" description={<>
      <p role="status">{ONBOARDING_LABELS[onboarding.state]}{onboarding.state === 'setup' && onboarding.progress ? ` · ${onboarding.progress.walked}/${onboarding.progress.total} projects` : ''}{onboarding.state === 'failed' && onboarding.error ? `: ${onboarding.error}` : ''}</p>
      <p>Headquarters briefs the bot privately, then it walks your projects with you in its chat: GitHub scopes, what matters, and how you want to work together. The dashboard keeps working meanwhile.</p>
    </>}>
      <button type="button" className={BUTTON} disabled={saving} onClick={() => void run(expectedRevision => rpc.call('assistant_onboard', { expectedRevision, repair: onboarding.state !== 'required' }), 'Onboarding started. Continue in the bot chat.')}>
        {onboarding.state === 'required' ? 'Onboard' : 'Re-run onboarding'}
      </button>
    </SettingRow>}

    {state && open && <div className="@container/settings space-y-3 border-t border-border/60 pt-4">
      <div className="flex items-center justify-between gap-3">
        <div role="tablist" aria-label="Assistant kind" className="inline-flex h-7 items-center rounded-md border border-input p-0.5">
          {(['bot', 'thread'] as const).map(kind => <button key={kind} type="button" role="tab" aria-selected={activeTab === kind}
            className={`h-full cursor-pointer rounded-[5px] px-2.5 text-xs font-medium transition-colors duration-150 ${activeTab === kind ? 'bg-state-hover text-foreground' : 'text-muted-foreground hover:text-foreground'} ${FOCUS}`}
            onClick={() => setTab(kind)}>{kind === 'bot' ? 'Bot' : 'Thread'}</button>)}
        </div>
        {selected && <button type="button" className={BUTTON} onClick={() => { setPicking(false); setTab(null); }}>Cancel</button>}
      </div>

      {activeTab === 'bot' && (!bots ? <p className="text-xs text-muted-foreground" role="status">Loading bots…</p>
        : !bots.available ? <div className="flex flex-col gap-2 rounded-md border border-border/60 px-3 py-2 @min-[36rem]/settings:flex-row @min-[36rem]/settings:items-center">
          <p className="min-w-0 flex-1 text-xs text-muted-foreground">Bot picking requires the Hermes Chats plugin. {bots.reason}</p>
          <button type="button" className={BUTTON} onClick={() => navigate.openUrl(`${window.location.origin}/settings/plugins/hermes-chats`)}>Hermes Chats settings</button>
        </div>
        : <>
          {bots.bots.length === 0 ? <p className="text-xs text-muted-foreground">Hermes Chats lists no bots yet.</p>
            : <ul className="divide-y divide-border/60">{bots.bots.map(bot => <PickerRow key={bot.key} leading={<Avatar name={bot.name} color={bot.avatar?.color ?? null} />}
              title={bot.name} detail={[bot.model, bot.hostName, bot.blockedReason ?? 'Reachable'].filter(Boolean).join(' · ')}
              current={selected?.kind === 'bot' && selected.botKey === bot.key} disabled={saving} onUse={() => void selectBot(bot)} />)}</ul>}
          <button type="button" className={BUTTON} disabled={saving} onClick={() => { setBots(null); void loadBots(); }}>Refresh</button>
        </>)}

      {activeTab === 'thread' && <>
        <input type="search" className={INPUT} aria-label="Search conversations" value={search} placeholder="Search title, provider, or project" autoComplete="off"
          onChange={event => { setSearch(event.target.value); setOffset(0); }} />
        {loading ? <p className="text-xs text-muted-foreground" role="status">Loading conversations…</p>
          : choices.length === 0 ? <p className="text-xs text-muted-foreground">{search ? 'No matching conversations.' : 'No visible top-level conversations are ready. Open one in BB, then refresh.'}</p>
          : <ul className="divide-y divide-border/60">{choices.map(row => <PickerRow key={row.threadId} title={row.title} detail={`${row.providerName} · ${row.projectName}${row.legacy ? ' · Registered Hermes home' : ''}`}
            current={selected?.kind === 'thread' && selected.threadId === row.threadId && state.valid} disabled={saving} onUse={() => void selectThread(row)} />)}</ul>}
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={BUTTON} disabled={offset === 0 || loading || saving} onClick={() => setOffset(value => Math.max(0, value - PAGE_SIZE))}>Previous</button>
          <span className="px-1 text-xs tabular-nums text-muted-foreground">Page {Math.floor(offset / PAGE_SIZE) + 1}</span>
          <button type="button" className={BUTTON} disabled={!hasMore || loading || saving} onClick={() => setOffset(value => value + PAGE_SIZE)}>Next</button>
          <button type="button" className={BUTTON} disabled={loading || saving} onClick={() => { setOffset(0); setSearch(''); setRefreshRevision(value => value + 1); }}>Refresh</button>
        </div>
      </>}
    </div>}

    {error && <p className="text-xs text-destructive" role="alert">{error}</p>}
    {notice && <p className="text-xs text-muted-foreground" role="status">{notice}</p>}
  </section>;
}
