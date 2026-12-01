# 手机控制插件

通过现有配对身份建立独立控制链路：Agent → 本插件 HTTP 宿主接口 → agent-link WebSocket → 手机 Runtime → Operator → Android。USB 仅独立核验，不用于下发动作。手机必须主动启用控制，关闭、解绑、替换连接和断线后不重发执行。

本机私有配置 `{ "baseUrl": "http://127.0.0.1:34120", "tokenFile": "/private/path/token" }`（也兼容 hostToken；不得提交凭据）。

```sh
node plugins/mobile-control/cli.mjs status --config /private/path/config.json
printf '%s' '{"operation":"action","action":{"operation":"observe","arguments":{}}}' | node plugins/mobile-control/cli.mjs execute --config /private/path/config.json
node plugins/mobile-control/cli.mjs cancel --request-id <id> --config /private/path/config.json
```

每次执行绑定 deviceId、deviceEpoch、requestId 和不超过 60 秒的 expiresAt。相同 ID 同内容在本进程返回原结果，不同内容拒绝；已接收 ID 指纹持久化，服务重启后仅返回结果未知，绝不自动再次执行。结果正文、界面和输入不写服务诊断日志或回执文件。进程内最多接收 10000 个 ID，满后拒绝新请求而非遗忘旧 ID。

`completed`/`dispatched` 都不代表业务成功，插件始终保留 `verified:false`，需随后读取界面或通过 USB 独立核验。取消只发出取消请求，原生执行中不能假称撤销；超时或断线是 unknown，不自动重放。

接口：GET `/api/host/control/status`；POST `/api/host/control/execute` 信封含 call；POST `/api/host/control/cancel` 含 requestId，均使用宿主 Bearer token。手机 WS `/api/control/socket` 使用配对 Bearer token。hello `{type:'hello',deviceId,epoch,capabilities}`，ready `{type:'ready',deviceId,deviceEpoch}`，execute `{type:'execute',requestId,deviceId,deviceEpoch,expiresAt,call}`，result `{type:'result',requestId,deviceEpoch,result}`，cancel `{type:'cancel',requestId,deviceEpoch}`。

目前宿主 token 属于已信任本机宿主，尚无按 Agent/任务的细粒度控制授权工具；在接入无人值守业务前，必须与现有待办审批按真实用户和请求绑定，不能靠提示词或测试开关代答审批。本插件不提供任意 JavaScript、自动授权或特定应用业务流程。

已完成回执的正文缓存合计最多 4 MiB。被移除的回执正文再次查询返回 `unknown/RECEIPT_DATA_EVICTED`，请求 ID 与去重指纹仍保留，不会重放动作；应重新观察当前界面核验。
