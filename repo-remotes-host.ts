import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { ExperimentalHostRpcContext } from '@get-bb/plugin-sdk';
import type { CheckoutRemoteRead } from './host-contract.js';

const GIT_TIMEOUT_MS = 3_000;
const PATH_CONCURRENCY = 8;

type GitResult = { ok: true; stdout: string } | { ok: false; message: string; code: string | number | null };
function git(path: string, args: string[], signal: AbortSignal): Promise<GitResult> {
  const { promise, resolve } = Promise.withResolvers<GitResult>();
  execFile('git', ['-C', path, ...args], { timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024, signal, env: { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' } }, (error, stdout, stderr) => {
    resolve(error ? { ok: false, message: (String(stderr).trim() || error.message).slice(0, 300), code: error.code ?? null } : { ok: true, stdout: String(stdout) });
  });
  return promise;
}
/** Origin fetch URL, else the first remote; a valid directory explicitly reported as non-Git has no remote. Other failures stay unavailable. */
async function readOne(path: string, signal: AbortSignal): Promise<CheckoutRemoteRead> {
  const failed = (error: string): CheckoutRemoteRead => ({ path, url: null, remoteName: null, error });
  if (!isAbsolute(path)) return failed('Checkout path is not absolute');
  try {
    if (!(await stat(path)).isDirectory()) return failed('Checkout path is not a directory');
  } catch (cause) {
    return failed((cause as NodeJS.ErrnoException).code === 'ENOENT' ? 'Checkout path does not exist' : String(cause));
  }
  const origin = await git(path, ['remote', 'get-url', 'origin'], signal);
  if (origin.ok) return { path, url: origin.stdout.trim() || null, remoteName: 'origin', error: null };
  const names = await git(path, ['remote'], signal);
  if (!names.ok) {
    if (names.code === 128 && names.message === 'fatal: not a git repository (or any of the parent directories): .git') {
      return { path, url: null, remoteName: null, error: null };
    }
    return failed(names.message);
  }
  const first = names.stdout.split('\n').map(name => name.trim()).find(Boolean);
  if (!first) return { path, url: null, remoteName: null, error: null };
  const url = await git(path, ['remote', 'get-url', first], signal);
  return url.ok ? { path, url: url.stdout.trim() || null, remoteName: first, error: null } : failed(url.message);
}

/** Executed only inside the enrolled host worker. Read-only git queries; one bad path never fails the batch. */
export async function readCheckoutRemotes(input: { paths: string[] }, context: Pick<ExperimentalHostRpcContext, 'signal'>): Promise<{ remotes: CheckoutRemoteRead[] }> {
  const remotes: CheckoutRemoteRead[] = new Array(input.paths.length);
  let next = 0;
  const worker = async () => {
    while (next < input.paths.length) {
      const index = next++;
      context.signal.throwIfAborted();
      remotes[index] = await readOne(input.paths[index]!, context.signal);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PATH_CONCURRENCY, input.paths.length) }, worker));
  return { remotes };
}
