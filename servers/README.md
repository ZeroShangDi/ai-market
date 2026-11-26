# servers

独立后端服务。与 `container/`（客户端壳与验收）、`applications/`（手机应用）并列。

| 服务 | 状态 | 说明 |
| --- | --- | --- |
| `agent-link/` | 已落地 | 局域网 Agent 配对、二维码、token、消息与交互（审批/选择/填空），TypeScript npm 包 |
| `agent-hub/` | 已建壳 | 控制面：任务存储/状态 API、AgentAdapter 契约；路由/审批/触发器后续 |
| `voice/` | 已抽出 | 独立媒体服务：WebRTC / VAD / ASR / TTS / ticket；不碰任务、历史、Control |
| `codex-mobile-bridge/` | 本地子仓库 | 独立 git 仓库，已从 `ai-workflow/codex-control` 移入；不提交内容，仅供本地引用 |

原则：服务只暴露稳定的 HTTP/WS 契约；宿主插件（DSH、Codex 等）作为客户端接入，不在插件里复制业务实现。
