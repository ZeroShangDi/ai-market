# Trigger 统一触发通道

通过本机服务把企微、邮件或其他渠道的一组消息交给指定桌面 Agent。一个触发器绑定一个 Agent、一个目录和一个持续会话。不同群或用户需要隔离上下文时，分别创建触发器。

## 调用链

手机配对 WS / 外部触发器 WS → Agent Link 的 Channel → Agent Hub 的 runMessage → Conversation Router → Control → 对应 Agent。手机走 Agent Link 服务，外部触发器在工作台进程直接加载同一 Channel 模块。两个入口分别鉴权，队列和会话隔离。扫码、手机控制、实时语音保持独立。

两个入口使用工作台的路由模式和模型配置。自动模式可由快模型直接答复，仅 Agent 模式保留指定 Agent 和只读查询。配置模型后，交给 Agent 的任务也会将最多 4000 字符输入及附件数交给路由模型判断是否提示。模型未配置、选择静默、输出无效或超时时，不发送固定回执。渠道不要把状态码拼成聊天回复。

## 内置集成

一个触发器只绑定一个渠道，创建时选择接入方式。

1. 在「触发器」选择名称、Agent 和工作目录。选择「企业微信智能机器人」，填写长连接模式的 Bot ID 和 Secret。
2. 先停掉使用同一机器人的其他客户端。测试连接与创建都会实际登录，可能顶掉已有连接。工作台拒绝重复绑定同一账号，包括已停用的绑定。
3. 点击「创建触发器」后查看渠道、WS 及 Agent 三项状态。工作台重新启动时自动恢复已启用的渠道。没有配置其他渠道时，仍可直接选择通用 WebSocket。
4. 要轮换密钥，先停用，点击「修改配置」，留空的字段沿用原值，验证并保存后重新启用。更换账号需要新建触发器，避免复用原会话。重新连接只重启插件。删除会撤销绑定，原 Agent 会话和本地历史不随之删除。

企微 Bot ID 和 Secret 使用系统安全存储加密，内置渠道的 WS 密钥仅在内存中生成，不支持复制。集成日志只展示最近事件和关联摘要。手机扫码仍由 Agent Link 管理。

### 扩展渠道

在 plugins 下增加插件目录，提供 trigger.json、adapter.mjs 和依赖锁文件。工作台 npm install 或 npm ci 会执行 scripts/install-integrations.cjs，若跳过脚本可单独运行 npm run postinstall。

|字段或导出|说明|
|---|---|
|id / label|唯一英文标识和选择器名称，ws 保留|
|identity|标识渠道账号的字段名，用于一对一校验|
|fields|字段数组，包含 key、label 和可选 private，创建时均必填|
|check(config)|异步验证平台连接，完成时关闭探测连接|
|start(input, report)|接收 config、localUrl、trigger、stateDir，返回停止函数|
|report|上报 event、可选 ref 和 code 以及 ready、offline 或 failed 状态，不含业务内容|

通用宿主负责进程隔离、崩溃退避、凭据和状态管理。插件可复用 plugins/trigger-runtime/transport.mjs 的鉴权、心跳、重连和请求匹配。平台订阅、消息映射、投递确认、媒体处理和卡片交互由插件负责。Agent 操作继续通过统一通道执行。

## 通用 WebSocket 基础用法

1. 在工作台「触发器」填写名称，选择已安装的 Agent 和目录，点击「创建触发器」。
2. 复制地址、ID、密钥。将后两项配置为桥接服务的环境变量 `TRIGGER_ID` 和 `TRIGGER_SECRET`。无需配对手机。
3. 将示例保存为 `bot.mjs`，用 Node.js 24 运行 `node bot.mjs "查看项目结构"`。工作台需保持运行。若 Agent 离线，已入队的请求会等待恢复。

```js
import { randomUUID } from 'node:crypto'

const { TRIGGER_ID: id, TRIGGER_SECRET: secret } = process.env
if (!id || !secret) throw new Error('缺少触发器凭据')
const requestId = randomUUID()
const socket = new WebSocket('ws://127.0.0.1:34210/v1/triggers')
const send = event => socket.send(JSON.stringify(event))

socket.onopen = () => send({ type: 'auth', id, secret })
socket.onmessage = ({ data }) => {
  const e = JSON.parse(data)
  if (e.type === 'ready') {
    send({ type: 'message', requestId, text: process.argv[2] || '你好' })
    return
  }
  if (e.requestId !== requestId) return
  if (e.type === 'reply') {
    console.log(e.text)
    send({ type: 'ack', requestId })
  } else if (e.type === 'prompt') {
    console.log('请在原 Agent 会话中处理待办', e.prompt.title)
  } else if (e.type === 'acknowledged') {
    socket.close(1000)
  } else if (e.type === 'error') {
    console.error(e.code)
    socket.close()
  }
}
socket.onerror = () => console.error('请检查工作台监听状态')
socket.onclose = ({ code }) => console.log('连接结束', code)
```

示例只演示一轮请求。长连接桥接服务还需按下文处理重连、结果确认和人工待办。

## Attributes 配置项

|名称|类型|必填|说明|
|---|---|---|---|
|name|string|是|工作台显示名，去除首尾空白后 1–60 字符|
|agentId|string|是|已安装的 Agent，不允许客户端覆盖|
|workspace|string|是|本机可读写目录，默认使用 Agent 配置|
|id|string|自动|触发器 UUID，重连使用原值|
|secret|string|自动|独立密钥，工作台列表不展示明文|

## Methods 客户端消息

每帧一个 UTF-8 JSON 对象，常规帧最大 64 KiB。建立连接后 5 秒内发送 auth，收到 ready 后再操作。请求号为 1–96 位英文字母、数字、下划线、点或短横线。

|type|字段|行为|
|---|---|---|
|auth|id、secret|每条连接认证一次|
|ping|可选 requestId|应用层探活，返回 pong|
|status|可选 requestId|查询 Agent、执行、排队和连接数|
|message|requestId、text、可选 kind 和 attachments|发送文本或附件，正文和附件至少有一项|
|download|原 requestId、id、offset|按字节偏移读取本轮结果文件|
|upload|requestId、name、mime、data|上传 Base64，返回当前触发器独享的文件 ID|
|history|可选 offset、requestId|从 0 起按接收顺序分页，每页最多 20 项|
|resume|可选 requestId|补发本触发器未确认的终态结果和当前待办，以 resumed 结束|
|ack|原 requestId|确认已消费结果，返回 acknowledged|
|cancel|原 requestId、可选 onlyQueued|撤销排队请求，运行中则请求 Control 停止。onlyQueued 为 true 时队列已变化返回 NOT_QUEUED，保留正在执行的任务|
|approval|原 requestId、待办 id、decision|人工选择 allow 或 deny|
|answer|原 requestId、待办 id、answers|提交人工回答，每个问题恰好一项|

## Events 服务端事件

|type|字段|含义|
|---|---|---|
|ready|id、online、connected、pending、running、queuedId、waiting|认证成功。online 表示 Agent 可用，connected 是本触发器连接数|
|status|online、pending、running、queuedId|状态变化推送。主动查询还包含 connected 和 waiting|
|received|requestId|新请求首次持久化，重复投递不再触发|
|queued|requestId、position|入队或重查时的等待序号，从 1 开始，不含正在执行的任务|
|waiting_agent|requestId|本次入队或重查时 Agent 离线|
|notification|requestId、text|路由模型选择发送的非终态提示，不代表后端已接收，不发送 ack|
|cancelled|requestId|任务已取消，兼容旧协议仍随后发送 error/CANCELLED，终态只处理一次|
|running|requestId|开始调度。重复请求也可能返回当前状态|
|accepted|requestId|后端确认已接收，继续等待结果|
|prompt|requestId、id、prompt|人工审批或问题，重连时重新展示有效待办|
|submitted|requestId|已收取人工答复，继续等待执行结果|
|prompt_closed|requestId、id|待办已在其他入口关闭，撤销答复按钮|
|reply|requestId、text、attachments?|本轮完整回复及可选文件元数据|
|downloaded|requestId、id、offset、data|至多 512 KiB 的 Base64 编码前数据|
|error|requestId、code|请求错误或任务失败，格式无效时请求号可能为空|
|stop_requested|requestId|已向提供方请求停止，实际中断以原会话为准|
|uploaded|requestId、file|文件元数据，使用 file.id 发送|
|history|items、total|请求内容、时间戳 at（毫秒）、状态 state、终态 result 和确认标记 ack|
|pong / resumed / acknowledged|请求携带的 requestId|探活、补发结束、确认完成|

## 示例

### 判断在线状态

```json
{"type":"status","online":false,"connected":1,"pending":2,"queuedId":"mail-42","running":null,"waiting":false}
```

此时 WS 已连接，Agent 离线，2 条任务在等待。桌面列表也显示连接数、Agent 在线状态、当前任务和排队数。WS 有协议层 Ping/Pong，每 25 秒探测。应用还可自行发送 ping。

### 图片、文件和语音消息

先发 upload，data 为标准 Base64，不带 data URL 前缀。单文件最多 20 MiB，上传帧最多 28 MiB。下面三行依次为请求、示意响应和引用文件的请求。

```jsonl
{"type":"upload","requestId":"u1","name":"note.txt","mime":"text/plain","data":"YWJj"}
{"type":"uploaded","requestId":"u1","file":{"id":"FILE_ID","name":"note.txt","mime":"text/plain","size":3}}
{"type":"message","requestId":"mail-42","text":"总结附件","kind":"file","attachments":["FILE_ID"]}
```

kind 支持 text、image、file、audio、voiceText。最多 8 个文件、合计 25 MiB。图片和文件依赖目标 Agent 的支持，部分 Agent 需要先用文字建立会话。audio 仅传一个录音文件，由桌面语音服务转成文字，voiceText 用于上游已转写的语音，直接传 text。启用语音服务且朗读内容不超过 180 字符时尝试追加 WAV，合成不可用仍返回文本。文件 ID 不能跨触发器使用。

### 人工审批和回答

将 prompt 转发给经授权的真人，仅在人作出决定后回传。不要根据提示词自动授权。原生待办由服务端绑定，外部只持有本轮临时 id。以下为两组独立示例。

```jsonl
{"type":"prompt","requestId":"r1","id":"p1","prompt":{"kind":"approval","title":"确认操作","reason":"需要写入文件"}}
{"type":"approval","requestId":"r1","id":"p1","decision":"deny"}
{"type":"prompt","requestId":"r2","id":"p2","prompt":{"kind":"question","title":"选择范围","questions":[{"id":"scope","question":"哪个目录？"}]}}
{"type":"answer","requestId":"r2","id":"p2","answers":[{"id":"scope","selected":[],"custom":"仅 docs"}]}
```

### 接收结果附件

已支持的 DS 提问或审批会等待显式答复，普通追问留在队列。DS 原生接收图片，其他文档通过当前会话的本机上传存储提供，实际访问仍取决于 Agent 权限。无法完整描述的待办需回到原会话处理。

手机和触发器从最终回复的 Markdown 链接收集本轮新建的常见文档、图片和媒体，最多 8 个、合计 25 MiB。只处理工作目录内符合类型和路径限制的普通文件，跳过旧文件、隐藏路径、敏感名称和链接文件。裸路径不触发下载。不会按客户端传来的磁盘路径读取文件。

```jsonl
{"type":"reply","requestId":"r1","text":"[说明](note.txt)","attachments":[{"id":"F","name":"note.txt","mime":"text/plain","size":5}]}
{"type":"download","requestId":"r1","id":"F","offset":0}
{"type":"downloaded","requestId":"r1","id":"F","offset":0,"data":"aGVsbG8="}
```

从 0 开始，每次按解码后字节数累加 offset，直到 size。核对原 requestId、文件 id 和偏移，全部交付后再 ack。INVALID_OFFSET 表示超出文件范围。触发器目录下 events.ndjson 用 ref 关联阶段和耗时，取 requestId 的 SHA-256 十六进制前 12 位。诊断日志不含正文和凭据。

### 断线恢复

1. 在发送前保存外部消息 ID 到 requestId 的映射。每个触发器串行处理，最多 100 条未完成请求，排队超过 24 小时过期。执行等待上限另计 24 小时，超时需核实原会话，不能推断操作被撤销。
2. 连接断开后用递增退避重新认证，发送 `{"type":"resume"}`。按 requestId 处理补发，按待办 id 去重。队列和状态可通过 history 和 status 核对。
3. 若提交回执丢失，在保留期内用相同 requestId 和原始内容重试。已有记录返回原状态或结果，不重复执行。不同内容复用同一 ID 会冲突。避免复用旧 ID，完成记录在后续入队时清理 7 天前的项目。
4. 先保存终态并完成业务侧去重，再发送 `{"type":"ack","requestId":"mail-42"}`。确认按触发器共享。相同密钥的连接都可接收实时事件，推荐一个桥接进程负责分发。
5. 工作台重启后继续未开始的任务。已开始且无法核实的写操作标为 OUTCOME_UNKNOWN，不会自动重新执行。不要把恢复结果当作再次执行的指令。

## Errors 异常处理

|code|处理建议|
|---|---|
|INVALID_MESSAGE / INVALID_FILE|检查字段、文件 ID、大小和编码|
|ID_CONFLICT / QUEUE_FULL|核对请求号，或等待队列释放|
|EXPIRED / CANCELLED|排队过期或已取消|
|STALE_PROMPT / INVALID_ANSWER|重新获取当前待办，核对问题和人工答复|
|NOT_FOUND|没有可确认的终态记录|
|STOP_UNCONFIRMED|未确认停止，检查原 Agent，会话可能仍在执行|
|UNAVAILABLE / VOICE_UNAVAILABLE|检查 Agent、目录或语音服务|
|NEEDS_USER_INPUT|回到原会话处理无法转发的待办|
|OUTCOME_UNKNOWN / AGENT_FAILED / REQUEST_FAILED|核对原会话和 history，避免重复产生外部动作|
|4401 / 4403|认证失败或触发器被删除|
|1003 / 1007 / 1009|二进制、非法 JSON 或编码、帧过大|

## Mobile 手机通道

手机通过原二维码配对，在 Agent Link 的 `/api/chat/socket` 建立 WS。首帧为 auth + 配对 token，每个调用包含 rpc 和 agent，响应携带同一 rpc 及 data 或 error。同一台电脑的多个好友共用连接。status、history、wait、message、approval、answer、cancel、ping 使用 WS。history 和 wait 用 after 游标补拉，聊天页以消息 ID 去重。手机图片、语音消息和文件先通过原 HTTP 上传，再由 WS 提交引用。

已成功使用新版 WS 的绑定会在手机保存待发文本和已上传的附件引用，恢复连接后按原请求号补交，最长 24 小时。未上传成功的原始文件需重新上传。旧工作台继续使用 HTTP。扫码、解绑、手机控制和实时语音保持原有独立入口。手机身份保留好友列表及会话路由权限，外部触发器只访问自己的固定会话。

## 安全与范围

触发器仅监听本机 IPv4 回环，拒绝带 Origin 的浏览器连接。密钥能控制该会话和答复待办，限可信服务端使用，禁止写入 URL、前端或日志。桥接程序需校验来源、发送人和待办权限，工作目录不提供操作系统沙箱。删除触发器会撤销凭据并断开连接，不保证撤回已提交的动作，也不会删除原 Agent 会话。当前不提供流式回复、多会话切换、跨机器触发器直连或独立定时任务通知。
