import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { posix, win32 } from 'node:path';
import { z } from 'zod';
import { projectCheckouts } from './knowledge-contract.js';

export const projectFileReadSchema = z.object({
  projectId: z.string().min(1),
  hostId: z.string().min(1),
  checkoutPath: z.string().min(1),
  relativePath: z.enum(['README.md', 'AGENTS.md', 'HANDOFF.md', 'STATUS.md', 'PLAN.md', 'IMPLEMENTATION_PLAN.md', 'package.json',
    'docs/README.md', 'docs/STATUS.md', 'docs/PLAN.md', 'docs/IMPLEMENTATION_PLAN.md']),
}).strict();
export type ProjectFileReadInput = z.infer<typeof projectFileReadSchema>;
export const PROJECT_FILE_CHARACTER_LIMIT = 64_000;
export interface ProjectFileReadResult extends ProjectFileReadInput {
  path: string;
  observedAt: string;
  status: 'available' | 'missing' | 'unavailable';
  content: string | null;
  reason: string | null;
  totalCharacters: number | null;
  omittedCharacters: number | null;
  truncated: boolean;
  sha256: string | null;
}
export interface ProjectFileReader {
  read(input: ProjectFileReadInput, options: { signal: AbortSignal }): Promise<ProjectFileReadResult>;
}
type FileSdk = Pick<BbPluginApi['sdk'], 'projects' | 'files'>;

/** Only BB's current host/path membership grants a read; no local filesystem or shell fallback. */
export function createProjectFileReader(bb: { sdk: FileSdk }): ProjectFileReader {
  return { async read(rawInput, { signal }) {
    const input = projectFileReadSchema.parse(rawInput);
    signal.throwIfAborted();
    const project = await bb.sdk.projects.get({ projectId: input.projectId, signal });
    if (project.id !== input.projectId || !projectCheckouts(project).some(checkout => checkout.hostId === input.hostId && checkout.path === input.checkoutPath)) {
      throw new Error('The host and checkout path are not a current source of the selected BB project.');
    }
    // Interpret the source host's path syntax, never this plugin process's cwd or HOME.
    const paths = posix.isAbsolute(input.checkoutPath) ? posix : win32;
    if (!paths.isAbsolute(input.checkoutPath) || input.checkoutPath.includes('\0')) throw new Error('The project checkout must have an absolute host path.');
    const path = paths.join(input.checkoutPath, input.relativePath);
    const relative = paths.relative(input.checkoutPath, path);
    if (relative !== paths.normalize(input.relativePath)) throw new Error('Project documentation must remain inside its checkout root.');
    const provenance = { ...input, path, observedAt: new Date().toISOString() };
    const unavailable = (status: 'missing' | 'unavailable', reason: string): ProjectFileReadResult => ({ ...provenance, status, content: null, reason, totalCharacters: null, omittedCharacters: null, truncated: false, sha256: null });
    let file: Awaited<ReturnType<FileSdk['files']['read']>>;
    try {
      signal.throwIfAborted();
      file = await bb.sdk.files.read({ hostId: input.hostId, path, rootPath: input.checkoutPath, signal });
    } catch (cause) {
      signal.throwIfAborted();
      const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : null;
      const message = cause instanceof Error ? cause.message : '';
      const missing = code === 'ENOENT' || code === 'FILE_NOT_FOUND' || /\bENOENT\b|\bno such file\b|\bfile not found\b/i.test(message);
      return unavailable(missing ? 'missing' : 'unavailable', missing ? 'The requested documentation file does not exist in this checkout.' : 'The source host could not read the requested documentation file.');
    }
    signal.throwIfAborted();
    if (file.path !== path) throw new Error('The source host returned a different project file path.');
    if (file.contentEncoding !== 'utf8') return unavailable('unavailable', 'The requested documentation file is not UTF-8 text.');
    const content = file.content.slice(0, PROJECT_FILE_CHARACTER_LIMIT);
    const omittedCharacters = file.content.length - content.length;
    return { ...provenance, status: 'available', content, reason: null, totalCharacters: file.content.length, omittedCharacters, truncated: omittedCharacters > 0, sha256: file.sha256 };
  } };
}
