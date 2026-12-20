# AI Market Workbench

PC 端应用壳（Electron）。负责托盘、窗口、本地服务编排、状态与更新；业务大脑在 `servers/agent-hub`，不在这个仓库项目里。

## 结构

```
electron/main.ts      主进程：窗口、托盘、IPC、服务编排（后续）
electron/preload.ts   只暴露白名单 IPC
src/                  renderer（当前为状态页）
assets/               图标
```

## 运行

```sh
# 从仓库根目录开始，先构建通信与会话模块
(cd servers/agent-link && npm ci && npm run build)
(cd servers/agent-hub && npm ci && npm run build)
cd applications/workbench
npm ci
npm start
```

可选语音服务：

```sh
export VOICE_PUBLIC_URL=https://<host>.<tailnet>.ts.net:48093
export VOICE_TLS_CERT=/path/cert.pem
export VOICE_TLS_KEY=/path/key.pem
```

Workbench 会尝试启动 `servers/voice/.venv/bin/python -m voice_service.server`，并把 URL 和 host token 传给 agent-link；没有 `.venv` 时只显示 missing。

## 边界

- renderer 不直接起进程、不读数据库
- agent-hub / agent-link / voice 以独立进程运行，通过 localhost + token 通信
- 本壳不包含任务、路由、审批等业务逻辑

工作台向 `agent-link` 与 `agent-hub` 传递 Agent 目录时使用显式 `--agents-stdin` 协议，将 `{ "agents": [...] }` 作为标准输入后关闭管道。自定义头像不再放入启动参数或环境变量；读取上限 12 MiB、超时 5 秒，普通 CLI 启动不会等待标准输入。原有参数与环境变量入口继续兼容。

## CMB 统一控制器

工作台启动 `plugins/cmb-controller`，复用 CMB 的本地客户端管理和会话接口。三款 Agent 共用自动扫描、启用和真实连接状态，不需要填写网页 Cookie 或 CSRF。Agent 开关决定接入启停，停用不退出原客户端。账号登录、系统权限和初始化仍遵循 CMB 提示。

开发环境的 Claude Desktop 自动初始化还需要 CMB 的原生组件：在仓库根目录执行 `python3 servers/codex-mobile-bridge/scripts/build-client-helpers.py` 构建并自检。正式打包应随控制器提供对应平台组件。

开发环境先在 CMB 源码目录创建 `.venv`，并用该环境安装上游 `requirements-desktop.txt`（包括 Claude 无消息初始化所需的传递依赖 `cryptography`）。控制器优先使用显式 `CMB_PYTHON`，否则使用 CMB 源码目录的 `.venv/bin/python`（Windows 为 `.venv/Scripts/python.exe`）；未创建 `.venv` 时沿用 `python3`，已有但不完整的环境会明确报错。

开发环境需要 Python 3 与 `servers/codex-mobile-bridge` 本地源码；源码为独立仓库，不随本仓库提交。可通过 `CMB_PYTHON`、`CMB_SOURCE_ROOT`、`CMB_DATA_DIR` 指定已有运行环境。缺失或连接失败会显示原因。独立 CMB 网关占用相同数据目录时，须先停止该网关，避免重复控制客户端。

验证：`npm run build`、`npm --prefix ../../servers/agent-hub test`、`python3 ../../plugins/cmb-controller/test_controller.py`。运行状态不是模型收发验收结果；手机端往返、权限待办和不同客户端附件支持范围仍需逐项实测。

Agent 页面固定展示插件声明的五类入口；未安装、已连接、已启动、手机端启停分别展示。详情支持选择目录与查看异常原因。`node --test test/agents.test.cjs` 验证独立状态和全部停用的目录投影。兼容修复由控制器启动时按 `plugins/cmb-controller/patches` 中的可重现补丁核验应用，保留 CMB 自身的平台和客户端边界。

- [触发器 WebSocket 接入文档](TRIGGERS.md)
