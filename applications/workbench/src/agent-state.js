/* One presentation contract for catalog, details and chat. Runtime readiness is not an installation check. */
(function (scope) {
  function describe(agent = {}, info = {}, remote) {
    const runtime = remote || info.link?.agents?.find(row => row.id === agent.id) || agent.runtime;
    const result = { installed: agent.installed, running: Boolean(agent.running), configured: Boolean(agent.configured), connected: false, canSend: false, tone: 'warn', label: '检查中', detail: '正在检查 Agent 连接' };
    if (!agent.id || !agent.installationKnown) return result;
    if (!agent.installed) return { ...result, tone: 'off', label: '未安装', detail: '请先安装客户端' };
    if (agent.enabled === false) return { ...result, tone: 'off', label: '已停用', detail: '在 Agent 详情启用后可发送' };
    if (info.link?.status !== 'running' || info.hub?.status !== 'running') return { ...result, label: '服务未就绪', detail: '请在服务详情检查本地消息服务' };
    if (agent.checking) return result;
    if (runtime?.state === 'error') return { ...result, tone: 'bad', label: '连接异常', detail: agent.connectHint || '控制器连接异常，请在 Agent 详情检查' };
    if (!agent.available || runtime?.state !== 'ready') return { ...result, label: '等待接入', detail: agent.connectHint || '请在原客户端完成连接后重试' };
    const onDemand = agent.surface === 'cli' && !agent.running;
    return { ...result, connected: !onDemand, canSend: true, tone: 'ok', label: onDemand ? '可发起' : '已连接', detail: onDemand ? 'CLI 按需启动 · 可发送' : '连接就绪 · 可发送' };
  }
  const contract = { describe };
  if (typeof module === 'object' && module.exports) module.exports = contract;
  else scope.AgentPresentation = contract;
})(typeof window === 'object' ? window : globalThis);
