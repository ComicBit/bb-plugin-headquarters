import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createHash } from "node:crypto";
import { z } from "zod";

/**
 * What the operator has already seen. A row's fingerprint names one ending of one thread: the thread, the kind it was
 * read as, and the exact source message (Nudger message id + revision, or native signal id + revision). Dismissing it
 * hides that ending until the thread produces a different one. Only dismissals are stored; a row without one is new.
 */
export const ATTENTION_STATE_KEY = "attention/state-v1";
/** Dismissals kept at most; resolved ones go first, then the oldest. */
export const ATTENTION_STATE_LIMIT = 500;
/** A resolved dismissal (its ending is no longer current) is kept this long, in case the same ending is re-published. */
export const RESOLVED_RETENTION_MS = 30 * 86_400_000;

export function attentionFingerprint(threadId: string, kind: string, source: string): string {
  return createHash("sha256").update(JSON.stringify([threadId, kind, source])).digest("hex");
}

const dismissalSchema = z.object({
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/), threadId: z.string().min(1),
  dismissedAt: z.string(), resolvedAt: z.string().nullable(),
}).strict();
const stateSchema = z.object({ version: z.literal(1), dismissals: z.array(dismissalSchema).max(ATTENTION_STATE_LIMIT * 2) }).strict();
export type AttentionDismissal = z.infer<typeof dismissalSchema>;

/**
 * Marks dismissals whose ending is no longer current as resolved (and revives ones that are current again), then
 * prunes resolved ones past retention and bounds the total. Pure; returns the same array when nothing changed.
 */
export function reconcileDismissals(dismissals: readonly AttentionDismissal[], current: ReadonlySet<string>, now: number): readonly AttentionDismissal[] {
  const at = new Date(now).toISOString();
  let changed = false;
  const next = dismissals.flatMap(entry => {
    const live = current.has(entry.fingerprint);
    if (live && entry.resolvedAt !== null) { changed = true; return [{ ...entry, resolvedAt: null }]; }
    if (!live && entry.resolvedAt === null) { changed = true; return [{ ...entry, resolvedAt: at }]; }
    if (entry.resolvedAt !== null && now - Date.parse(entry.resolvedAt) > RESOLVED_RETENTION_MS) { changed = true; return []; }
    return [entry];
  });
  const bounded = bound(next);
  return changed || bounded.length !== next.length ? bounded : dismissals;
}

function bound(dismissals: AttentionDismissal[]): AttentionDismissal[] {
  if (dismissals.length <= ATTENTION_STATE_LIMIT) return dismissals;
  // Resolved first, each group oldest first: those are dropped.
  const order = [...dismissals].sort((a, b) => Number(a.resolvedAt === null) - Number(b.resolvedAt === null) || (a.resolvedAt ?? a.dismissedAt).localeCompare(b.resolvedAt ?? b.dismissedAt));
  const drop = new Set(order.slice(0, dismissals.length - ATTENTION_STATE_LIMIT));
  return dismissals.filter(entry => !drop.has(entry));
}

export interface AttentionStateStore {
  /** Stored dismissals; read once, then served from memory. */
  dismissals(): Promise<readonly AttentionDismissal[]>;
  /** Records the operator's dismissal of a current row's ending. */
  dismiss(fingerprint: string, threadId: string, now?: number): Promise<readonly AttentionDismissal[]>;
  /** Applies `reconcileDismissals` against the currently derived fingerprints; writes only on change. */
  reconcile(current: ReadonlySet<string>, now?: number): Promise<readonly AttentionDismissal[]>;
}

export function createAttentionStateStore(kv: Pick<BbPluginApi["storage"]["kv"], "get" | "set">): AttentionStateStore {
  let held: readonly AttentionDismissal[] | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  // Writes are serialized so a reconcile never overwrites a concurrent dismissal.
  function serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = queue.catch(() => undefined).then(operation);
    queue = result;
    return result;
  }
  async function load(): Promise<readonly AttentionDismissal[]> {
    if (held) return held;
    const raw = await kv.get<unknown>(ATTENTION_STATE_KEY);
    // An unreadable record is replaced rather than blocking the card: the cost is re-showing dismissed rows.
    const parsed = raw == null ? null : stateSchema.safeParse(raw);
    held = parsed?.success ? parsed.data.dismissals : [];
    return held;
  }
  async function save(next: readonly AttentionDismissal[]) {
    if (next === held) return next;
    await kv.set(ATTENTION_STATE_KEY, { version: 1, dismissals: [...next] });
    held = next;
    return next;
  }
  return {
    dismissals: () => serial(load),
    dismiss: (fingerprint, threadId, now = Date.now()) => serial(async () => {
      const current = await load();
      const entry: AttentionDismissal = { fingerprint, threadId, dismissedAt: new Date(now).toISOString(), resolvedAt: null };
      return save(bound([...current.filter(item => item.fingerprint !== fingerprint), entry]));
    }),
    reconcile: (current, now = Date.now()) => serial(async () => save(reconcileDismissals(await load(), current, now))),
  };
}
