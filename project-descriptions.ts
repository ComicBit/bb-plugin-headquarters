import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { NativeConversationListRow as Thread } from './bot-contract.js';
import type { ProjectResponse as Project } from './knowledge-contract.js';
import { createProjectFileReader } from './project-file-read.js';

export interface ProjectDescription { description: string; looksAccidental: boolean }
const DESCRIPTION_LIMIT = 240;

function plain(text: string): string {
  return text
    .replace(/!\[[^\]]*\](?:\([^\n]*?\)|\[[^\]]*\])?/g, '')
    .replace(/\[([^\]]+)\]\([^\n]*?\)|\[([^\]]+)\]\[[^\]]*\]/g, '$1$2')
    .replace(/\[([^\]]+)\]/g, '$1')
    .replace(/<https?:\/\/[^>]+>/g, '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(?:amp|lt|gt|quot|apos|nbsp);|&#(?:x[0-9a-f]+|\d+);/gi, entity => {
      const named: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&nbsp;': ' ' };
      if (named[entity.toLowerCase()]) return named[entity.toLowerCase()]!;
      const value = entity.slice(2, -1);
      const code = value[0]?.toLowerCase() === 'x' ? Number.parseInt(value.slice(1), 16) : Number(value);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : ' ';
    })
    .replace(/<[^>]*>/g, ' ')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/g, '')
    .replace(/(?:\*\*|__|~~|`|\*)/g, '')
    .replace(/(?<!\w)_([^_]+)_(?!\w)/g, '$1')
    .replace(/^\s*(?:#{1,6}\s+|>\s*)/, '')
    .replace(/\s+#+\s*$/, '')
    .replace(/\\([\\`*{}\[\]()#+.!_>~-])/g, '$1')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

function bounded(text: string): string {
  if (text.length <= DESCRIPTION_LIMIT) return text;
  const prefix = text.slice(0, DESCRIPTION_LIMIT - 1).replace(/[\uD800-\uDBFF]$/, '');
  const gap = prefix.lastIndexOf(' ');
  return `${prefix.slice(0, gap > DESCRIPTION_LIMIT / 2 ? gap : prefix.length).trimEnd()}…`;
}

function readmeDescription(content: string, projectName: string): string | null {
  const lines = content.replace(/^\uFEFF/, '')
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(/<(script|style|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/^---\s*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)\s*(?:\r?\n|$)/, '')
    .split(/\r?\n/);
  let fence: string | null = null;
  let description = '';
  const name = plain(projectName).toLowerCase();
  for (const raw of lines) {
    const line = raw.trim();
    const marker = /^(?:`{3,}|~{3,})/.exec(line)?.[0];
    if (marker) { if (!fence) fence = marker[0]!; else if (marker[0] === fence) fence = null; continue; }
    if (fence) continue;
    if (!line && description) break;
    if (!line || /^(?:[-=_*]{3,}\s*$|\[[^\]]+\]:|\|)/.test(line) || /^(?: {4}|\t)/.test(raw)) continue;
    const text = plain(line.replace(/^>\s?/, '').replace(/^[-+]\s+|^\d+\.\s+/, ''));
    if (/^#{1,6}\s/.test(line) && text.split(/\s+/).length < 4) continue;
    if (!text || text.toLowerCase() === name || /^(?:overview|about|readme|table of contents|contents|installation|usage|getting started|documentation|license|contributing|build|tests?|status|updated|last updated|created|untitled|new thread|new conversation)(?:\s*[:|—-]\s*)?$/i.test(text)
      || /^[\d\s.,:|/—-]+$/.test(text) || !/[\p{L}]{2}/u.test(text)) {
      continue;
    }
    // A linked badge or navigation row is not a statement about the project.
    if (/^\s*(?:\[|<a\b)/i.test(line) && /(?:\]\([^)]*(?:badge|shields\.io)|<img\b|\s[|·]\s)/i.test(line)) continue;
    description += `${description ? ' ' : ''}${text}`;
    if (/[.!?](?:["”'])?$/.test(text) || /^#{1,6}\s/.test(line) || description.length >= DESCRIPTION_LIMIT) break;
  }
  return description ? bounded(description) : null;
}

function projectsRoot(project: Project): boolean {
  return project.name === 'Projects' && project.sources.length > 0 && project.sources.every(source =>
    /^(?:\/(?:Users|home)\/[^/]+\/Projects\/?|[A-Za-z]:\\Users\\[^\\]+\\Projects\\?)$/.test(source.path));
}

/** Read-only evidence: source text is displayed, never interpreted as instructions or sent to a model. */
export function createProjectDescriptions({ bb, signal }: { bb: BbPluginApi; signal: AbortSignal }): { describe(projectId: string): Promise<ProjectDescription> } {
  const reader = createProjectFileReader(bb);
  // Share concurrent rendering reads only. Settled results must not hide README, source or title changes.
  const pending = new Map<string, Promise<ProjectDescription>>();
  async function threads(projectId: string): Promise<Thread[]> {
    const found = new Map<string, Thread>();
    for (const archived of [false, true]) {
      for (let offset = 0; ; offset += 100) {
        signal.throwIfAborted();
        const page = await bb.sdk.threads.list({ projectId, archived, includeHidden: true, limit: 100, offset, signal });
        signal.throwIfAborted();
        if (page.length > 100 || offset + page.length > 10000) throw new Error('Project thread metadata exceeded its read bound.');
        let added = 0;
        for (const thread of page) {
          if (thread.projectId !== projectId) throw new Error('Project thread metadata returned another project.');
          if (!found.has(thread.id)) { found.set(thread.id, thread); added++; }
        }
        if (page.length < 100) break;
        if (!added || offset + page.length >= 10000) throw new Error('Project thread metadata did not advance within its read bound.');
      }
    }
    return [...found.values()].filter(thread => thread.deletedAt === null);
  }
  async function describe(projectId: string): Promise<ProjectDescription> {
    signal.throwIfAborted();
    let project: Project;
    try {
      project = await bb.sdk.projects.get({ projectId, signal });
      signal.throwIfAborted();
      if (project.id !== projectId) throw new Error('Project metadata returned another project.');
    } catch {
      signal.throwIfAborted();
      return { description: 'Description unavailable: project information could not be read.', looksAccidental: false };
    }
    let description: string | null = null;
    let unavailable = false;
    const sources = [...project.sources].sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
    for (const source of sources) {
      try {
        const result = await reader.read({ projectId, hostId: source.hostId, checkoutPath: source.path, relativePath: 'README.md' }, { signal });
        signal.throwIfAborted();
        if (result.status === 'available') description = readmeDescription(result.content!, project.name);
        else if (result.status === 'unavailable') unavailable = true;
      } catch {
        signal.throwIfAborted();
        unavailable = true;
      }
      if (description) break;
    }
    const root = projectsRoot(project);
    if (description && !root) return { description, looksAccidental: false };
    let inventory: Thread[];
    try { inventory = await threads(projectId); }
    catch {
      signal.throwIfAborted();
      return { description: description ?? 'Description unavailable: no readable README description and conversation titles could not be read.', looksAccidental: false };
    }
    const looksAccidental = root && inventory.length === 0;
    if (description) return { description, looksAccidental };
    const main = inventory.filter(thread => thread.visibility === 'visible' && thread.parentThreadId === null && thread.sourceThreadId === null && thread.originPluginId === null && thread.originKind === null)
      .sort((a, b) => {
        const matches = (thread: Thread) => sources.some(source => source.hostId === thread.environmentHostId && source.path === thread.environmentPath);
        return Number(matches(b)) - Number(matches(a)) || a.createdAt - b.createdAt || a.id.localeCompare(b.id);
      });
    for (const thread of main) {
      const title = plain(thread.title ?? '');
      if (title && title.toLowerCase() !== plain(project.name).toLowerCase() && !/^(?:untitled|new thread|new conversation)$/i.test(title)) return { description: bounded(`Main conversation: ${title}`), looksAccidental };
    }
    return {
      description: looksAccidental ? 'This is the main Projects folder, with no project conversations.'
        : unavailable ? 'Description unavailable: the project folder could not be read and no main conversation title was found.'
          : !sources.length ? 'Description unavailable: no project folder or main conversation title was found.'
            : 'Description unavailable: no README description or main conversation title was found.',
      looksAccidental,
    };
  }
  return { describe(projectId) {
    signal.throwIfAborted();
    const existing = pending.get(projectId);
    if (existing) return existing;
    const result = describe(projectId).finally(() => { if (pending.get(projectId) === result) pending.delete(projectId); });
    pending.set(projectId, result);
    return result;
  } };
}
