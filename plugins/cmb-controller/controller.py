"""Local authenticated transport over CMB's existing controller APIs."""
import base64
import signal
import hmac
import json
import os
import sys
import threading
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

def prepare_source():
    source = Path(os.environ['CMB_SOURCE_ROOT']).resolve()
    for patch in sorted(Path(__file__).with_name('patches').glob('*.patch')):
        command = ['git', '-C', str(source), 'apply']
        if subprocess.run(command + ['--reverse', '--check', str(patch.resolve())], capture_output=True).returncode == 0:
            continue
        if subprocess.run(command + ['--check', str(patch.resolve())], capture_output=True).returncode != 0:
            raise RuntimeError('CMB 版本与控制器兼容补丁不匹配，请检查本地 CMB 更新')
        subprocess.run(command + [str(patch.resolve())], check=True, capture_output=True)
    return source


sys.path.insert(0, str(prepare_source()))
from bridge.app.desktop import Desktop
from bridge.app.lifecycle import read_record
from bridge.clients.uploads import DesktopUploads
from bridge.clients.codex.catalog import Catalog

CATALOG = json.loads(Path(__file__).with_name("plugin.json").read_text())["agents"]


def create_server(desktop, token):
    lock = threading.RLock()
    uploads = DesktopUploads(desktop.data_dir)
    selections = {}

    def services():
        if read_record(desktop.data_dir / 'gateway-control.json'):
            raise ValueError('CMB 网关正在管理客户端，请先停止该网关再连接工作台')
        bridge, sessions = desktop.local_services()
        sessions.gateway_running = True
        return bridge, sessions

    def snapshot(bridge, sessions):
        raw = sessions.clients(refresh=True)
        by_id = {row['id']: row for row in raw.get('clients', [])}
        claude_cli = sessions.adapters['claude'].cli.status()
        codex = by_id.get('codex', {})
        codex_local = next((row for row in codex.get('entries', []) if row.get('id') == 'desktop'), codex)
        rows = []
        for agent in CATALOG:
            provider, surface = agent['provider'], agent['surface']
            row = by_id.get(provider, {})
            if surface == 'cli':
                installed = bool(Catalog.find_runtime()) if provider == 'codex' else bool(claude_cli.get('cliAvailable'))
                configured = bool(codex_local.get('configured')) if provider == 'codex' else bool(claude_cli.get('cliAuthReady'))
                if provider == 'codex':
                    running = any(getattr(session, 'runtime', '') == 'cli' and getattr(session, 'connected', False) for session in list(bridge.live.values()))
                else:
                    running = any(owned.process.poll() is None for owned in sessions.adapters['claude'].cli.owned.values())
                connected = installed
                checking = provider == 'claude' and bool(sessions.adapters['claude'].cli.auth_refreshing)
                available = connected and configured
                reason = '' if available else '未检测到 CLI 运行时' if not installed else '正在检查账号配置' if checking else '请在原 CLI 完成登录或 API 配置'
            else:
                checking = False
                if provider == 'codex':
                    row = codex_local
                installed = bool(row.get('installed'))
                configured = bool(row.get('configured'))
                if provider == 'claude':
                    configured = bool(sessions.adapters['claude'].status().get('connected') or sessions.config.get('verified', {}).get('claude'))
                connected = installed and configured
                running = bool(row.get('mainRunning', row.get('running')))
                available = connected and bool(row.get('connected')) and bool(row.get('enabled'))
                reason = '' if available else row.get('reason', '')
            rows.append({**agent, 'installed': installed, 'configured': configured, 'connected': connected,
                         'running': running, 'available': available, 'checking': checking, 'enabled': selections.get(agent['id'], True),
                         'reason': reason, 'setupStatus': row.get('setupStatus', ''),
                         'capabilities': {'createRequiresMessage': provider == 'claude', 'onDemand': surface == 'cli'}})
        return {'clients': rows}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            if not hmac.compare_digest(self.headers.get('Authorization', ''), 'Bearer ' + token):
                self.send_error(401)
                return
            try:
                length = int(self.headers.get('Content-Length', '0'))
                if not 0 < length <= 30 * 1024 * 1024:
                    raise ValueError('控制请求大小无效')
                request = json.loads(self.rfile.read(length))
                action = request.get('action')
                unified = isinstance(action, str) and (action.startswith('session.') or action == 'agent.status')
                action = {'agent.status': 'status', 'session.create': 'create', 'session.read': 'detail', 'session.prepare': 'prepare', 'session.send': 'send', 'session.stop': 'stop', 'session.upload': 'upload'}.get(action, action)
                if unified:
                    request['provider'] = request.get('agentId')
                    request['sid'] = request.get('sessionId')
                agent_id = request.get('provider')
                agent = next((row for row in CATALOG if row['id'] == agent_id), None)
                # Legacy provider spelling is accepted only by the management API.
                provider = agent['provider'] if agent else agent_id
                surface = agent['surface'] if agent else 'desktop'
                body = request.get('body') or {}
                with lock:
                    bridge, sessions = services()
                    if action == 'clients':
                        result = snapshot(bridge, sessions)
                    elif action == 'status':
                        result = next((row for row in snapshot(bridge, sessions)['clients'] if row['id'] == agent_id), None)
                        if result is None: raise ValueError('未知 Agent')
                        workspace = Path(body.get('workspace') or '.').expanduser()
                        result = {**result, 'workspace': {'exists': workspace.is_dir(), 'writable': workspace.is_dir() and os.access(workspace, os.R_OK | os.W_OK)}, 'capabilities': {**result['capabilities'], 'create': True, 'read': True, 'send': True}}
                    elif action == 'scan':
                        sessions.scan()
                        result = snapshot(bridge, sessions)
                    elif action == 'enable':
                        selections[agent_id] = body['enabled']
                        options = {'provider': provider, 'enabled': body['enabled']}
                        if surface == 'cli':
                            # This only opens access through CMB; it does not start a CLI or change its account.
                            if not sessions.enabled(provider):
                                sessions.toggle_client({'provider': provider, 'enabled': True})
                            result = snapshot(bridge, sessions)
                            data = json.dumps(result, ensure_ascii=False).encode()
                            self.send_response(200)
                            self.send_header('Content-Type', 'application/json')
                            self.send_header('Content-Length', str(len(data)))
                            self.end_headers()
                            self.wfile.write(data)
                            return
                        if body['enabled'] is False:
                            options['quitDesktop'] = False
                        elif provider == 'claude':
                            client = next((row for row in sessions.clients(refresh=True).get('clients', []) if row['id'] == provider), {})
                            if not client.get('connected') and (client.get('canInitializeDesktop') or client.get('canStartDesktop')):
                                options['initializeDesktop'] = True
                        sessions.toggle_client(options)
                        result = snapshot(bridge, sessions)
                    elif provider not in ('codex', 'deepseek', 'claude'):
                        raise ValueError('未知 Agent')
                    elif action == 'prerequisites':
                        result = sessions.adapters['claude'].prerequisites()
                    elif action == 'prepare':
                        sessions.require_enabled(provider)
                        if provider == 'codex':
                            bridge.activate(request['sid'])
                        else:
                            # Other CMB adapters establish their owner during creation.
                            sessions.call(provider, 'detail', request['sid'])
                        result = {'id': request['sid'], 'prepared': True}
                    elif action == 'projects':
                        sessions.require_enabled(provider)
                        result = {'projects': bridge.projects()} if provider == 'codex' else sessions.call(provider, 'projects')
                    elif action == 'upload':
                        sessions.require_enabled(provider)
                        data = base64.b64decode(body['data'], validate=True)
                        if provider == 'codex':
                            result = bridge.upload(request['sid'], body['id'], body['name'], data)
                        else:
                            sessions.call(provider, 'detail', request['sid'])
                            result = uploads.store.put(uploads.scope(provider, request['sid']), body['id'], body['name'], data)
                    elif provider == 'codex':
                        sessions.require_enabled(provider)
                        if action == 'create':
                            project = bridge.register_project(body['workspace'], kind=surface)['key'] if body.get('workspace') else body.get('project') or 'local|independent'
                            result = bridge.create_chat(project, body['title'], body['id'], kind=surface)
                        elif action == 'detail':
                            result = bridge.view(request['sid'], background=True)
                        elif action == 'send':
                            result = bridge.send(request['sid'], body['text'], body['id'], body.get('mode', 'send'), attachments=body.get('attachments'))
                        elif action == 'stop':
                            result = bridge.interrupt(request['sid'])
                        elif action == 'list':
                            result = bridge.list(source=surface, local_only=True)
                        else:
                            raise ValueError('不支持的会话操作')
                    elif action in ('list', 'detail', 'create', 'send', 'stop'):
                        sessions.require_enabled(provider)
                        if action == 'create' and body.get('workspace'):
                            projects = sessions.call(provider, 'projects')
                            env = next((row for row in projects.get('environments', []) if row.get('host') == 'local' and (row.get('surface') in ('code', 'cowork', 'desktop') if surface == 'desktop' else row.get('surface') == 'cli')), None)
                            if not env:
                                raise ValueError('客户端尚未提供可用的本机桌面项目环境')
                            project = sessions.register_project(provider, env['key'], body['workspace'])
                            body = {key: value for key, value in body.items() if key != 'workspace'}
                            body['projectKey'] = project['key']
                        if action == 'create' and provider == 'claude':
                            if not body.get('firstMessage'):
                                raise ValueError('Claude 新建会话需要首条消息')
                        if action not in ('create', 'list') and surface == 'cli' and not sessions.adapters['claude'].cli.contains(request.get('sid')):
                            raise ValueError('此会话不属于本机 Claude Code CLI')
                        if action == 'send' and body.get('attachments'):
                            images, files = uploads.resolve(provider, request['sid'], body.pop('attachments'))
                            body['resolvedImages'] = images
                            if files:
                                body['resolvedFiles'] = files
                        result = sessions.call(provider, action, request.get('sid'), body)
                        if action == 'list' and provider == 'claude':
                            result = {**result, 'sessions': [row for row in result.get('sessions', [])
                                if sessions.adapters['claude'].cli.contains(row['id']) == (surface == 'cli')]}
                        if action == 'create' and provider == 'claude':
                            result = {**result, 'initialMessageSent': True}
                    else:
                        raise ValueError('不支持的控制操作')
                if unified and action == 'create' and result.get('status') not in ('unknown', 'blocked', 'failed'):
                    identifier = result.get('id') or result.get('result', {}).get('id') or result.get('thread', {}).get('id') or result.get('session', {}).get('id')
                    if not identifier: raise ValueError('CMB 未返回会话标识')
                    result = {'id': str(identifier), 'initialMessageSent': result.get('initialMessageSent') is True}
                elif unified and action == 'detail':
                    turns = result.get('turns') or []
                    messages = result.get('messages') or [message for turn in turns for message in turn.get('messages', [])]
                    messages = [{'id': row.get('id'), 'role': row.get('role', row.get('author', '')), 'text': row.get('text', '')} for row in messages]
                    assistant = next((row for row in reversed(messages) if row['role'] in ('assistant', 'agent', 'bot')), {})
                    turn = turns[-1] if turns else {}
                    result = {'id': request.get('sid'), 'messages': messages, 'ready': result.get('status') != 'notLoaded' and not result.get('connecting') and not result.get('loadingHistory'), 'readinessReason': result.get('connectionError') or '会话仍在加载，请在原客户端检查会话连接',
                              'answer': {'text': assistant.get('text', ''), 'fingerprint': json.dumps(assistant, sort_keys=True),
                                         'complete': turn.get('status') == 'completed', 'failed': turn.get('status') in ('failed', 'error', 'interrupted')},
                              'waitingForInput': bool(result.get('requests') or result.get('session', {}).get('requests'))}
                elif unified and action == 'upload':
                    result = {'id': result.get('id') or result.get('upload', {}).get('id')}
                data = json.dumps(result, ensure_ascii=False).encode()
                self.send_response(200)
            except Exception as error:
                data = json.dumps({'error': str(error)}, ensure_ascii=False).encode()
                self.send_response(409)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    return ThreadingHTTPServer(('127.0.0.1', 0), Handler)


if __name__ == '__main__':
    config = json.loads(sys.stdin.readline())
    desktop = Desktop(config['dataDir'])
    server = create_server(desktop, config['token'])
    print(json.dumps({'endpoint': 'http://127.0.0.1:' + str(server.server_port)}), flush=True)
    signal.signal(signal.SIGTERM, lambda *_: threading.Thread(target=server.shutdown, daemon=True).start())
    try:
        server.serve_forever()
    finally:
        desktop.close_local()
