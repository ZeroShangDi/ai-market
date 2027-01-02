import importlib.util
import json
import os
from pathlib import Path
import tempfile
import threading
import unittest
import urllib.request
from unittest.mock import Mock, patch

os.environ.setdefault('CMB_SOURCE_ROOT', str(Path(__file__).resolve().parents[2] / 'servers/codex-mobile-bridge'))
spec = importlib.util.spec_from_file_location('cmb_controller', Path(__file__).with_name('controller.py'))
controller = importlib.util.module_from_spec(spec)
spec.loader.exec_module(controller)


class ControllerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.sessions = Mock()
        self.sessions.toggle_client.return_value = {'clients': []}
        self.sessions.clients.return_value = {'clients': []}
        self.sessions.config = {}
        cli = Mock(owned={}, auth_refreshing=False)
        cli.status.return_value = {'cliAvailable': False, 'cliAuthReady': False}
        adapter = Mock(cli=cli)
        adapter.status.return_value = {'connected': False}
        self.sessions.adapters = {'claude': adapter}
        self.desktop = Mock(data_dir=Path(self.temp.name))
        self.desktop.local_services.return_value = (Mock(live={}), self.sessions)
        self.server = controller.create_server(self.desktop, 'secret')
        self.thread = threading.Thread(target=self.server.serve_forever)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.thread.join()
        self.server.server_close()
        self.temp.cleanup()

    def call(self, value, token='secret'):
        request = urllib.request.Request('http://127.0.0.1:' + str(self.server.server_port), data=json.dumps(value).encode(), headers={'Authorization': 'Bearer ' + token})
        return urllib.request.urlopen(request)

    def test_authentication_precedes_client_access(self):
        with self.assertRaises(urllib.error.HTTPError) as error:
            self.call({'action': 'scan'}, token='wrong')
        self.assertEqual(error.exception.code, 401)
        self.desktop.local_services.assert_not_called()

    def test_enable_and_disable_preserve_cmb_lifecycle_contract(self):
        for enabled in (True, False):
            with self.call({'action': 'enable', 'provider': 'claude', 'body': {'enabled': enabled}}) as response:
                self.assertEqual(response.status, 200)
        self.assertEqual(self.sessions.toggle_client.call_args_list[0].args[0], {'provider': 'claude', 'enabled': True})
        self.assertEqual(self.sessions.toggle_client.call_args_list[1].args[0], {'provider': 'claude', 'enabled': False, 'quitDesktop': False})

    def test_claude_desktop_initializes_even_when_cli_is_installed(self):
        self.sessions.clients.return_value = {'clients': [{'id': 'claude', 'connected': False, 'cliAvailable': True, 'cliAuthReady': False, 'canInitializeDesktop': True}]}
        with self.call({'action': 'enable', 'provider': 'claude', 'body': {'enabled': True}}) as response:
            self.assertEqual(response.status, 200)
        self.assertTrue(self.sessions.toggle_client.call_args.args[0]['initializeDesktop'])

    def test_codex_desktop_uses_guarded_startup(self):
        with self.call({'action': 'enable', 'provider': 'codex', 'body': {'enabled': True}}) as response:
            self.assertEqual(response.status, 200)
        self.sessions.toggle_client.assert_called_once_with({'provider': 'codex', 'enabled': True}, startup=True)

    def test_codex_desktop_explicit_initialization_requires_confirmation(self):
        body = {'requestId': '9013e272-9587-4f51-9c58-2214fd5bd8c2', 'confirmed': True, 'tasksConfirmed': False}
        with self.assertRaises(urllib.error.HTTPError):
            self.call({'action': 'initialize-desktop', 'provider': 'codex', 'body': body})
        self.sessions.toggle_client.assert_not_called()
        body['tasksConfirmed'] = True
        with self.call({'action': 'initialize-desktop', 'provider': 'codex', 'body': body}) as response:
            self.assertEqual(response.status, 200)
        self.sessions.toggle_client.assert_called_once_with(
            {'provider': 'codex', 'enabled': True, 'initializeDesktop': True, **body})

    def test_existing_native_host_is_joined_without_initialization(self):
        bridge, sessions = self.desktop.local_services.return_value
        bridge.desktop_connection_ready.return_value = False
        sessions.enabled.return_value = True
        with patch.object(controller, 'hosted_endpoint', return_value={'generation': 'valid'}):
            with self.call({'action': 'clients'}) as response:
                self.assertEqual(response.status, 200)
        bridge.ipc.connect.assert_called_once()
        sessions.toggle_client.assert_not_called()
        bridge.ipc.connect.reset_mock()
        with patch.object(controller, 'hosted_endpoint', return_value=None):
            self.call({'action': 'clients'}).close()
        bridge.ipc.connect.assert_not_called()

    def test_cli_model_fallback_requires_complete_chatgpt_catalog(self):
        probe = Mock()
        default = controller.CodexCliReadiness._account_default
        self.assertIsNone(default(probe, {'type': 'apiKey'}))
        probe.request.assert_not_called()
        for model, cursor, expected in [('unavailable', None, 'available'), ('available', None, None),
                                        ('unavailable', 'next', None)]:
            probe.request.side_effect = [{'config': {'model': model}},
                                         {'data': [{'model': 'available', 'isDefault': True}], 'nextCursor': cursor}]
            self.assertEqual(default(probe, {'type': 'chatgpt'}), expected)
        probe.request.side_effect = [{'config': {'model': 'custom', 'model_provider': 'other'}}]
        self.assertIsNone(default(probe, {'type': 'chatgpt'}))

    def test_cli_readiness_does_not_claim_desktop_connection(self):
        self.sessions.clients.return_value = {'clients': [
            {'id': 'claude', 'installed': True, 'configured': True, 'connected': False, 'running': True, 'enabled': True},
            {'id': 'codex', 'installed': True, 'configured': True, 'connected': True, 'running': True, 'enabled': True}]}
        self.sessions.adapters['claude'].cli.status.return_value = {'cliAvailable': True, 'cliAuthReady': True}
        with patch.object(controller.Catalog, 'find_runtime', return_value=None):
            with self.call({'action': 'clients'}) as response:
                rows = {row['id']: row for row in json.load(response)['clients']}
        self.assertEqual(len(rows), 5)
        self.assertTrue(rows['claude-cli']['connected'])
        self.assertFalse(rows['claude-cli']['running'])
        self.assertFalse(rows['claude']['connected'])
        self.assertTrue(rows['claude']['running'])
        self.assertFalse(rows['codex-cli']['installed'])

    def test_unified_create_and_read_normalize_controller_protocol(self):
        bridge, _ = self.desktop.local_services.return_value
        bridge.register_project.return_value = {'key': 'local-project'}
        bridge.create_chat.return_value = {'thread': {'id': 'test-session'}}
        bridge.view.return_value = {'turns': [{'id': 'turn-1', 'status': 'completed', 'messages': [
            {'id': 'u1', 'role': 'user', 'text': 'test-marker'},
            {'id': 'a1', 'role': 'assistant', 'text': 'test-marker'}]}], 'requests': []}
        with self.call({'action': 'session.create', 'agentId': 'codex-cli', 'body': {'workspace': self.temp.name, 'id': 'request-id', 'title': 'test', 'firstMessage': 'test-marker'}}) as response:
            created = json.load(response)
        self.assertEqual(created, {'id': 'test-session', 'initialMessageSent': False})
        self.assertEqual(bridge.create_chat.call_args.kwargs['kind'], 'cli')
        with self.call({'action': 'session.read', 'agentId': 'codex-cli', 'sessionId': 'test-session'}) as response:
            view = json.load(response)
        self.assertEqual(view['id'], 'test-session')
        self.assertEqual(view['answer']['text'], 'test-marker')
        self.assertTrue(view['answer']['complete'])
        self.assertFalse(view['waitingForInput'])

    def test_session_prepare_explicitly_activates_only_the_requested_session(self):
        bridge, _ = self.desktop.local_services.return_value
        with self.call({'action': 'session.prepare', 'agentId': 'codex', 'sessionId': 'test-session'}) as response:
            result = json.load(response)
        self.assertTrue(result['prepared'])
        bridge.activate.assert_called_once_with('test-session')
        bridge.send.assert_not_called()

    def test_claude_cli_prepares_a_cold_session_without_sending(self):
        self.sessions.adapters['claude'].cli.contains.return_value = True
        self.sessions.call.side_effect = [{'capabilities': {'send': False, 'resume': True}}, {'status': 'ready'}]
        with self.call({'action': 'session.prepare', 'agentId': 'claude-cli', 'sessionId': 'old-session'}) as response:
            self.assertTrue(json.load(response)['prepared'])
        self.assertEqual([call.args[1] for call in self.sessions.call.call_args_list], ['detail', 'resume'])
        self.assertEqual(self.sessions.call.call_args.args[2], 'old-session')

    def test_claude_cli_reports_permission_without_exposing_tool_input(self):
        self.sessions.adapters['claude'].cli.contains.return_value = True
        self.sessions.call.return_value = {'session': {'requests': [
            {'tool': 'Bash', 'needsInput': False, 'input': {'command': 'private-command'}}]}}
        with self.call({'action': 'session.read', 'agentId': 'claude-cli', 'sessionId': 'pending'}) as response:
            view = json.load(response)
        self.assertTrue(view['waitingForInput'])
        self.assertIn('Bash', view['inputReason'])
        self.assertNotIn('private-command', json.dumps(view))

    def test_codex_command_decision_is_bound_to_the_native_pending_request(self):
        bridge, _ = self.desktop.local_services.return_value
        bridge.store.get.return_value = {'origin': 'cli'}
        bridge.view.return_value = {'requests': [{'id': 42, 'method': 'item/commandExecution/requestApproval',
            'supported': True, 'params': {'command': 'printf test', 'availableDecisions': ['accept', 'decline']}}]}
        bridge.respond.return_value = {'status': 'accepted'}
        with self.call({'action': 'session.read', 'agentId': 'codex-cli', 'sessionId': 'bound'}) as response:
            view = json.load(response)
        self.assertEqual(view['pendingInput']['reason'], 'printf test')
        with self.assertRaises(urllib.error.HTTPError):
            self.call({'action': 'session.respond', 'agentId': 'codex-cli', 'sessionId': 'bound',
                       'body': {'requestId': '43', 'decision': 'accept'}})
        bridge.respond.assert_not_called()
        with self.call({'action': 'session.respond', 'agentId': 'codex-cli', 'sessionId': 'bound',
                       'body': {'requestId': '42', 'decision': 'decline'}}) as response:
            self.assertEqual(response.status, 200)
        bridge.respond.assert_called_once_with('bound', 42, {'decision': 'decline'})

    def test_ds_document_resolves_only_in_original_session(self):
        self.check_document('dsh')

    def test_claude_cli_plain_document_scoped_to_original_session(self):
        self.sessions.adapters['claude'].cli.contains.return_value = True
        self.check_document('claude-cli')

    def check_document(self, agent):
        base = {'agentId': agent, 'sessionId': 'bound'}
        self.sessions.call.return_value = {}
        fid = '435fb650-da69-4102-9508-b114feeebd95'
        with self.call({**base, 'action': 'session.upload', 'body': {'id': fid, 'name': 'note.txt', 'data': 'aGVsbG8='}}) as response:
            self.assertEqual(json.load(response)['id'], fid)
        with self.call({**base, 'action': 'session.send', 'body': {'id': 'op', 'text': 'read', 'attachments': [fid]}}) as response:
            self.assertEqual(response.status, 200)
        body = self.sessions.call.call_args.args[-1]
        self.assertEqual(body['resolvedImages'], [])
        self.assertTrue(body['text'].startswith('read\n\n附件：\n'))
        self.assertNotIn('{"', body['text'])
        self.assertEqual(Path(body['text'].splitlines()[-1]).read_bytes(), b'hello')
        with self.assertRaises(urllib.error.HTTPError):
            self.call({**base, 'sessionId': 'other', 'action': 'session.send', 'body': {'attachments': [fid]}})

    def test_ds_prompt_and_scoped_answers(self):
        request = {'id': 'p', 'tool': 'write', 'needsInput': False, 'input': {'reason': 'create note'}}
        self.sessions.call.side_effect = [{'requests': [request]}, {'requests': [request]}, {'status': 'accepted'}]
        base = {'agentId': 'dsh', 'sessionId': 'bound'}
        with self.call({**base, 'action': 'session.read'}) as response:
            self.assertEqual(json.load(response)['pendingInput']['kind'], 'approval')
        with self.call({**base, 'action': 'session.respond', 'body': {'operationId': 'op', 'requestId': 'p', 'decision': 'decline'}}) as response:
            self.assertEqual(response.status, 200)
        self.assertEqual(self.sessions.call.call_args.args, ('deepseek', 'respond', 'bound', {
            'id': 'op', 'requestId': 'p', 'decision': 'decline'}))
        request['input']['reason'] = 'x' * 301
        self.assertIsNone(controller.mobile_prompt(request, 'deepseek'))
        request.update(needsInput=True, input={'questions': [{'id': 'q', 'question': 'which?'}]})
        self.sessions.call.side_effect = [{'requests': [request]}, {'status': 'accepted'}]
        with self.call({**base, 'action': 'session.respond', 'body': {'operationId': 'op', 'requestId': 'p', 'answers': {'q': ['A']}}}) as response:
            self.assertEqual(response.status, 200)
        self.assertEqual(self.sessions.call.call_args.args[-1]['answers']['q']['answers'], ['A'])

    def test_deepseek_child_status_has_no_job_contents(self):
        self.sessions.call.side_effect = [
            {'capabilities': {'tasks': True}, 'turns': [{'turnId': '2', 'status': 'completed'}]},
            {'tasks': [{'id': 'child:1', 'status': 'running', 'title': 'private'}]}]
        with self.call({'agentId': 'dsh', 'sessionId': 'bound', 'action': 'session.read'}) as response:
            self.assertEqual(json.load(response)['tasks'], [{'id': 'child:1', 'status': 'running'}])
        self.assertEqual(self.sessions.call.call_args.args, ('deepseek', 'tasks', 'bound', {}))

    def test_deepseek_question_roundtrip(self):
        detail = {'session': {'requests': [{'id': 'input', 'needsInput': True,
                  'input': {'questions': [{'id': 'q', 'question': 'Which option?'}]}}]}}
        self.sessions.call.side_effect = [detail, detail, {'status': 'accepted'}]
        session = {'agentId': 'dsh', 'sessionId': 'bound'}
        with self.call({**session, 'action': 'session.read'}) as response:
            self.assertEqual(json.load(response)['pendingInput']['questions'][0]['id'], 'q')
        with self.call({**session, 'action': 'session.respond', 'body': {
                'operationId': 'op', 'requestId': 'input', 'answers': {'q': ['A']}}}) as response:
            self.assertEqual(response.status, 200)
        self.assertEqual(self.sessions.call.call_args.args, ('deepseek', 'respond', 'bound', {
            'id': 'op', 'requestId': 'input', 'decision': 'accept', 'answers': {'q': {'answers': ['A']}}}))
        self.assertIsNone(controller.mobile_prompt({'id': 'approval', 'tool': 'Bash',
                          'input': {'command': 'test'}}, 'deepseek'))

    def test_codex_history_questions_do_not_block_or_receive_new_answers(self):
        bridge, _ = self.desktop.local_services.return_value
        bridge.store.get.return_value = {'origin': 'cli'}
        old = {'id': 'async:previous:card', 'method': 'bridge/requestUserInputAsync', 'supported': True,
               'params': {'questions': [{'id': 'q', 'question': 'Color?'}]}}
        current = {**old, 'id': 'async:current:card'}
        view = {'turns': [{'id': 'previous', 'status': 'completed'}, {'id': 'current', 'status': 'completed'}],
                'requests': [old]}
        bridge.view.return_value = view
        target = {'agentId': 'codex-cli', 'sessionId': 'bound'}
        with self.call({**target, 'action': 'session.read'}) as response:
            self.assertFalse(json.load(response)['waitingForInput'])
        view['requests'].append(current)
        with self.call({**target, 'action': 'session.read'}) as response:
            self.assertEqual(json.load(response)['pendingInput']['id'], current['id'])
        with self.assertRaises(urllib.error.HTTPError):
            self.call({**target, 'action': 'session.respond', 'body': {
                'requestId': old['id'], 'answers': {'q': ['Blue']}}})
        bridge.respond.assert_not_called()
        approval = {'method': 'item/commandExecution/requestApproval', 'id': 'req'}
        view['requests'] = [old, approval]
        self.assertEqual(controller.session_requests(view, 'codex'), [approval])

    def test_desktop_question_round_trip(self):
        self.sessions.adapters['claude'].cli.contains.return_value = False
        question = {'question': 'Color?', 'options': [{'label': 'Blue'}, {'label': 'Red'}]}
        native = {'id': 'req', 'tool': 'AskUserQuestion', 'needsInput': True, 'input': {'questions': [question]}}
        detail = {'session': {'id': 'bound', 'backend': 'code', 'requests': [native]}}
        self.sessions.call.side_effect = [detail, detail, {'status': 'accepted'}]
        target = {'agentId': 'claude', 'sessionId': 'bound'}
        with self.call({**target, 'action': 'session.read'}) as response:
            prompt = json.load(response)['pendingInput']
            self.assertEqual(prompt['questions'], [{**question, 'id': 'Color?'}])
        with self.call({**target, 'action': 'session.respond', 'body': {
                'operationId': 'op', 'requestId': prompt['id'], 'answers': {'Color?': ['Blue']}}}) as response:
            self.assertEqual(response.status, 200)
        self.sessions.call.assert_called_with('claude', 'respond', 'bound', {
            'id': 'op', 'requestId': 'req', 'decision': 'accept', 'answers': {'Color?': {'answers': ['Blue']}}})

    def test_desktop_rejects_cli_stale_and_approval(self):
        body = {'operationId': 'op', 'requestId': 'req', 'answers': {'Q': ['A']}}
        target = {'action': 'session.respond', 'agentId': 'claude', 'sessionId': 'bound', 'body': body}
        native = {'id': 'req', 'tool': 'AskUserQuestion', 'needsInput': True, 'input': {'questions': [{'question': 'Q'}]}}
        for cli, sid, pending in [(True, 'bound', [native]), (False, 'other', [native]), (False, 'bound', []),
                                  (False, 'bound', [{'id': 'req', 'tool': 'Bash', 'input': {'command': 'pwd'}}])]:
            self.sessions.adapters['claude'].cli.contains.return_value = cli
            self.sessions.call.return_value = {'session': {'id': sid, 'backend': 'code', 'requests': pending}}
            with self.assertRaises(urllib.error.HTTPError):
                self.call(target)
        self.assertTrue(all(c.args[1] == 'detail' for c in self.sessions.call.call_args_list))

    def test_claude_cli_answers_are_forwarded_to_the_original_session(self):
        self.sessions.adapters['claude'].cli.contains.return_value = True
        self.sessions.call.side_effect = [
            {'session': {'requests': [{'id': 'question-1', 'tool': 'AskUserQuestion', 'needsInput': True,
                                       'input': {'questions': [{'question': 'Which option?'}]}}]}},
            {'status': 'accepted'}]
        with self.call({'action': 'session.respond', 'agentId': 'claude-cli', 'sessionId': 'bound',
                       'body': {'operationId': 'operation', 'requestId': 'question-1',
                                'answers': {'Which option?': ['A']}}}) as response:
            self.assertEqual(response.status, 200)
        self.assertEqual(self.sessions.call.call_args.args, ('claude', 'respond', 'bound', {
            'id': 'operation', 'requestId': 'question-1', 'decision': 'accept',
            'answers': {'Which option?': {'answers': ['A']}}}))

    def test_completed_turn_without_text_does_not_return_the_previous_reply(self):
        bridge, _ = self.desktop.local_services.return_value
        bridge.view.return_value = {'turns': [
            {'id': 'turn-1', 'status': 'completed', 'messages': [{'id': 'old', 'role': 'assistant', 'text': 'old answer'}]},
            {'id': 'turn-2', 'status': 'completed', 'messages': [{'id': 'new', 'role': 'user', 'text': 'new question'}]}]}
        with self.call({'action': 'session.read', 'agentId': 'codex-cli', 'sessionId': 'saved'}) as response:
            self.assertEqual(json.load(response)['answer'], {'text': '', 'fingerprint': 'turn-2', 'complete': True, 'failed': False})

    def test_active_gateway_is_not_given_a_second_session_owner(self):
        with patch.object(controller, 'read_record', return_value={'pid': 1}):
            with self.assertRaises(urllib.error.HTTPError) as error:
                self.call({'action': 'clients'})
        self.assertEqual(error.exception.code, 409)
        self.desktop.local_services.assert_not_called()


if __name__ == '__main__':
    unittest.main()
