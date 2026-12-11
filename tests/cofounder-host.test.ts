import assert from 'node:assert/strict';
import test from 'node:test';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { chmod, link, mkdtemp, mkdir, writeFile, rm, rename, symlink, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { cofounderHostSource } from '../src/cofounder-host.js';
import { hermesDirectorySource } from '../src/hermes-host.js';
// Native Hermes verification can pin its published interpreter without Apple's toolchain.
const hermesPython = process.env.HQ_TEST_PYTHON ?? 'python3';
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(Reflect.get(value, key))).join(',') + '}';
  return JSON.stringify(value);
}
const profile = 'review_bot', botKey = `host:${profile}`;
function bridgeProgram(home: string): string {
  return `import os,sys,json,stat,hashlib,subprocess
from pathlib import Path
request=json.load(sys.stdin)
def checked_named_profile():
    if request['profile'] != '${profile}' or request['homePath'] != ${JSON.stringify(home)}:
        raise ValueError('Profile identity changed')
    return {'name': '${profile}', 'homePath': ${JSON.stringify(home)}}
${hermesDirectorySource}
${cofounderHostSource}
print(json.dumps(cofounder_bridge()))`;
}
test('native bridge verifies real HMAC and rejects tampering, stale envelope, wrong binding and aliased key', async t => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'hq-cofounder-wire-')); t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, 'internal'), { mode: 0o700 });
  const key = randomBytes(32), keyPath = join(home, 'internal', 'cofounder-bridge.key');
  await writeFile(keyPath, key, { mode: 0o600 });
  const now = Date.now();
  const unsigned = { version: 1, op: 'event.deliver', botKey, requestId: randomUUID(), issuedAt: now, expiresAt: now + 10000, body: { text: 'Operator says: café', generation: 1 } };
  function sign(value: typeof unsigned) { return { ...value, mac: createHmac('sha256', key).update(canonical(value)).digest('hex') }; }
  const envelope = sign(unsigned);
  const source = bridgeProgram(home);
  function execute(value: unknown, homePath = home) { return spawnSync(hermesPython, ['-I', '-c', source], { input: JSON.stringify({ operation: 'cofounder-verify', profile, homePath, botKey, expectedOp: 'event.deliver', envelope: value }), encoding: 'utf8' }); }
  const accepted = execute(envelope); assert.equal(accepted.status, 0, accepted.stderr); assert.deepEqual(JSON.parse(accepted.stdout), envelope);
  for (const changed of [{ ...envelope, body: { ...unsigned.body, text: 'Forged operator answer' } }, { ...envelope, mac: '0'.repeat(64) }, sign({ ...unsigned, issuedAt: now - 5000, expiresAt: now - 1 }), { ...envelope, extra: true }]) assert.notEqual(execute(changed).status, 0);
  assert.notEqual(execute(sign({ ...unsigned, botKey: `other:${profile}` })).status, 0, 'a valid MAC cannot authorize a different bot');
  assert.notEqual(execute(envelope, join(home, 'other')).status, 0, 'the request cannot select a different profile home');
  const original = join(home, 'original-key'); await writeFile(original, key, { mode: 0o600 }); await rm(keyPath); await symlink(original, keyPath);
  assert.notEqual(execute(envelope).status, 0);
});

test('native gate authenticates exact scope through only the fixed, protected profile helper in isolated Python', async t => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'hq-cofounder-scope-')); t.after(() => rm(home, { recursive: true, force: true }));
  const internal = join(home, 'internal');
  await mkdir(internal, { mode: 0o700 });
  await writeFile(join(internal, 'cofounder-bridge.key'), randomBytes(32), { mode: 0o600 });
  const helperPath = join(internal, 'cofounder-gate.py'), otherPath = join(home, 'other.py');
  const mutationPath = join(home, 'mutation.json');
  const scope = { sourceThreadId: 'thr_fixture-source', caseKey: 'case:thr_fixture-source', generation: 1, decisionId: 'R-fixture', class: 'answer-from-sources' };
  const responder = String.raw`
import hashlib, hmac, json, os, sys
from pathlib import Path

def main(args, *, home):
    assert args == ['gate'] and sys.flags.isolated and Path(os.environ['HERMES_HOME']) == home
    key = (home / 'internal' / 'cofounder-bridge.key').read_bytes()
    def mac(value):
        return hmac.new(key, json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode(), hashlib.sha256).hexdigest()
    challenge = json.load(sys.stdin)
    assert challenge.pop('mac') == mac(challenge)
    assert challenge['op'] == 'gate.challenge'
    body = dict(challenge=challenge['body']['challenge'], policy={}, scope=challenge['body']['scope'])
    mutation = json.loads((home / 'mutation.json').read_text())
    if mutation.get('missing'): del body['scope']
    elif mutation.get('extra'): body['extra'] = True
    else: body['scope'].update(mutation)
    result = dict(challenge, op='gate.response', body=body)
    result['mac'] = mac(result)
    print(json.dumps(result))
`;
  const source = bridgeProgram(home);
  function execute() {
    return spawnSync(hermesPython, ['-I', '-c', source], {
      input: JSON.stringify({ operation: 'cofounder-gate', profile, homePath: home, botKey, policyRevision: 1, scope, helperPath: otherPath }), encoding: 'utf8',
    });
  }
  await writeFile(otherPath, responder, { mode: 0o600 });
  await writeFile(mutationPath, '{}', { mode: 0o600 });
  assert.notEqual(execute().status, 0, 'a request cannot nominate a helper when the fixed helper is missing');
  await symlink(otherPath, helperPath);
  assert.notEqual(execute().status, 0, 'the fixed helper cannot be a symlink');
  await rm(helperPath); await link(otherPath, helperPath);
  assert.notEqual(execute().status, 0, 'the fixed helper cannot be a hard link');
  await rm(helperPath); await rename(otherPath, helperPath); await chmod(helperPath, 0o660);
  assert.notEqual(execute().status, 0, 'the fixed helper cannot be group-writable');
  await chmod(helperPath, 0o600); await chmod(home, 0o770);
  assert.notEqual(execute().status, 0, 'the profile home cannot be group-writable');
  await chmod(home, 0o700);
  const accepted = execute(); assert.equal(accepted.status, 0, accepted.stderr);
  assert.deepEqual(JSON.parse(accepted.stdout).body.scope, scope);
  for (const mutation of [
    { missing: true }, { extra: true },
    { sourceThreadId: 'thr_other', caseKey: 'case:thr_other' },
    { caseKey: 'case:thr_other' }, { generation: 2 }, { decisionId: 'R-other' }, { class: 'undo' },
  ]) {
    await writeFile(mutationPath, JSON.stringify(mutation));
    assert.notEqual(execute().status, 0, JSON.stringify(mutation));
  }
});

