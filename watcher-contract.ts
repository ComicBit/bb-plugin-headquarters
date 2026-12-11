import { z } from 'zod';

/** Watcher evidence is bounded, untrusted context; it never authorizes a native interaction or reply. */
export const watcherSignalSchema = z.object({
  signalId: z.string().min(1).max(128),
  sourceThreadId: z.string().min(1).max(128),
  kind: z.enum(['loop', 'active-not-moving', 'stale-pending-interaction', 'stop-no-longer-true']),
  observedAt: z.string().datetime({ offset: true }),
  evidence: z.array(z.object({
    ref: z.string().min(1).max(512),
    text: z.string().min(1).max(2000),
  }).strict()).min(1).max(8),
  fingerprint: z.string().min(1).max(256),
}).strict();
export type WatcherSignal = z.infer<typeof watcherSignalSchema>;

export const sourceStopBindingSchema = z.object({
  sourceThreadId: z.string().min(1),
  projectId: z.string().min(1),
  stopId: z.string().min(1),
  deliveryId: z.string().min(1),
  sourceActivityRevision: z.string().min(1),
}).strict();
export type SourceStopBinding = Readonly<z.infer<typeof sourceStopBindingSchema>>;

export interface CurrentSourceStop extends SourceStopBinding {
  readonly native: Readonly<{
    status: string;
    runtimeStatus: string;
    queuedMessageCount: number;
    latestActivitySeq: number;
    latestActivityAt: number | null;
    latestCompletionSeq: number;
    pendingInteractions: readonly Readonly<{ id: string; kind: string; revision: string }>[];
  }>;
}
