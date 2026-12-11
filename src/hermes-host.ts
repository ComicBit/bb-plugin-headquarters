import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { promisify } from 'node:util';

import { z } from 'zod';
import { legacyOperatingContractVersion as operatingContractVersion } from './bot-contract.js';
import { botFileBatchLimit, hermesProfileNameSchema } from './host-contract.js';
import { cofounderHostSource } from './cofounder-host.js';
const exec = promisify(execFile);
// Deployment fingerprints travel with the host entry; no repository path is
// needed at runtime. These prove installation, not live lifecycle or permission behavior.
const policyDigests = {
  '__init__.py': '7178f272ecddd48542ca61f24be11a9c76e0b0c4e6a3eadc11095b1e853c3cf0',
  'operating_contract.py': 'b2714af389e552b97ce732ca69ad39ee0e3d221cdcc74511cd7cb69bb283301a',
};
export const hermesDirectorySource = String.raw`
def descriptor(path, protected=False):
    # Walk from filesystem root with directory descriptors. No symlink at ANY component.
    resolved = Path(path)
    parts = resolved.parts
    if not resolved.is_absolute() or '..' in parts or (protected and len(parts) < 2):
        raise ValueError('Expected absolute profile home')
    fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY)
    try:
        for index, part in enumerate(parts[1:], start=1):
            n = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd); fd = n
            if protected:
                s = os.fstat(fd)
                profile_home = index == len(parts) - 1
                sticky_root = not profile_home and s.st_uid == 0 and s.st_mode & stat.S_ISVTX
                if s.st_uid not in ((os.getuid(),) if profile_home else (0, os.getuid())) or (s.st_mode & 0o022 and not sticky_root):
                    raise ValueError('Unsafe bridge profile directory')
        return fd
    except: os.close(fd); raise
`;

// Metadata/config readers only. This subprocess never constructs an agent or opens state.db.
export const hermesHelperSource = String.raw`
import os, sys, json, socket, stat, subprocess, uuid, hashlib
from pathlib import Path
root = Path(sys.argv[1])
sys.path.insert(0, str(root / 'hermes-agent'))
os.environ['HERMES_HOME'] = str(root)
from hermes_cli.profiles import get_profile_dir, profile_exists, _read_config_model
from hermes_constants import set_hermes_home_override, reset_hermes_home_override, PROFILE_ID_RE
request = json.load(sys.stdin)
def source_revision():
    try: return subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=root / 'hermes-agent', text=True, timeout=5, stderr=subprocess.DEVNULL).strip()
    except Exception: return 'unversioned'
def profile(name):
    if name != 'bb_orchestrator' or not profile_exists(name): raise ValueError('Existing bb_orchestrator profile not found')
    path = get_profile_dir(name)
    model, provider = _read_config_model(path)
    return dict(name=name, homePath=str(path), gatewayRunning=None, model=model, provider=provider)
${hermesDirectorySource}
def checked_profile():
    p = profile(request['name'])
    if p['homePath'] != request['homePath']: raise ValueError('Profile identity changed')
    return p
def named_profile(name):
    # Any existing profile, named by Hermes's own id grammar exactly as stored on disk; 'default' is the root home.
    if not isinstance(name, str) or not PROFILE_ID_RE.match(name) or not profile_exists(name): raise ValueError('Existing Hermes profile not found')
    path = get_profile_dir(name)
    model, _ = _read_config_model(path)
    return dict(name=name, homePath=str(path), model=model)
def checked_named_profile():
    p = named_profile(request['profile'])
    if p['homePath'] != request['homePath']: raise ValueError('Profile identity changed')
    return p
def bounded_paths():
    paths = request['relativePaths']
    if not isinstance(paths, list) or not 1 <= len(paths) <= request['batchLimit'] or not all(isinstance(x, str) for x in paths): raise ValueError('Expected a bounded list of memory paths')
    return paths
def file_operation(p, operation, rel):
    parts = rel.split('/')
    if len(parts) < 4 or parts[:2] != ['orchestrator', 'projects'] or any(x in ('', '.', '..') or '\\' in x or '\x00' in x for x in parts):
        raise ValueError('Only files beneath orchestrator/projects/<project>/ are permitted')
    if operation == 'write' and len(request['content'].encode('utf-8')) > 1000000:
        raise ValueError('Memory content exceeds the bounded byte limit')
    fd = descriptor(p['homePath'])
    try:
        for part in parts[:-1]:
            if operation == 'write':
                try: os.mkdir(part, mode=0o700, dir_fd=fd)
                except FileExistsError: pass
            n = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd); fd = n
        if operation == 'read':
            try: f = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
            except FileNotFoundError: return None
            with os.fdopen(f, 'r', encoding='utf-8') as stream:
                s = os.fstat(stream.fileno())
                if not stat.S_ISREG(s.st_mode) or s.st_nlink != 1 or s.st_size > 1000000: raise ValueError('Not a bounded regular memory file')
                return stream.read(1000001)
        try:
            s = os.stat(parts[-1], dir_fd=fd, follow_symlinks=False)
            if not stat.S_ISREG(s.st_mode) or s.st_nlink != 1: raise ValueError('Unsafe memory target')
        except FileNotFoundError: pass
        temp = '.orchestrator-' + uuid.uuid4().hex
        f = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)
        try:
            with os.fdopen(f, 'w', encoding='utf-8') as stream:
                stream.write(request['content']); stream.flush(); os.fsync(stream.fileno())
            os.replace(temp, parts[-1], src_dir_fd=fd, dst_dir_fd=fd)
        finally:
            try: os.unlink(temp, dir_fd=fd)
            except FileNotFoundError: pass
        return None
    except FileNotFoundError:
        if operation == 'read': return None
        raise
    finally: os.close(fd)
def runtime_info():
    p = profile(request['name'])
    scope = set_hermes_home_override(p['homePath'])
    try:
        from hermes_cli.config import load_config_readonly
        from hermes_constants import resolve_reasoning_config
        config = load_config_readonly()
        selection = config.get('plugins') or {}
        enabled = selection.get('enabled') or []
        disabled = selection.get('disabled') or []
        settings = (((selection.get('entries') or {}).get('bb-orchestrator') or {}).get('settings') or {})
        installed = Path(p['homePath']) / 'plugins' / 'bb-orchestrator'
        def matches(name):
            try: return hashlib.sha256((installed / name).read_bytes()).hexdigest() == request['policyDigests'][name]
            except OSError: return False
        matched = matches('__init__.py')
        contract_matched = matches('operating_contract.py')
        policy = bool(matched and 'bb-orchestrator' in enabled and 'bb-orchestrator' not in disabled and settings.get('profileHome') == p['homePath'])
        toolsets = (config.get('platform_toolsets') or {}).get('acp')
        confined = isinstance(toolsets, list) and len(toolsets) == 3 and set(toolsets) == {'no_mcp', 'memory', 'session_search'}
        reasoning = resolve_reasoning_config(config, p.get('model') or '')
        from agent.tool_executor import _resolve_concurrent_tool_timeout, _resolve_sequential_tool_timeout
        from tools.mcp_tool_common import _resolve_tool_timeout
        bounds = [value for value in (_resolve_concurrent_tool_timeout(), _resolve_sequential_tool_timeout(), _resolve_tool_timeout({})) if value is not None and value > 0]
        ready = bool(policy and confined and contract_matched)
        return dict(profile=p, ready=ready, toolPolicyReady=policy, policySourceMatched=matched,
                    operatingContractVersion=request['operatingContractVersion'] if contract_matched else None,
                    operatingContextInstalled=bool(policy and contract_matched),
                    acpToolsetsConfined=confined, sourceRevision=source_revision(), toolTimeoutMs=int(min(bounds) * 1000) if bounds else None,
                    reasoningEffort='none' if reasoning and reasoning.get('enabled') is False else (reasoning or {}).get('effort'),
                    reason=None if ready else 'Selected-profile stock Hermes ACP requires the installed source-matched bb-orchestrator tool policy and operating contract, exact profileHome, and ACP toolsets confined to no_mcp/memory/session_search; configuration is not live integration proof')
    finally: reset_hermes_home_override(scope)
${cofounderHostSource}
op = request['operation']
if op == 'discover':
    result = dict(machineName=socket.gethostname(), sourceRevision=source_revision(), profiles=[profile('bb_orchestrator')] if profile_exists('bb_orchestrator') else [])
elif op == 'prepare':
    if request['name'] != 'bb_orchestrator': raise ValueError('Only the existing bb_orchestrator profile is eligible')
    if not profile_exists(request['name']): raise ValueError('Existing bb_orchestrator profile is missing; profile creation is prohibited')
    result = profile(request['name'])
elif op == 'status': result = runtime_info()
elif op == 'read-many':
    paths = bounded_paths()
    p = checked_profile()
    result = [file_operation(p, 'read', rel) for rel in paths]
elif op == 'write': result = file_operation(checked_profile(), 'write', request['relativePath'])
elif op == 'profile-resolve': result = named_profile(request['profile'])
elif op == 'profile-read-many':
    paths = bounded_paths()
    p = checked_named_profile()
    result = [file_operation(p, 'read', rel) for rel in paths]
elif op == 'profile-write': result = file_operation(checked_named_profile(), 'write', request['relativePath'])
elif op in ('cofounder-verify', 'cofounder-gate'): result = cofounder_bridge()
else: raise ValueError('Unknown metadata operation')
print(json.dumps(result))
`;

/** Operations on any existing Hermes profile, named by `profile`; every other operation is bb_orchestrator-only. */
const profileOperations: Record<string, true> = { 'profile-resolve': true, 'profile-read-many': true, 'profile-write': true, 'cofounder-verify': true, 'cofounder-gate': true };
export async function hermesMetadata<T>(request: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  if (profileOperations[String(request.operation)]) { if (!hermesProfileNameSchema.safeParse(request.profile).success) throw new Error('Invalid Hermes profile name'); }
  else if (request.operation !== 'discover' && request.name !== 'bb_orchestrator') throw new Error('Only the existing bb_orchestrator profile is eligible');
  const root = join(homedir(), '.hermes');
  const sourceRoot = await realpath(join(root, 'hermes-agent'));
  const installKey = createHash('sha256').update(sourceRoot).digest('hex').slice(0, 16);
  const installRoot = join(root, 'installs', installKey);
  const facts = z.object({ packages: z.object({ venv: z.object({ environment: z.string().min(1) }) }) }).parse(JSON.parse(await readFile(join(installRoot, 'facts.json'), 'utf8')));
  const environment = await realpath(facts.packages.venv.environment);
  const generations = await realpath(join(installRoot, 'environments'));
  const descendant = relative(generations, environment);
  if (!isAbsolute(facts.packages.venv.environment) || descendant === '' || descendant.startsWith('..') || isAbsolute(descendant)) throw new Error('Committed Hermes dependency environment is outside its installation');
  await realpath(join(environment, 'pyvenv.cfg'));
  const operation = exec(join(environment, 'bin', 'python'), ['-I', '-c', hermesHelperSource, root], {
    // Each file keeps the single-file output budget; a batch scales it by its path count.
    env: { ...process.env, HERMES_HOME: root, HERMES_DISABLE_LAZY_INSTALLS: '1' }, signal, timeout: 30_000, maxBuffer: 2_000_000 * (Array.isArray(request.relativePaths) ? Math.max(1, request.relativePaths.length) : 1),
  });
  let inputError: Error | undefined;
  operation.child.stdin?.on('error', error => { inputError = error; });
  operation.child.stdin?.end(JSON.stringify({ ...request, policyDigests, operatingContractVersion, batchLimit: botFileBatchLimit }));
  const { stdout } = await operation;
  if (inputError) throw inputError;
  return JSON.parse(stdout) as T;
}
