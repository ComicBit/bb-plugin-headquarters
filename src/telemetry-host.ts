import { cpus, freemem, homedir, platform, totalmem } from 'node:os';
import { statfs } from 'node:fs/promises';
import type { ExperimentalHostRpcContext } from '@get-bb/plugin-sdk';
import type { MachineMetrics, Observation } from './telemetry-contract.js';

/** Executed only inside the enrolled host worker, never in the server process. */
export async function readMachineMetrics(_input: Record<string, never>, context: ExperimentalHostRpcContext): Promise<MachineMetrics> {
  const observedAt = new Date().toISOString();
  const metric = (source: string, data: number | null, reason: string | null = null): Observation<number> => ({ data, freshness: { source, status: data === null ? 'unavailable' : 'available', attemptedAt: observedAt, lastSuccessfulAt: data === null ? null : observedAt, reason } });
  const before = cpus();
  await new Promise<void>((resolve, reject) => {
    if (context.signal.aborted) { reject(context.signal.reason); return; }
    const abort = () => { clearTimeout(timer); reject(context.signal.reason); };
    const timer = setTimeout(() => { context.signal.removeEventListener('abort', abort); resolve(); }, 250);
    context.signal.addEventListener('abort', abort, { once: true });
  });
  const after = cpus();
  let idle = 0; let total = 0;
  if (before.length === after.length) for (let index = 0; index < before.length; index++) {
    const previous = before[index]!.times; const current = after[index]!.times;
    idle += current.idle - previous.idle;
    for (const key of ['user', 'nice', 'sys', 'idle', 'irq'] as const) total += current[key] - previous[key];
  }
  const storagePath = homedir();
  let storage: MachineMetrics['storage'];
  try {
    const stats = await statfs(storagePath, { bigint: true });
    const totalBytes = Number(stats.blocks * stats.bsize); const availableBytes = Number(stats.bavail * stats.bsize);
    storage = { path: storagePath, totalBytes: metric('host statfs: home filesystem', Number.isSafeInteger(totalBytes) ? totalBytes : null, Number.isSafeInteger(totalBytes) ? null : 'Filesystem size exceeds exact numeric representation'), availableBytes: metric('host statfs: home filesystem', Number.isSafeInteger(availableBytes) ? availableBytes : null, Number.isSafeInteger(availableBytes) ? null : 'Filesystem availability exceeds exact numeric representation') };
  } catch (error) {
    storage = { path: storagePath, totalBytes: metric('host statfs: home filesystem', null, String(error)), availableBytes: metric('host statfs: home filesystem', null, String(error)) };
  }
  const memoryTotal = totalmem();
  return { observedAt: new Date().toISOString(), platform: platform(), cpuCount: metric('host os.cpus: logical processors', after.length || null, after.length ? null : 'OS did not expose processor inventory'), cpuUtilizationPercent: metric('host os.cpus: 250ms utilization sample', total > 0 ? Math.max(0, Math.min(100, 100 * (1 - idle / total))) : null, total > 0 ? null : 'OS did not expose a usable CPU sample'), ramTotalBytes: metric('host os.totalmem', memoryTotal > 0 ? memoryTotal : null, memoryTotal > 0 ? null : 'OS did not expose total RAM'), ramAvailableBytes: metric('host os.freemem: free RAM, excludes reclaimable cache', memoryTotal > 0 ? freemem() : null, memoryTotal > 0 ? null : 'OS did not expose RAM counters'), storage };
}
