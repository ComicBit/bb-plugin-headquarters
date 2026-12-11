import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, link, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { bindingSchema, type HostBotBinding } from './host-contract.js';

function filename(threadId: string): string { return createHash('sha256').update(threadId).digest('hex') + '.json'; }
export async function readBinding(directory: string, threadId: string): Promise<HostBotBinding> {
  const file = await open(join(directory, filename(threadId)), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16_384) throw new Error('Unsafe Headquarters binding');
    const binding = bindingSchema.parse(JSON.parse(await file.readFile('utf8')));
    if (binding.threadId !== threadId) throw new Error('Headquarters binding identity mismatch');
    return binding;
  } finally { await file.close(); }
}
export async function writeBinding(dataDir: string, input: HostBotBinding): Promise<string> {
  const binding = bindingSchema.parse(input);
  const directory = resolve(dataDir, 'bot-bindings');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    const existing = await readBinding(directory, binding.threadId);
    if (JSON.stringify(existing) !== JSON.stringify(binding)) throw new Error('Cannot reassign a registered bot conversation');
    return directory;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const temp = join(directory, '.binding-' + randomUUID());
  const file = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await file.writeFile(JSON.stringify(binding)); await file.sync();
  } finally { await file.close(); }
  try {
    try { await link(temp, join(directory, filename(binding.threadId))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const existing = await readBinding(directory, binding.threadId);
      if (JSON.stringify(existing) !== JSON.stringify(binding)) throw new Error('Cannot reassign a registered bot conversation');
    }
  } finally { await unlink(temp).catch(() => {}); }
  return directory;
}
