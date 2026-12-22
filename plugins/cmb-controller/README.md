# CMB Agent 控制器

复用本机 CMB 的 Desktop、DesktopSessions 和 Bridge API，统一发现、启用与控制 Codex、DeepSeek Harness、Claude。只监听回环地址，随机端口和临时令牌由工作台管理，令牌经标准输入传入，不使用网页 Cookie/CSRF。

运行解释器由工作台按 `CMB_PYTHON`、CMB 源码目录的标准 `.venv`、系统 `python3` 顺序选择；标准 `.venv` 需安装上游 `requirements-desktop.txt`，已有但缺失解释器或不可执行的环境不自动回退。

默认复用 `servers/codex-mobile-bridge/.local`，可用 `CMB_DATA_DIR` 指定已有 CMB 数据目录，`CMB_SOURCE_ROOT` 指定 CMB 源码位置。检测到该目录有运行中的独立 CMB 网关时拒绝另建会话控制实例，避免两个控制器并发操作同一套客户端；先停止独立网关再使用工作台。

登录、系统权限与 CMB 的初始化限制继续由原客户端及 CMB 执行。被动状态刷新不启用客户端、不创建会话；启用沿用工作台 Agent 开关。文字和图片通过 CMB 的会话与附件接口转交，其他附件遵循 CMB 各客户端的支持范围。会话复用及操作结果未知时不重放消息。

## 五类入口与状态

`plugin.json` 声明 Desktop 三类以及 Codex CLI、Claude Code。工作台从插件目录读取支持清单，安装和控制状态只采信插件适配后的 CMB 结果，不自行查询 Agent 程序。CLI 与 Desktop 分别隔离路由 ID、会话文件和工作目录。

`connected` 表示控制器接口已建立或 CLI 运行时已被适配器识别，`running` 表示 CMB 观察到桌面主进程或受管理 CLI 实例在运行，`available` 另外检查账号和当前接入是否可用；`checking` 表示账号正在重新校验。CLI 支持按需启动，已连接不要求已有会话正在运行。手机好友启停是工作台自己的可见性设置，不退出 Agent，也不修改原客户端账号。

开发环境原生组件通过 CMB 自带 `scripts/build-client-helpers.py` 构建并自检。源码兼容补丁及应用边界见 `patches/README.md`。当前依赖的 CMB 是独立源码仓库，发布时仍须提供其运行时及原生组件，不能只分发插件 Python 文件。

## 统一调用协议

业务与测试共用 `AgentControlClient`：`agent.status`、`session.create/prepare/read/send/upload/stop`，请求只以 `agentId` 路由。CMB 原始会话结构、CLI 创建方式、首次消息隐式发送和回复完成状态均在本适配器规范化。测试流程不直接访问 CMB 文件、网页接口或原始事件。

`session.prepare` 是发送前显式操作：Codex 复用 CMB 的 `Bridge.activate`，只激活指定会话；普通状态刷新、历史读取和测试结果轮询不会激活或跳转会话。实际发送继续通过同一统一接口，不走单独的测试通道。

## 已有连接与原生提问

工作台启动后，控制器只对已启用且原生端点身份核验通过的 Codex Desktop 建立 IPC 连接。没有现成端点时仍保留手动初始化和任务状态确认。状态查询不触发桌面重启。

macOS 上，如果本机账号已配置而共享 CLI 明确返回未登录，控制器可在没有已接管会话时启动独立的本地 app-server。使用同一 CODEX_HOME，独立 Unix 套接字，仅为此进程打开默认模式提问。核对运行目录和登录状态后才绑定，关闭工作台时只回收自有进程。共享服务拒绝授权或不可达时仍报错。已有正常共享服务沿用其原生提问配置。

| 入口 | 原生提问 | 手机审批范围 |
| --- | --- | --- |
| Codex Desktop / CLI | 支持的 requestUserInput 请求 | 支持本次允许或拒绝的命令执行请求 |
| Claude Desktop | Code / Cowork 原生 AskUserQuestion（Code 已实测） | 暂留原客户端 |
| Claude Code | AskUserQuestion | Bash 命令 |
| DeepSeek Harness | user-questions | 暂留原客户端 |

所有答复先重新核对原会话中仍存在的请求和题目 ID。审批不会由模型代答。

## Codex CLI 会话恢复

控制器将历史回合重建的异步问题与当前回合分开，读取和回答使用同一筛选条件。同步请求和权限审批不按历史回合过滤。工作台重连后，下次发送前会先处理当前仍在等待的可交互请求，诊断不代答。

仅在工作台自行启动、尚未绑定会话的本机进程中，若 ChatGPT 账号使用内置 OpenAI 提供方，且完整模型目录不含配置模型，则使用目录标明的默认模型重新启动该独立进程。不会改写全局配置或重试已经提交的消息。
