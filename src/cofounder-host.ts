// The isolated child executes only the already-checked helper descriptor. Neither
// the request nor Python's import path can select a helper.
const cofounderGateSource = String.raw`
import os, sys
from pathlib import Path

home = Path(os.environ['HERMES_HOME'])
source = str(home / 'internal' / 'cofounder-gate.py')
with os.fdopen(int(sys.argv[1]), 'rb') as stream:
    code = compile(stream.read(), source, 'exec')
namespace = {'__name__': 'cofounder_gate', '__file__': source}
exec(code, namespace)
raise SystemExit(namespace['main'](['gate'], home=home))
`;

// Executed only inside the installation-pinned Hermes Python interpreter by hermesMetadata.
// Secret bytes stay on the selected host, never in argv or the environment.
export const cofounderHostSource = String.raw`
def cofounder_bridge():
    p = checked_named_profile()
    fd = descriptor(p['homePath'], protected=True)
    try: directory = os.open('internal', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
    finally: os.close(fd)
    try:
        s = os.fstat(directory)
        if s.st_uid != os.getuid() or stat.S_IMODE(s.st_mode) != 0o700: raise ValueError('Unsafe bridge directory')
        return authenticated_bridge(p['homePath'], directory)
    finally: os.close(directory)

def bridge_regular_file(directory, name):
    f = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    try:
        s = os.fstat(f)
        if not stat.S_ISREG(s.st_mode) or s.st_nlink != 1 or s.st_uid != os.getuid() or s.st_mode & 0o022:
            raise ValueError('Unsafe bridge file')
        return os.fdopen(f, 'rb'), s
    except: os.close(f); raise

def authenticated_bridge(home, directory):
    import hmac, time, uuid
    stream, s = bridge_regular_file(directory, 'cofounder-bridge.key')
    with stream:
        if stat.S_IMODE(s.st_mode) != 0o600 or s.st_size != 32: raise ValueError('Unsafe bridge key')
        key = stream.read(33)
        if len(key) != 32: raise ValueError('Invalid bridge key')
    def canonical(value):
        def valid(v):
            if isinstance(v, float): raise ValueError('Floats forbidden')
            if isinstance(v, dict):
                for x in v.values(): valid(x)
            elif isinstance(v, list):
                for x in v: valid(x)
        valid(value)
        return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False, allow_nan=False).encode('utf-8')
    def mac(value): return hmac.new(key, canonical(value), hashlib.sha256).hexdigest()
    def verify(e):
        if not isinstance(e, dict) or set(e) != {'version','op','botKey','requestId','issuedAt','expiresAt','body','mac'}: raise ValueError('Invalid bridge envelope')
        if e['version'] != 1 or e['botKey'] != request['botKey'] or e['op'] != request['expectedOp']: raise ValueError('Bridge identity mismatch')
        uuid.UUID(e['requestId'])
        now = int(time.time()*1000)
        if any(type(e[k]) != int for k in ('issuedAt','expiresAt')) or not 1 <= e['expiresAt']-e['issuedAt'] <= 10000 or e['issuedAt'] > now+1000 or e['expiresAt'] < now: raise ValueError('Expired bridge envelope')
        if len(canonical(e['body'])) > 32768 or len(canonical(e)) > 40000: raise ValueError('Bridge envelope too large')
        unsigned = {k:v for k,v in e.items() if k != 'mac'}
        if not isinstance(e['mac'], str) or not hmac.compare_digest(mac(unsigned), e['mac']): raise ValueError('Invalid bridge authentication')
        return e
    if request['operation'] == 'cofounder-verify': return verify(request['envelope'])
    now = int(time.time()*1000)
    challenge = str(uuid.uuid4())
    envelope = dict(version=1,op='gate.challenge',botKey=request['botKey'],requestId=str(uuid.uuid4()),issuedAt=now,expiresAt=now+10000,body=dict(challenge=challenge,policyRevision=request['policyRevision'],scope=request['scope']))
    envelope['mac'] = mac(envelope)
    # Reuse the installation-pinned interpreter, with no inherited import path.
    helper, _ = bridge_regular_file(directory, 'cofounder-gate.py')
    with helper:
        fd = helper.fileno()
        result = subprocess.run([sys.executable, '-I', '-c', ${JSON.stringify(cofounderGateSource)}, str(fd)], pass_fds=(fd,), input=canonical(envelope), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5, check=True, env={**os.environ, 'HERMES_HOME':home})
    if len(result.stdout) > 40000: raise ValueError('Gate response too large')
    request['expectedOp'] = 'gate.response'
    response = verify(json.loads(result.stdout))
    if (response['requestId'] != envelope['requestId'] or not isinstance(response['body'], dict)
            or set(response['body']) != {'challenge','policy','scope'}
            or response['body'].get('challenge') != challenge
            or canonical(response['body'].get('scope')) != canonical(request['scope'])):
        raise ValueError('Gate challenge or execution scope mismatch')
    return response
`;
