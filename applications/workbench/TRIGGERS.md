# Trigger 触发器

将一个可信的本机服务接入固定的桌面 Agent 会话。适用于企微机器人、邮件网关等服务端适配器。不同用户或群组需要隔离上下文时，分别创建触发器。

## 基础用法

在工作台「触发器」填写名称，选择已安装的 Agent 和工作目录，点击「创建触发器」。复制地址、ID、密钥。保持工作台运行、Agent 已连接。无需配对手机。

使用 Node.js 24 的内置 WebSocket。将 ID、密钥分别放入本机环境变量 TRIGGER_ID、TRIGGER_SECRET，保存以下示例为 bot.mjs，执行 `node bot.mjs "查看项目结构"`。

```js
import { randomUUID } from 'node:crypto'

const { TRIGGER_ID: id, TRIGGER_SECRET: secret } = process.env
if (!id || !secret) throw new Error('请配置触发器 ID 和密钥')
const socket = new WebSocket('ws://127.0.0.1:34210/v1/triggers')
const send = event => socket.send(JSON.stringify(event))
const requestId = randomUUID()
socket.onopen = () => send({ type: 'auth', id, secret })
socket.onmessage = ({ data }) => {
  const event = JSON.parse(data)
  if (event.type === 'ready') {
    send({ type: 'message', requestId, text: process.argv[2] || '你好' })
  } else if (event.type === 'reply') {
    console.log(event.text)
    socket.close()
  } else if (event.type === 'error') {
    console.error(event.code)
    socket.close()
  }
}
socket.onclose = ({ code }) => console.log('连接结束', code)
socket.onerror = () => console.error('请检查工作台监听状态')
```

## Attributes 配置项

|名称|类型|必填|说明|
|---|---|---|---|
|name|string|是|工作台名称，去除首尾空白后 1–60 字符|
|agentId|string|是|桌面已安装的 Agent|
|workspace|string|是|本机可读写的工作目录，默认选中 Agent 的目录|
|id|string|自动|触发器 UUID，重连沿用同一会话|
|secret|string|自动|独立密钥，仅通过工作台复制|

## Methods 客户端消息

每帧一个 UTF-8 JSON 对象，最大 64 KiB。连接后 5 秒内认证，收到 ready 后再发消息。客户端不能覆盖 Agent、目录或会话。

|type|必填参数|说明|
|---|---|---|
|auth|id, secret|每条连接认证一次|
|message|requestId, text|非空文本。requestId 为 1–64 位字母、数字、下划线、点或短横线，仅用于关联，不提供去重|

## Events 服务端事件

|type|字段|触发时机|
|---|---|---|
|ready|id|认证成功|
|accepted|requestId|Agent 已接收，继续等待结果|
|reply|requestId, text|本轮完整回复，可在原连接继续发下一条|
|error|requestId, code|本次请求失败，无效请求号返回 null|

```json
{"type":"message","requestId":"mail-42","text":"总结今天的项目变更"}
```
```json
{"type":"reply","requestId":"mail-42","text":"今天更新了接入文档。"}
```

## 异常处理

|code|处理方式|
|---|---|
|INVALID_MESSAGE|检查消息类型、请求号和正文|
|BUSY|同一 ID 跨连接只允许一轮执行，先排队|
|UNAVAILABLE|检查 Agent 连接和目录|
|NEEDS_USER_INPUT|回到原 Agent 会话完成人工确认或回答，WS 无审批接口|
|OUTCOME_UNKNOWN / AGENT_FAILED|核对原会话后再决定是否重试|
|4401 / 4403|认证失败 / 已删除，重新获取凭据|
|1003 / 1007 / 1009|二进制 / 非法 JSON 或编码 / 超限|

断线后重新认证，不补发历史事件。删除立即撤销凭据并断开连接，已提交的动作可能继续执行。请勿自动重发结果未知的任务。

## 企微与邮件接入

本机桥接进程先校验来源和发送人权限，再将允许的文本及唯一请求号发给触发器。维护 requestId 到原消息的映射，收到 reply 后回传原渠道。对渠道重投做去重。工作目录不限制 Agent 的系统权限，避免直接执行未经审核的邮件内容。

仅监听 IPv4 回环地址，拒绝带 Origin 的浏览器连接。密钥以本机用户权限保存在工作台数据目录，勿放入 URL、日志或前端。轮换时创建新触发器并删除旧项，新 ID 使用新会话。
