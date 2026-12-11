import importlib.util
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

# Exercise the real installed Hermes naming helper, not a guessed MCP prefix.
sys.path.insert(0, str(Path.home() / '.hermes' / 'hermes-agent'))
from tools.mcp_tool_schema import mcp_prefixed_tool_name

plugin = sys.modules.get('bb_orchestrator_plugin')
if plugin is None:
    spec = importlib.util.spec_from_file_location('bb_orchestrator_plugin', Path(__file__).with_name('__init__.py'),
                                                 submodule_search_locations=[str(Path(__file__).parent)])
    plugin = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = plugin
    spec.loader.exec_module(plugin)

ONBOARDING = 'Prior text\n<bb-orchestrator-onboarding version="2" readonly="true">\nRead the index'


def bridge(suffix):
    return mcp_prefixed_tool_name('bb-bridge', 'orchestrator_' + suffix)


class Context:
    def __init__(self, home, profile='bb_orchestrator'):
        self.profile_name = profile
        self.home = home
        self.policy = None
        self.hooks = {}
        self.prompt_section = None

    def get_config(self, key, default=None):
        return str(self.home) if key == 'profileHome' else default

    def register_middleware(self, kind, callback):
        assert kind == 'tool_execution'
        self.policy = callback

    def register_hook(self, name, callback):
        self.hooks[name] = callback

    def register_system_prompt_section(self, id, content, **kwargs):
        self.prompt_section = (id, content, kwargs)


class AcpPolicyTest(unittest.TestCase):
    def setUp(self):
        root = Path(tempfile.mkdtemp()).resolve()
        self.addCleanup(shutil.rmtree, root, ignore_errors=True)
        self.home = root / 'profiles' / 'bb_orchestrator'
        (self.home / 'memories').mkdir(parents=True)
        self.turn = self.new_turn('turn-1')
        self.context = Context(self.home)
        plugin.register(self.context)

    def new_turn(self, turn_id, platform='acp'):
        lease = SimpleNamespace(platform=platform, profile_key=str(self.home), session_id='acp-session', released=False)
        return SimpleNamespace(lease=lease, turn_id=turn_id, task_id='acp-session', closed=False)

    def inbound(self, text, turn=None):
        turn = turn or self.turn
        return self.context.hooks['pre_llm_call'](
            session_id='hermes-session', task_id='acp-session', turn_id=turn.turn_id, user_message=text,
            conversation_history=[], is_first_turn=False, model='m', platform='acp')

    def invoke(self, name, args=None, turn=None, home=None):
        called = []
        identity = (self.turn if turn is None else turn, self.home if home is None else home)
        with patch.object(plugin, '_execution_identity', return_value=identity):
            result = self.context.policy(tool_name=name, args={} if args is None else args,
                                         next_call=lambda args: called.append(args) or 'executed')
        return result, called

    def assertExecuted(self, name, args=None, **kwargs):
        result, called = self.invoke(name, args, **kwargs)
        self.assertEqual(result, 'executed', name)
        self.assertEqual(len(called), 1)

    def assertDenied(self, name, args=None, contains=None, **kwargs):
        result, called = self.invoke(name, args, **kwargs)
        self.assertEqual(called, [], name)
        error = json.loads(result)['error']
        if contains:
            self.assertIn(contains, error)

    def test_registers_policy_hook_and_role_section_without_cli_command(self):
        self.assertIsNotNone(self.context.policy)
        self.assertEqual(set(self.context.hooks), {'pre_llm_call'})
        section_id, render, _ = self.context.prompt_section
        self.assertEqual(section_id, 'bb-orchestrator.operating-contract-v3')
        content = render({'platform': 'acp', 'profile_name': 'bb_orchestrator'})
        self.assertIn('ONE long-lived Hermes conversation', content)
        self.assertIn('No daily reset', content)
        self.assertEqual(render({'platform': 'cli', 'profile_name': 'bb_orchestrator'}), '')
        self.assertEqual(render({'platform': 'acp', 'profile_name': 'default'}), '')

    def test_only_exact_curated_bridge_names_and_profile_tools_execute(self):
        for name in plugin._ALLOWED_TOOL_NAMES:
            self.assertExecuted(mcp_prefixed_tool_name('bb-bridge', name))
        with patch('tools.memory_tool.get_memory_dir', return_value=self.home / 'memories'):
            self.assertExecuted('memory', {'action': 'add', 'target': 'user', 'content': 'Prefers concise answers'})
        self.assertExecuted('session_search', {'query': 'scope decision'})
        for name in ('terminal', 'read_file', 'write_file', 'delegate_task', 'clarify', 'execute_code',
                     'mcp__other__orchestrator_index', 'mcp__bb_bridge__update_environment_directory',
                     'orchestrator_index', bridge('index') + '_suffix'):
            self.assertDenied(name)

    def test_model_arguments_cannot_select_another_profile_or_platform(self):
        self.assertDenied('terminal', {'platform': 'cli', 'profileName': 'default'})

    def test_effective_home_and_profile_key_must_match(self):
        for home in (self.home.parent.parent, self.home.parent / 'other-profile'):
            self.assertDenied(bridge('index'), home=home)
        self.turn.lease.profile_key = '/other'
        self.assertDenied(bridge('index'))

    def test_missing_closed_released_or_broken_context_denies_without_exception(self):
        closed = self.new_turn('closed')
        closed.closed = True
        released = self.new_turn('released')
        released.lease.released = True
        for turn in (closed, released):
            self.assertDenied(bridge('index'), turn=turn)
        with patch.object(plugin, '_execution_identity', return_value=(None, self.home)):
            result = self.context.policy(tool_name='terminal', args={}, next_call=lambda _: self.fail('ran'))
            self.assertIn('error', json.loads(result))
        with patch.object(plugin, '_execution_identity', side_effect=RuntimeError('secret lookup failure')):
            result = self.context.policy(tool_name=bridge('index'), args={}, next_call=lambda _: self.fail('ran'))
            self.assertNotIn('secret', json.loads(result)['error'])

    def test_describe_is_restricted_to_permitted_exact_names(self):
        self.assertExecuted('tool_describe', {'names': ['session_search', bridge('remember')]})
        for names in ([], ['*'], ['session_search', 'terminal'], [None], 'session_search',
                      ['session_search'] * 20):
            self.assertDenied('tool_describe', {'names': names}, contains='discovery')
        self.assertDenied('tool_describe', None)

    def test_session_search_stays_on_selected_profile(self):
        for args in ({}, {'query': 'x'}, {'profile': 'bb_orchestrator'}, {'session_id': 'abc'},
                     {'session_id': 'bb_orchestrator/abc'}, {'session_id': '@session:bb_orchestrator/abc'}):
            self.assertExecuted('session_search', args)
        for args in ({'profile': 'other-profile'}, {'profile': 'default', 'query': 'x'}, {'profile': 7},
                     {'session_id': 'other-profile/foreign'}, {'session_id': '@session:default/foreign'},
                     {'session_id': ['abc']}):
            self.assertDenied('session_search', args)

    def test_memory_confined_to_selected_profile_store(self):
        for args in ({'target': 'project'}, {'target': '../USER.md'}, {'profile': 'other-profile'},
                     {'path': '/other'}, {'operations': [{'action': 'add', 'path': '/other'}]},
                     {'operations': 'add'}):
            self.assertDenied('memory', args)
        with patch('tools.memory_tool.get_memory_dir', return_value=self.home.parent / 'other-profile' / 'memories'):
            self.assertDenied('memory', {'action': 'add', 'target': 'user', 'content': 'x'}, contains='path mismatch')

    def test_memory_rejects_symlink_and_hardlink_escape(self):
        user = self.home / 'memories' / 'USER.md'
        outside = self.home.parent / 'outside.md'
        outside.write_text('foreign')
        os.link(outside, user)
        with patch('tools.memory_tool.get_memory_dir', return_value=self.home / 'memories'):
            self.assertDenied('memory', {'action': 'add', 'target': 'user', 'content': 'x'}, contains='alias')
            user.unlink()
            user.symlink_to(outside)
            self.assertDenied('memory', {'action': 'add', 'target': 'user', 'content': 'x'}, contains='alias')
            user.unlink()
            self.assertExecuted('memory', {'action': 'add', 'target': 'user', 'content': 'x'})

    def test_onboarding_turn_is_read_only_and_clears_on_next_normal_turn(self):
        self.assertIsNone(self.inbound(ONBOARDING))
        for name in ('memory', 'session_search', bridge('remember'), bridge('read_thread'), 'terminal'):
            self.assertDenied(name, {'action': 'add', 'target': 'user', 'content': 'x'}, contains='Read-only onboarding')
        for name in ('index', 'threads', 'progress', 'work', 'proposals'):
            self.assertExecuted(bridge(name))
        self.assertExecuted('tool_describe', {'names': [bridge('index'), bridge('work')]})
        for names in (['session_search'], ['memory'], [bridge('index'), bridge('publish_plan')]):
            self.assertDenied('tool_describe', {'names': names})

        self.turn = self.new_turn('turn-2')
        self.assertIsNone(self.inbound('Ordinary coordination request'))
        self.assertExecuted(bridge('remember'))
        self.assertExecuted('session_search', {'query': 'x'})

    def test_onboarding_marker_in_multimodal_message_and_overwrite_same_turn(self):
        self.inbound([{'type': 'image_url', 'image_url': {}}, {'type': 'text', 'text': ONBOARDING}])
        self.assertDenied('memory', {'action': 'add', 'target': 'user', 'content': 'x'}, contains='Read-only onboarding')
        self.inbound('Ordinary coordination request')
        self.assertExecuted(bridge('remember'))

    def test_onboarding_record_is_bounded(self):
        turns = plugin._OnboardingTurns()
        turns.record('first', ONBOARDING)
        for index in range(plugin._MAX_TRACKED_TURNS):
            turns.record(f'turn-{index}', 'normal')
        self.assertFalse(turns.flagged('first'))
        self.assertEqual(len(turns._turns), plugin._MAX_TRACKED_TURNS)

    def test_other_platforms_pass_through_and_other_profiles_unregistered(self):
        other = self.new_turn('gateway-turn', platform='api_server')
        self.assertExecuted('terminal', turn=other)
        self.assertExecuted('memory', {'profile': 'anything'}, turn=other)
        self.assertDenied(bridge('index'), turn=other, contains='ACP-only')
        for profile in ('default', 'other-profile'):
            context = Context(self.home, profile)
            plugin.register(context)
            self.assertIsNone(context.policy)
            self.assertEqual(context.hooks, {})
            self.assertIsNone(context.prompt_section)

    def test_registration_requires_exact_profile_home(self):
        for home in ('', 'relative/profiles/bb_orchestrator', str(self.home.parent / 'other-profile'), str(self.home.parent.parent)):
            with self.assertRaises(ValueError):
                plugin.register(Context(home))


if __name__ == '__main__':
    unittest.main()
