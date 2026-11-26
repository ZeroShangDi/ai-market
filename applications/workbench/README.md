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
cd applications/workbench
npm install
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
