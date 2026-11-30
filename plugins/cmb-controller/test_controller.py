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

    def test_active_gateway_is_not_given_a_second_session_owner(self):
        with patch.object(controller, 'read_record', return_value={'pid': 1}):
            with self.assertRaises(urllib.error.HTTPError) as error:
                self.call({'action': 'clients'})
        self.assertEqual(error.exception.code, 409)
        self.desktop.local_services.assert_not_called()


if __name__ == '__main__':
    unittest.main()
