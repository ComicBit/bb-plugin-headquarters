"""Selected-profile ACP authority and role for stock `hermes --profile bb_orchestrator acp`."""
import json
import stat
import threading
from collections import OrderedDict
from pathlib import Path

_PROFILE = 'bb_orchestrator'
_ALLOWED_TOOL_NAMES = frozenset('orchestrator_' + suffix for suffix in (
    'index', 'threads', 'progress', 'work', 'propose_scope', 'confirm_scope', 'curate', 'remember',
    'draft_plan', 'publish_plan', 'proposals', 'read_thread'))
_ONBOARDING_TOOL_NAMES = frozenset('orchestrator_' + suffix for suffix in ('index', 'threads', 'progress', 'work', 'proposals'))
_NATIVE_TOOL_NAMES = frozenset(('memory', 'session_search'))
_ONBOARDING_MARKER = '<bb-orchestrator-onboarding '
_ONBOARDING_ERROR = 'Read-only onboarding permits only the live index and necessary thread metadata/progress/work/proposal reads'
_MAX_TRACKED_TURNS = 256
_MEMORY_KEYS = frozenset(('action', 'target', 'content', 'old_text', 'new_text', 'operations'))
_MEMORY_OPERATION_KEYS = frozenset(('action', 'content', 'old_text', 'new_text'))


class PolicyDenied(RuntimeError):
    """A tool call falls outside the selected-profile ACP authority."""


def _execution_identity():
    # Framework context is inherited by tool workers; model args cannot select it.
    from agent.relay_runtime import current_turn
    from hermes_constants import get_hermes_home
    return current_turn(), Path(get_hermes_home()).resolve()


class _OnboardingTurns:
    """Bounded per-turn record of whether the inbound user message is read-only onboarding.

    Keyed by the Relay turn id: ``pre_llm_call`` receives ``turn_id`` and the tool
    middleware sees the same value as ``current_turn().turn_id``. Session ids are
    not used because preflight compaction may rotate ``agent.session_id`` (what the
    hook receives) after the lease captured the pre-rotation id.
    """

    def __init__(self):
        self._lock = threading.Lock()
        self._turns = OrderedDict()

    def record(self, turn_id, user_message):
        if not isinstance(turn_id, str) or not turn_id:
            return
        flagged = _ONBOARDING_MARKER in _message_text(user_message)
        with self._lock:
            self._turns.pop(turn_id, None)
            self._turns[turn_id] = flagged
            while len(self._turns) > _MAX_TRACKED_TURNS:
                self._turns.popitem(last=False)

    def flagged(self, turn_id):
        with self._lock:
            return bool(self._turns.get(turn_id))


def _message_text(message):
    if isinstance(message, str):
        return message
    if isinstance(message, list):
        return '\n'.join(part.get('text', '') for part in message
                         if isinstance(part, dict) and isinstance(part.get('text'), str))
    return ''


def _validate_profile_memory_paths(home):
    """Reject symlink/hardlink indirection out of the selected profile's native memory."""
    directory = home / 'memories'
    for path, directory_required in ((directory, True), (directory / 'MEMORY.md', False), (directory / 'USER.md', False)):
        try:
            info = path.lstat()
        except FileNotFoundError:
            continue
        if (stat.S_ISLNK(info.st_mode) or (directory_required and not stat.S_ISDIR(info.st_mode))
                or (not directory_required and (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1))):
            raise PolicyDenied('Native profile memory must not alias another file or profile')


def _validate_memory(args, home):
    """Grant only selected-profile MEMORY.md/USER.md; no profile, project or path selector."""
    from tools.memory_tool import get_memory_dir
    if args.get('target') not in (None, 'memory', 'user'):
        raise PolicyDenied('Only selected-profile persona/user memory is authorized')
    if any(key not in _MEMORY_KEYS for key in args):
        raise PolicyDenied('Native memory accepts no profile, project or path selector')
    operations = args.get('operations')
    if operations is not None and not isinstance(operations, list):
        raise PolicyDenied('Native memory batch must be a list of operations')
    for operation in operations or []:
        if not isinstance(operation, dict) or any(key not in _MEMORY_OPERATION_KEYS for key in operation):
            raise PolicyDenied('Native memory batch may not select a profile, project or path')
    _validate_profile_memory_paths(home)
    if Path(get_memory_dir()).resolve() != home / 'memories':
        raise PolicyDenied('Native profile memory path mismatch; tool denied')


def _validate_session_search(args):
    """Keep the stock tool on the selected profile's own SessionDB."""
    profile = args.get('profile')
    if profile is not None and (not isinstance(profile, str) or profile.strip() not in ('', _PROFILE)):
        raise PolicyDenied('Cross-profile session_search denied')
    session_id = args.get('session_id')
    if session_id is None:
        return
    if not isinstance(session_id, str):
        raise PolicyDenied('session_search session_id must be a string')
    reference = session_id.strip()
    if reference.startswith('@session:'):
        reference = reference[len('@session:'):]
    if '/' in reference and reference.partition('/')[0] not in ('', _PROFILE):
        raise PolicyDenied('Cross-profile session_search denied')


def register(ctx):
    if ctx.profile_name != _PROFILE:
        return
    configured = ctx.get_config('profileHome', default='')
    expected_home = Path(configured)
    if (not configured or not expected_home.is_absolute()
            or expected_home.name != _PROFILE or expected_home.parent.name != 'profiles'):
        raise ValueError('ACP authority requires the exact existing bb_orchestrator profileHome')
    expected_home = expected_home.resolve()
    from tools.mcp_tool_schema import mcp_prefixed_tool_name
    curated = frozenset(mcp_prefixed_tool_name('bb-bridge', name) for name in _ALLOWED_TOOL_NAMES)
    onboarding_permitted = frozenset(mcp_prefixed_tool_name('bb-bridge', name) for name in _ONBOARDING_TOOL_NAMES)
    permitted_normally = curated | _NATIVE_TOOL_NAMES
    onboarding_turns = _OnboardingTurns()

    def record_turn(turn_id='', user_message=None, **kwargs):
        # Observation only: the marker narrows authority, it never grants any.
        onboarding_turns.record(turn_id, user_message)
        return None

    def policy(tool_name, args, next_call, **kwargs):
        try:
            turn, home = _execution_identity()
            if turn is not None and turn.lease.platform != 'acp':
                if tool_name in curated:
                    return json.dumps({'error': 'Curated BB tools are ACP-only; tool denied'})
                return next_call(args)
            if (turn is None or turn.closed or getattr(turn.lease, 'released', False)
                    or Path(home).resolve() != expected_home
                    or str(turn.lease.profile_key) != str(expected_home)):
                raise PolicyDenied('Orchestrator ACP framework identity unavailable; tool denied')
            onboarding = onboarding_turns.flagged(turn.turn_id)
            permitted = onboarding_permitted if onboarding else permitted_normally
            if tool_name == 'tool_describe':
                names = args.get('names') if isinstance(args, dict) else None
                if (isinstance(names, list) and 0 < len(names) <= len(permitted)
                        and all(isinstance(name, str) and name in permitted for name in names)):
                    return next_call(args)
                raise PolicyDenied('Tool discovery is restricted to currently permitted exact tool names')
            if tool_name not in permitted:
                raise PolicyDenied(_ONBOARDING_ERROR if onboarding else
                                   'Orchestrator ACP permits only curated BB tools and confined profile memory/session_search; tool denied')
            if tool_name in _NATIVE_TOOL_NAMES and not isinstance(args, dict):
                raise PolicyDenied('Native profile tools require object arguments')
            if tool_name == 'memory':
                _validate_memory(args, expected_home)
            elif tool_name == 'session_search':
                _validate_session_search(args)
        except PolicyDenied as denial:
            return json.dumps({'success': False, 'error': str(denial)})
        except Exception:
            # Hermes continues after middleware exceptions; deny explicitly and never
            # echo internal failures that could carry secrets.
            return json.dumps({'success': False, 'error': 'Orchestrator ACP execution policy unavailable; tool denied'})
        return next_call(args)

    ctx.register_middleware('tool_execution', policy)
    ctx.register_hook('pre_llm_call', record_turn)

    from .operating_contract import SECTION_ID, section_for_session
    ctx.register_system_prompt_section(
        SECTION_ID, section_for_session, position='after_memory', max_chars=6000)
