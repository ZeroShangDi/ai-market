# servers/agent-hub

控制面骨架。当前版本负责：

- 任务存储与状态 API（queued / running / waiting / done / failed / cancelled）
- 连接 `agent-link` 的宿主通道，接收手机消息并回传
- 文字回复：可接 OpenAI-compatible LLM；未配置时回 echo
- 图片/语音/文件：先确认收到，图像理解/转写/文件处理待接
- `AgentAdapter` 契约（CMB 等控制器后续实现）

不负责：手机配对、语音媒体、界面、Control 协议。

## 运行

需要先启动 `servers/agent-link`，拿到它的 host token 和地址。

```sh
# 终端 1
cd servers/agent-link
node bin/agent-link.js --port 34120

# 终端 2
cd servers/agent-hub
npm install
npm run build
AGENT_LINK_URL=http://127.0.0.1:34120 \
AGENT_LINK_HOST_TOKEN=<agent-link 打印的 host token> \
HUB_LLM_URL=https://api.deepseek.com/v1 \
HUB_LLM_API_KEY=... \
HUB_LLM_MODEL=deepseek-flash \
node dist/index.js --port 34200
```

不配 `HUB_LLM_*` 时是 echo 模式，只用于链路联调。

### 接到 CMB

```sh
export HUB_AGENT=cmb
export CMB_BASE_URL=http://127.0.0.1:8787
export CMB_COOKIE='<浏览器里 CMB 的 Cookie>'
export CMB_CSRF='<GET /api/auth 返回的 csrf>'
export CMB_PROJECT='local|directory:<已注册项目 key>'
export CMB_ENTRY=deepseek   # desktop=Codex，deepseek=DSH，claude=Claude
```

CMB 写入要求 `Origin` 和 `X-CSRF-Token`，adapter 会按 `CMB_BASE_URL` 自动生成 Origin。
`CMB_PROJECT` 用 `/api/projects` 返回的 key；CMB 创建会话前必须先在电脑 App 里注册该项目。
桌面 App 未连接/未加载会话时 CMB 返回 409，adapter 会重试，但仍需要桌面端在线。cookie/CSRF 必须由用户从已登录的 CMB 会话取得，hub 不抓取浏览器凭据。

## API

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| GET | `/health` | 无 | 存活 |
| GET | `/api/host/status` | host token | 任务数、版本 |
| GET | `/api/tasks` | host token | 任务列表 |
| POST | `/api/tasks` | host token | 创建任务 |
| GET | `/api/tasks/:id` | host token | 任务详情 |
| PATCH | `/api/tasks/:id` | host token | 更新状态/结果 |

## 下一步

- CMB `AgentAdapter`：建会话、发 prompt、流事件、审批
- 图像/语音/文件处理适配
- 任务路由、审批策略、通知与触发器
