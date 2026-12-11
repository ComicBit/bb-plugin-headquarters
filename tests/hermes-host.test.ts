import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { botFileBatchLimit } from '../src/host-contract.js';
import { hermesHelperSource } from '../src/hermes-host.js';

const python = spawnSync('python3', ['--version']).status === 0 ? 'python3' : null;

/** A Hermes root whose stub `hermes_cli.profiles` mirrors Hermes's resolution: `default` is the root, named profiles live under profiles/. */
function hermesRoot() {
  // Real path: the helper walks the profile home without following any symlink.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hermes-root-')));
  mkdirSync(join(root, 'hermes-agent', 'hermes_cli'), { recursive: true });
  writeFileSync(join(root, 'hermes-agent', 'hermes_constants.py'), [
    'import re',
    'PROFILE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")',
    'def set_hermes_home_override(path): return None',
    'def reset_hermes_home_override(scope): pass',
  ].join('\n'));
  writeFileSync(join(root, 'hermes-agent', 'hermes_cli', '__init__.py'), '');
  writeFileSync(join(root, 'hermes-agent', 'hermes_cli', 'profiles.py'), [
    'import os',
    'from pathlib import Path',
    'from hermes_constants import PROFILE_ID_RE',
    'def get_profile_dir(name):',
    '    canon = name.strip().lower()',
    '    if canon == "default": return Path(os.environ["HERMES_HOME"])',
    '    if not PROFILE_ID_RE.match(canon): raise ValueError("Invalid profile name")',
    '    return Path(os.environ["HERMES_HOME"]) / "profiles" / canon',
    'def profile_exists(name):',
    '    try: path = get_profile_dir(name)',
    '    except ValueError: return False',
    '    return name.strip().lower() == "default" or path.is_dir()',
    'def _read_config_model(path): return ("stub-model", "stub-provider")',
  ].join('\n'));
  mkdirSync(join(root, 'profiles', 'rocky'), { recursive: true });
  return root;
}

function run(root: string, request: Record<string, unknown>): { result: unknown; error: string | null } {
  const child = spawnSync(python!, ['-I', '-c', hermesHelperSource, root], { input: JSON.stringify({ batchLimit: botFileBatchLimit, ...request }), env: { ...process.env, HERMES_HOME: root }, encoding: 'utf8' });
  return child.status === 0 ? { result: JSON.parse(child.stdout), error: null } : { result: null, error: child.stderr };
}

test('profile operations resolve any existing Hermes profile, including default as the root home', { skip: !python }, t => {
  const root = hermesRoot(); t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(run(root, { operation: 'profile-resolve', profile: 'rocky' }).result, { name: 'rocky', homePath: join(root, 'profiles', 'rocky'), model: 'stub-model' });
  assert.deepEqual(run(root, { operation: 'profile-resolve', profile: 'default' }).result, { name: 'default', homePath: root, model: 'stub-model' });
});

test('profile operations reject invalid and nonexistent profiles', { skip: !python }, t => {
  const root = hermesRoot(); t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const profile of ['Rocky', '../rocky', 'ghost', '', 7]) {
    for (const request of [{ operation: 'profile-resolve' }, { operation: 'profile-read-many', homePath: join(root, 'profiles', 'rocky'), relativePaths: ['orchestrator/projects/p/memory.json'] }]) {
      assert.match(run(root, { ...request, profile }).error ?? '', /Existing Hermes profile not found/, `${String(profile)} ${request.operation}`);
    }
  }
});

test('profile file operations require the home Hermes resolves and stay inside orchestrator/projects', { skip: !python }, t => {
  const root = hermesRoot(); t.after(() => rmSync(root, { recursive: true, force: true }));
  const homePath = join(root, 'profiles', 'rocky');
  const relativePath = 'orchestrator/projects/project/memory.json';
  for (const wrongHome of [root, join(root, 'profiles', 'other'), `${homePath}/`]) {
    assert.match(run(root, { operation: 'profile-write', profile: 'rocky', homePath: wrongHome, relativePath, content: 'x' }).error ?? '', /Profile identity changed/);
    assert.match(run(root, { operation: 'profile-read-many', profile: 'rocky', homePath: wrongHome, relativePaths: [relativePath] }).error ?? '', /Profile identity changed/);
  }
  assert.match(run(root, { operation: 'profile-write', profile: 'rocky', homePath, relativePath: 'orchestrator/projects/../escape.json', content: 'x' }).error ?? '', /Only files beneath/);
  assert.deepEqual(run(root, { operation: 'profile-write', profile: 'rocky', homePath, relativePath, content: 'Rocky remembers' }), { result: null, error: null });
  assert.deepEqual(run(root, { operation: 'profile-read-many', profile: 'rocky', homePath, relativePaths: [relativePath, 'orchestrator/projects/project/mapping.json'] }).result, ['Rocky remembers', null]);
});

test('registration operations stay limited to the bb_orchestrator profile', { skip: !python }, t => {
  const root = hermesRoot(); t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.match(run(root, { operation: 'prepare', name: 'rocky' }).error ?? '', /Only the existing bb_orchestrator profile is eligible/);
  assert.match(run(root, { operation: 'read-many', name: 'rocky', homePath: join(root, 'profiles', 'rocky'), relativePaths: ['orchestrator/projects/p/memory.json'] }).error ?? '', /Existing bb_orchestrator profile not found/);
});
