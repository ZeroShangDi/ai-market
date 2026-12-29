"""Local authenticated transport over CMB's existing controller APIs."""
import base64
import signal
import hmac
import json
import os
import shlex
import sys
import threading
import tempfile
import subprocess
import time
import uuid
from contextlib import closing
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
from bridge.clients.codex.desktop_runtime import hosted_endpoint
from bridge.clients.codex.ipc import IPCError
from bridge.clients.codex.app_server import CodexAppServer, AppServerError
from bridge.clients.codex.cli_session import CliSessions, _local_cli

CATALOG = json.loads(Path(__file__).with_name("plugin.json").read_text())["agents"]


class CodexCliReadiness:
    """Probe the shared runtime that actually executes CLI conversations."""
    def __init__(self):
        self.key = None
        self.last = None
        self.checked = 0
        self.worker = None
        self.owned = None
        self.directory = None
        self.stopping = threading.Event()

    def close(self):
        self.stopping.set()
        if self.worker:
            self.worker.join(timeout=1)
        self._stop_owned()

    def _stop_owned(self):
        process, self.owned = self.owned, None
        if process is not None:
            process.terminate()
            try:
                process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
        directory, self.directory = self.directory, None
        if directory:
            directory.cleanup()

    @staticmethod
    def _account_default(probe, account):
        if account.get('type') != 'chatgpt':
            return None
        try:
            config = probe.request('config/read', {'includeLayers': False}, timeout=5, replay_safe=True)['config']
            model = config.get('model')
            if not model or config.get('model_provider') not in (None, 'openai'):
                return None
            catalog = probe.request('model/list', {'limit': 100, 'includeHidden': True}, timeout=8, replay_safe=True)
            rows = catalog['data']
            if catalog.get('nextCursor') or any(model in (m.get('model'), m.get('id')) for m in rows):
                return None
            return next((m['model'] for m in rows if m.get('isDefault') and m.get('model')), None)
        except (AppServerError, OSError, ValueError, KeyError, TypeError, AttributeError):
            return None  # An incomplete probe must never override a configured model.

    def _try_local(self, cli, executable, key, model=None):
        # The existing daemon may predate login. Do not stop it, copy credentials,
        # or change a live client's transport. Verify the new process first.
        if (sys.platform != 'darwin' or cli.alias or self.owned or self.stopping.is_set()
                or cli.client.process or cli.joined):
            return False
        self.directory = tempfile.TemporaryDirectory(prefix='market-cli-', dir='/tmp')
        endpoint = str(Path(self.directory.name) / 'cli.sock')
        bound = False
        try:
            if self.stopping.is_set():
                return False
            self.owned = subprocess.Popen(
                [executable, '-c', 'features.default_mode_request_user_input=true',
                 *(['-c', 'model=' + json.dumps(model)] if model else []),
                 'app-server', '--listen', 'unix://' + endpoint],
                env={**os.environ, 'CODEX_HOME': str(cli.home)}, stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            deadline = time.monotonic() + 5
            while not Path(endpoint).exists():
                if self.stopping.is_set() or self.owned.poll() is not None or time.monotonic() >= deadline or self.stopping.wait(.1):
                    return False
            with closing(CodexAppServer(endpoint, cli=executable, client_name='ai-market-readiness')) as probe:
                info = probe.connect()
                cli._runtime_home(info)
                response = probe.request('account/read', {'refreshToken': False}, timeout=5, replay_safe=True)
                if not response.get('account'):
                    return False
                fallback = None if model else self._account_default(probe, response['account'])
            if fallback:
                # Only replace our own unbound process, before any thread is joined.
                self._stop_owned()
                bound = self._try_local(cli, executable, key, fallback)
                return bound
            with cli.client.connect_lock:
                if self.stopping.is_set() or self.key != key or cli.client.process or cli.joined:
                    return False
                cli.client.socket_path = endpoint
                cli.client.command = [executable, 'app-server', 'proxy', '--sock', endpoint]
                bound = True
            return True
        finally:
            if not bound:
                self._stop_owned()

    def status(self, cli):
        if not isinstance(cli, CliSessions):
            return True, False, ''
        if self.owned and self.owned.poll() is not None and not (self.worker and self.worker.is_alive()):
            return False, False, '工作台的 Codex CLI 服务已退出，请重新打开工作台'
        try:
            socket = Path(cli.client.socket_path).stat()
        except FileNotFoundError:
            return True, False, ''  # CMB can start the runtime on the first conversation.
        except OSError:
            return False, False, '无法检查 Codex CLI 共享服务'
        key = (socket.st_dev, socket.st_ino, socket.st_ctime_ns)
        if key != self.key:
            self.key, self.last, self.checked = key, None, 0
        if (self.last is None or time.monotonic() - self.checked >= 45) and not (self.worker and self.worker.is_alive()):
            self.worker = threading.Thread(target=self.probe, args=(cli, key), daemon=True)
            self.worker.start()
        if self.last is None:
            return False, True, '正在检查 Codex CLI 共享服务授权'
        return not self.last, False, self.last

    def probe(self, cli, key):
        try:
            executable = _local_cli(cli.home, cli.configured_cli)
            with closing(CodexAppServer(cli.client.socket_path, cli=executable, client_name='ai-market-readiness')) as probe:
                probe.connect()
                response = probe.request('account/read', {'refreshToken': False}, timeout=15, replay_safe=True)
            reason = '' if response.get('account') or response.get('requiresOpenaiAuth') is False else '共享服务未登录，请检查 Codex CLI'
            if reason and self._try_local(cli, executable, key):
                reason = ''
        except (OSError, AppServerError, ValueError) as error:
            message = str(error).lower()
            reason = ('Codex CLI 共享服务授权失败，请恢复共享服务'
                      if '401' in message or 'unauthorized' in message else '无法连接 Codex CLI 共享服务')
        if key == self.key:
            self.last, self.checked = reason, time.monotonic()


def session_requests(detail, provider):
    pending = detail.get('requests') or detail.get('session', {}).get('requests') or []
    turns = detail.get('turns') or []
    if provider != 'codex' or not turns:
        return pending
    # CMB also reconstructs optional async cards from completed history. A card
    # from a previous turn must not block or answer on behalf of the current one.
    latest = turns[-1].get('turnId') or turns[-1].get('id')
    if not latest:
        return pending
    return [row for row in pending if row.get('method') != 'bridge/requestUserInputAsync'
            or not str(row.get('id')).startswith('async:')
            or str(row['id']).startswith(f'async:{latest}:')]


def session_prompt(native, provider, surface, detail, sid):
    if not native:
        return None
    if provider == 'claude' and surface == 'desktop':
        session = detail.get('session') or {}
        if (session.get('id') != sid or session.get('backend') not in ('code', 'cowork')
                or native.get('tool') != 'AskUserQuestion' or native.get('needsInput') is not True):
            return None
    return mobile_prompt(native, provider)


def mobile_prompt(request, provider):
    identifier = request.get('id')
    if not isinstance(identifier, (str, int)):
        return None
    result = {'id': str(identifier)}
    params = (request.get('input') if provider in ('claude', 'deepseek') else request.get('params')) or {}
    if not isinstance(params, dict):
        return None
    method = request.get('method')
    is_question = (provider in ('claude', 'deepseek') and request.get('needsInput') is True or provider == 'codex'
                   and request.get('supported') and method in ('item/tool/requestUserInput', 'tool/requestUserInput', 'bridge/requestUserInputAsync'))
    if is_question:
        questions = []
        for row in params.get('questions') or []:
            if not isinstance(row, dict) or not isinstance(row.get('question'), str) or not row['question'].strip():
                return None
            key = row.get('id') or (row['question'] if provider == 'claude' else None)
            if not isinstance(key, str) or any(q['id'] == key for q in questions):
                return None
            questions.append({**{k: row[k] for k in ('question', 'header', 'detail', 'multiSelect') if k in row},
                              'id': key, 'options': [{k: item[k] for k in ('label', 'description') if k in item}
                                                     for item in row.get('options') or [] if isinstance(item, dict)]})
        return {**result, 'kind': 'question', 'title': 'Agent 需要你回答', 'questions': questions} if questions else None
    if provider == 'deepseek' and request.get('needsInput') is False:
        reason = params.get('reason')
        tool = request.get('tool')
        if not isinstance(reason, str) or not reason.strip() or not isinstance(tool, str) or not tool.strip():
            return None
        summary = tool + '\n' + reason
        if len(summary.encode('utf-16-le')) > 600:
            return None  # Never authorize a truncated operation.
        return {**result, 'kind': 'approval', 'title': '允许本次操作？', 'reason': summary}
    if provider == 'claude' and request.get('tool') == 'Bash':
        command = params.get('command')
    elif provider == 'codex' and request.get('supported') and method == 'item/commandExecution/requestApproval':
        choices = params.get('availableDecisions')
        if choices and ('accept' not in choices or 'decline' not in choices):
            return None
        command = params.get('command')
        if isinstance(command, list) and all(isinstance(word, str) for word in command):
            command = shlex.join(command)
        if isinstance(command, str) and isinstance(params.get('cwd'), str):
            command = params['cwd'] + '\n' + command
    else:
        return None
    if isinstance(command, str) and command.strip() and len(command.encode('utf-16-le')) <= 600:
        return {**result, 'kind': 'approval', 'title': '允许运行命令？', 'reason': command}
    return None


def create_server(desktop, token):
    lock = threading.RLock()
    uploads = DesktopUploads(desktop.data_dir)
    selections = {}
    claude_cli_ready = False
    codex_cli = CodexCliReadiness()

    def services():
        if read_record(desktop.data_dir / 'gateway-control.json'):
            raise ValueError('CMB 网关正在管理客户端，请先停止该网关再连接工作台')
        bridge, sessions = desktop.local_services()
        sessions.gateway_running = True
        return bridge, sessions

    def snapshot(bridge, sessions):
        nonlocal claude_cli_ready
        # A running native host does not imply this controller has joined it.
        # Only attach to an existing verified host, never initialize or launch.
        if sessions.enabled('codex') and bridge.desktop_connection_ready() is False:
            try:
                if hosted_endpoint(bridge.codex_home):
                    bridge.ipc.connect(deadline=time.monotonic() + 2)
            except (IPCError, OSError, ValueError, KeyError, TypeError):
                pass  # Keep CMB's unavailable state and explicit recovery path.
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
                checking = provider == 'claude' and bool(sessions.adapters['claude'].cli.auth_refreshing)
                if provider == 'claude' and (not checking or not installed):
                    claude_cli_ready = bool(installed and claude_cli.get('cliAuthReady'))
                configured = bool(codex_local.get('configured')) if provider == 'codex' else claude_cli_ready
                if provider == 'codex':
                    running = any(getattr(session, 'runtime', '') == 'cli' and getattr(session, 'connected', False) for session in list(bridge.live.values()))
                else:
                    running = any(owned.process.poll() is None for owned in sessions.adapters['claude'].cli.owned.values())
                connected = installed and configured and bool(row.get('enabled'))
                runtime_reason = ''
                if provider == 'codex' and connected:
                    connected, checking, runtime_reason = codex_cli.status(bridge.cli_sessions)
                available = connected
                if available:
                    reason = ''
                elif runtime_reason:
                    reason = runtime_reason
                elif not installed:
                    reason = '未检测到 CLI 运行时'
                elif checking:
                    reason = '正在检查账号配置'
                elif not configured:
                    reason = '请在原 CLI 完成登录或 API 配置'
                else:
                    reason = '控制器尚未接入此 CLI'
            else:
                checking = False
                if provider == 'codex':
                    row = codex_local
                    checking = row.get('connectionState') == 'connecting' or row.get('reason') == '正在检查账号配置'
                installed = bool(row.get('installed'))
                configured = bool(row.get('configured'))
                if provider == 'claude':
                    configured = bool(sessions.adapters['claude'].status().get('connected') or sessions.config.get('verified', {}).get('claude'))
                connected = installed and configured and bool(row.get('connected')) and bool(row.get('enabled'))
                running = bool(row.get('mainRunning', row.get('running')))
                available = connected
                reason = '' if available else row.get('reason', '')
            rows.append({**agent, 'installed': installed, 'configured': configured, 'connected': connected,
                         'running': running, 'available': available, 'checking': checking, 'enabled': selections.get(agent['id'], True),
                         'reason': reason, 'setupStatus': row.get('setupStatus', ''),
                         'canInitializeDesktop': bool(provider == 'codex' and surface == 'desktop' and row.get('canInitializeDesktop')),
                         'confirmTaskState': bool(provider == 'codex' and surface == 'desktop' and row.get('confirmTaskState')),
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
                action = {'agent.status': 'status', 'session.create': 'create', 'session.read': 'detail', 'session.prepare': 'prepare', 'session.send': 'send', 'session.stop': 'stop', 'session.upload': 'upload', 'session.respond': 'respond'}.get(action, action)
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
                        writable = workspace.is_dir() and os.access(workspace, os.R_OK | os.W_OK | os.X_OK)
                        result = {**result, 'connected': result['connected'] and writable,
                                  'available': result['available'] and writable,
                                  'reason': result['reason'] or ('' if writable else '默认工作目录不存在或不可访问'),
                                  'workspace': {'exists': workspace.is_dir(), 'writable': writable},
                                  'capabilities': {**result['capabilities'], 'create': True, 'read': True, 'send': True}}
                    elif action == 'scan':
                        sessions.scan()
                        result = snapshot(bridge, sessions)
                    elif action == 'initialize-desktop':
                        confirmation = {'requestId', 'confirmed', 'tasksConfirmed'}
                        if (agent_id != 'codex' or not confirmation <= set(body)
                                or set(body) - confirmation - {'acknowledgeUnavailable'}
                                or body.get('confirmed') is not True or body.get('tasksConfirmed') is not True):
                            raise ValueError('请先在工作台确认 Codex 桌面任务状态和重启')
                        sessions.toggle_client({'provider': provider, 'enabled': True, 'initializeDesktop': True, **body})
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
                        if provider == 'codex' and body['enabled'] is True:
                            # Use CMB's guarded native startup, including a cold App.
                            sessions.toggle_client(options, startup=True)
                        else:
                            sessions.toggle_client(options)
                        result = snapshot(bridge, sessions)
                    elif provider not in ('codex', 'deepseek', 'claude'):
                        raise ValueError('未知 Agent')
                    elif action == 'prerequisites':
                        result = sessions.adapters['claude'].prerequisites()
                    elif action == 'respond':
                        sessions.require_enabled(provider)
                        sid = request['sid']
                        if provider == 'codex':
                            if bridge.store.get(sid).get('origin') != surface:
                                raise ValueError('此请求不属于所选 Codex 入口')
                            detail = bridge.view(sid, background=True)
                        elif provider == 'deepseek' or (provider == 'claude' and sessions.adapters['claude'].cli.contains(sid) == (surface == 'cli')):
                            detail = sessions.call(provider, 'detail', sid)
                        else:
                            raise ValueError('请在原应用处理此请求')
                        pending = session_requests(detail, provider)
                        native = next((row for row in pending if str(row.get('id')) == body.get('requestId')), None)
                        prompt = session_prompt(native, provider, surface, detail, sid)
                        if not prompt:
                            raise ValueError('原会话中的请求已处理、过期或不支持在手机操作')
                        if prompt['kind'] == 'approval':
                            decision = body.get('decision')
                            if decision not in ('accept', 'decline'):
                                raise ValueError('请选择本次允许或拒绝')
                            response = {'decision': decision}
                        else:
                            answers = body.get('answers')
                            if (not isinstance(answers, dict) or set(answers) != {q['id'] for q in prompt['questions']}
                                    or any(not isinstance(v, list) or not v or any(not isinstance(x, str) or not x.strip() or len(x) > 20000 for x in v)
                                           for v in answers.values())):
                                raise ValueError('请提交每道题的有效答案')
                            response = {'answers': answers} if provider == 'codex' else {
                                'decision': 'accept', 'answers': {key: {'answers': value} for key, value in answers.items()}}
                        if provider == 'codex':
                            result = bridge.respond(sid, native['id'], response) or {}
                        else:
                            result = sessions.call(provider, 'respond', sid, {'id': body.get('operationId'), 'requestId': native['id'], **response})
                    elif action == 'prepare':
                        sessions.require_enabled(provider)
                        if provider == 'codex':
                            bridge.activate(request['sid'])
                        else:
                            sid = request['sid']
                            if provider == 'claude' and surface == 'cli' and not sessions.adapters['claude'].cli.contains(sid):
                                raise ValueError('此会话不属于本机 Claude Code CLI')
                            detail = sessions.call(provider, 'detail', sid)
                            capabilities = detail.get('capabilities') or {}
                            if capabilities.get('send') is False:
                                if capabilities.get('resume') is not True:
                                    raise ValueError(detail.get('notice') or '会话尚不可发送，请在原客户端检查')
                                resumed = sessions.call(provider, 'resume', sid, {'id': str(uuid.uuid4())})
                                if resumed.get('status') in ('unknown', 'blocked', 'failed'):
                                    raise ValueError(resumed.get('message') or '会话恢复未完成，请在原客户端检查')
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
                        if (provider == 'claude' and action not in ('create', 'list')
                                and sessions.adapters['claude'].cli.contains(request.get('sid')) != (surface == 'cli')):
                            raise ValueError('此会话不属于所选 Claude 入口')
                        if action == 'send' and body.get('attachments'):
                            identifiers = body.pop('attachments')
                            if provider == 'deepseek' or (provider == 'claude' and surface == 'cli'):
                                # These local sessions receive images natively. Keep document locations
                                # scoped to the verified session and out of JSON chat envelopes.
                                scope = uploads.scope(provider, request['sid'])
                                rows = uploads.store.resolve(scope, identifiers)
                                identifiers = [row['id'] for row in rows if row.get('image')]
                                documents = [row for row in rows if not row.get('image')]
                                if documents:
                                    paths = [str(Path(row['localPath'])) for row in documents]
                                    if any('\n' in value or '\r' in value for value in paths):
                                        raise ValueError('附件路径无效')
                                    body['text'] = body.get('text', '') + '\n\n附件：\n' + '\n'.join(paths)
                            images, files = uploads.resolve(provider, request['sid'], identifiers) if identifiers else ([], [])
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
                    tasks = None
                    if provider == 'deepseek' and (result.get('capabilities') or {}).get('tasks'):
                        try:
                            tasks = [{'id': row['id'], 'status': row.get('status')}
                                     for row in sessions.call(provider, 'tasks', request['sid'], {}).get('tasks', [])
                                     if row.get('id', '').startswith(('child:', 'job:'))]
                        except Exception:
                            # Older native bridges may not expose background jobs.
                            tasks = None
                    turns = result.get('turns') or []
                    native_messages = result.get('messages') or [message for turn in turns for message in turn.get('messages', [])]
                    turn = turns[-1] if turns else {}
                    turn_id = turn.get('turnId') or turn.get('id')
                    answer_rows = turn.get('messages')
                    if answer_rows is None:
                        linked = any(row.get('turnId') is not None for row in native_messages)
                        if turn_id and linked:
                            answer_rows = [row for row in native_messages if str(row.get('turnId')) == str(turn_id)]
                        else:
                            last_user = max((i for i, row in enumerate(native_messages)
                                             if row.get('role', row.get('author')) == 'user'), default=-1)
                            answer_rows = native_messages[last_user + 1:]
                    assistant_rows = [row for row in answer_rows if row.get('role', row.get('author')) in ('assistant', 'agent', 'bot') and row.get('text')]
                    assistant = next((row for row in reversed(assistant_rows) if row.get('phase') == 'final_answer'),
                                     assistant_rows[-1] if assistant_rows else {})
                    messages = [{'id': row.get('id'), 'role': row.get('role', row.get('author', '')), 'text': row.get('text', '')} for row in native_messages]
                    fingerprint = str(turn_id) if turn_id else json.dumps([assistant.get('id'), assistant['text']], ensure_ascii=False) if assistant else ''
                    pending = session_requests(result, provider)
                    prompt = session_prompt(pending[0], provider, surface, result, request.get('sid')) if pending else None
                    input_reason = None
                    if provider == 'claude' and surface == 'cli':
                        if any(row.get('needsInput') is True for row in pending):
                            input_reason = 'Claude Code 正在等待你回答问题'
                        elif any(row.get('tool') == 'Bash' for row in pending):
                            input_reason = 'Claude Code 正在等待你确认 Bash 命令的执行权限'
                    result = {'id': request.get('sid'), 'messages': messages, 'ready': result.get('status') != 'notLoaded' and not result.get('connecting') and not result.get('loadingHistory'), 'readinessReason': result.get('connectionError') or '会话仍在加载，请在原客户端检查会话连接',
                              **({'tasks': tasks} if tasks is not None else {}),
                              'answer': {'text': assistant.get('text', ''), 'fingerprint': fingerprint,
                                         'complete': turn.get('status') == 'completed', 'failed': turn.get('status') in ('failed', 'error', 'interrupted', 'aborted', 'cancelled')},
                              'waitingForInput': bool(pending),
                              'busy': provider == 'deepseek' and (result.get('session', {}).get('status') in ('active', 'running') or turn.get('status') in ('inProgress', 'running')),
                              **({'pendingInput': prompt} if prompt else {}),
                              **({'inputReason': input_reason} if input_reason else {})}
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

    class Server(ThreadingHTTPServer):
        def server_close(self):
            super().server_close()
            codex_cli.close()

    return Server(('127.0.0.1', 0), Handler)


if __name__ == '__main__':
    config = json.loads(sys.stdin.readline())
    desktop = Desktop(config['dataDir'])
    server = create_server(desktop, config['token'])
    print(json.dumps({'endpoint': 'http://127.0.0.1:' + str(server.server_port)}), flush=True)
    signal.signal(signal.SIGTERM, lambda *_: threading.Thread(target=server.shutdown, daemon=True).start())
    try:
        server.serve_forever()
    finally:
        server.server_close()
        desktop.close_local()
