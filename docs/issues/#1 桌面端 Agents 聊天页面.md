# #1 桌面端 Agents 聊天页面

- 状态：待人工验证（实现与自动验证完成，尚未交付）
- 分支：`feature/1-desktop-agents-chat`
- 来源：用户于 2026-12-04 提出「考虑桌面端也增加手机 Agents 聊天页面」。
- 外部 Issue：无；本编号为项目本地需求编号。

## 背景与本期范围

桌面工作台增加 Agents 聊天页面，按手机当前实际已有能力对齐。用户于 2026-12-04 决定「手机做到那步，电脑就做到那步，其他没什么补充的。」独立聊天入口和左右分栏为桌面适配，保留 Agent 管理页。复用现有服务端 Agent/会话归属、消息保留及本地未读语义，不新增跨端产品规则。

新增 AI 能力仍通过可复用插件提供；本期只扩展通用传输、持久化和展示，不在客户端硬编码能力编排。审批与问题必须由用户明确操作，并绑定原服务端待办；不绕过权限。

## 现有实现与依赖

- 桌面 `src/index.html`、`src/renderer.js` 目前为 Agent、人设和设置等管理界面；Electron `main.ts` 已有管理 IPC，可复用目录与状态展示，尚无聊天页面及聊天收发 IPC。
- 手机 `agent/index.vue`、`agent/chat.vue` 与 `services/agent-link.ts` 已有好友入口、历史读取、长轮询及按 Agent 收发；可复用协议与交互经验，uni-app 组件和本地存储不能直接视为 Electron 通用实现。
- `servers/agent-link/src/server.ts` 的 `/api/messages` 与 `/api/messages/wait` 使用手机配对鉴权；`/api/host/send` 是宿主向手机发送消息，且要求已配对手机，不能直接作为桌面用户发问入口。桌面需明确独立于手机配对的本机身份与通用会话访问路径，不把手机 token 暴露给渲染层。
- 历史按 Agent 过滤已有基础，但消息历史、Work 会话、未读和手机本地通话记录不是同一存储；现有实现不能证明双端完整同步。建议复用服务端持久化与 Work 能力，先明确会话归属再设计增量接口，避免另建 AI 编排。
- 人工草稿 `docs/_features/v0.0.1/main.md` 主要涉及 Agent 管理、手机连接与人设，作为背景只读；本期不承接其中其他待办。需保留既有管理入口和配对行为。

## 工作项

| ID | 类型 | 内容 | 建议验收标准 | 状态 |
| --- | --- | --- | --- | --- |
| feat-01 | feat | 独立聊天入口、Agent 列表与文本交互 | 左右分栏选择 Agent；文本/表情、历史、处理与接收状态、来源、复制与页面内删除可用；切换不串消息且保留草稿；管理入口保留 | 已实现，待人工验证 |
| feat-02 | feat | 图片、文件与短语音 | 图片选择上传预览、文件选择上传保存、录音发送和播放；失败明确反馈，取消不发送，切换时释放录音 | 已实现，待人工验证 |
| feat-03 | feat | 语音通话与本地记录 | 复用既有语音票据与 WebRTC；按选定 Agent 通话、静音/挂断；取消及失败关闭媒体；本机最多保留 200 条元数据 | 已实现，待人工验证 |
| feat-04 | feat | 审批与问题答复 | 展示原待办，支持允许/拒绝及单选/多选/自定义回答/跳过；校验所属 Agent；过期及已处理不重复执行 | 已实现，待人工验证 |

## 待决策与结论

- Q1—Q3：历史问题为入口布局、跨端历史及能力范围；已由 D1 回答，不再阻塞开发。
- D1｜关联 Q1—Q3｜用户决定（总控转交原话）｜按手机当前实际已有 Agents 聊天能力对齐，附件、语音和确认若已实现则纳入；未实现或预留不计为已有。替代初稿“先文本与历史”的建议。独立入口/左右分栏为可逆布局选择；历史复用服务端现有归属规则。依据：用户原话「手机做到那步，电脑就做到那步，其他没什么补充的。」下一步：按下表实施、验证与自审；重评条件：发现真实能力冲突或现有服务端归属无法承接。

### 手机能力盘点与桌面验收映射

| 手机当前代码能力 | 实现与验证边界 | 桌面本期 |
| --- | --- | --- |
| Agent 好友、文本/表情、历史/来源/接收状态、复制与页面内删除 | 已有代码，依赖实际 Agent/模型接入 | 对齐；不改变宿主会话归属与历史保留 |
| 图片选择上传预览、短语音录制发送播放 | App/H5 有实现，真实麦克风和媒体往返待本期人工验收 | 对齐；桌面使用本机媒体接口 |
| 文件选择上传与打开 | H5 已实现；App 仍提示待接入 | Electron 支持选择与保存，不整体排除文件能力 |
| 语音通话、静音/挂断、当前转写与本地记录 | H5 WebRTC 与 App 原生均有实现；本期桌面实机音频待验证 | 复用服务端票据与现有通话协议；不承诺完整转写归档 |
| 审批与多题单选/多选/填空/跳过 | 全局 watcher 与 PromptHost 已实现，权限取决于服务端原待办 | 全局提醒并答复原待办，不代答 |
| 位置、视频播放、App 文件选择、完整通话内容留存 | 预留或未实现 | 不扩充这些能力 |
| 扫码配对、解除手机绑定 | 手机专属连接管理 | 桌面使用独立宿主身份；已有 Agent 管理页保留配对管理 |

## 验证与交付

- 2026-12-04：完成草稿、现有代码及历史资料静态核对；本地 main 与本分支起点均为 `a6a358548f9d6cde40eb5b0ff3d0cbad7fb43a15`。未 fetch，未声称已核验远程最新 main。
- worktree：`.local/dev-control/issue-1-desktop-agents-chat`，已绑定本需求会话；正式编号为 #1，#28 为已纠正的误编号，#27 测试不计正式编号。
- 首轮立项仅提交本文档；初稿 Q1—Q3 后续已由 D1 回答。未运行应用、未做业务测试或人工验收；后续验证需覆盖无手机配对、多 Agent 隔离、文本收发、断连恢复及最终确定的历史规则。
- 参考实现：`applications/call-phone-uni/src/pages/agent/index.vue`、`applications/call-phone-uni/src/pages/agent/chat.vue`、`applications/call-phone-uni/src/services/agent-link.ts`。
- 桌面入口：`applications/workbench/src/index.html`、`applications/workbench/src/renderer.js`、`applications/workbench/electron/main.ts`。
- 参考资料：[手机聊天体验后续](mobile-chat-followups-2026-12-01.md)、[桌面工作台现有设计](desktop-workbench-v2.md)。手机旧验收目标仅供参考，不能替代当前实现核对。

## 技术准备（2026-12-04，范围答复前的分析记录）

以下为静态分析得到的建议，不代替 Q1—Q3 的用户结论。

- **独立身份**：`applications/workbench/electron/services.ts` 已生成随机宿主 token，并由主进程通过 `link.localEndpoint` 调用本机 agent-link；`preload.ts` 已有固定 IPC 桥。建议沿用主进程持有凭据的方式，新增受限的聊天 IPC，校验 Agent 与输入；渲染层只收消息和状态，不读取 token、不自行指定目标地址。不复用手机配对身份，不创建新插件编排。
- **最小收发链路**：在 agent-link 的宿主鉴权下提供通用用户消息提交及双向历史/增量读取，复用 `PhoneStore`、`AgentRegistry` 和既有 inbox → `AgentLinkClient` → `ChatService` → `plugins/conversation-router` 链路；桌面不能直接把用户输入当作 `/api/host/send` 的助手回复。回复入库需解除“必须有手机配对”的耦合，同时保持手机接口鉴权不变；这是通用传输调整，并非新增能力专属路由。具体接口命名待实现设计。
- **历史与会话边界**：`PhoneStore` 当前以原子 JSON 文件保存所有 Agent 的消息，全局最多 500 条、7 天，不能承诺无限历史；`clientId` 去重目前仅比较方向与 ID，需评估 Agent/来源隔离。`TaskStore` 保存任务，不是完整聊天历史；`adapters/controller.ts` 保存按工作目录关联的宿主 session ID，不能等同于消息库。若 Q2 选择独立会话，需另行确认会话标识与适配器隔离，不能沿用共享 Agent backend 就声称隔离完成。
- **双端同步缺口**：现有手机长轮询只返回助手方向消息；挂起 waiter 未保留 Agent 过滤条件，唤醒时也只按方向读取。桌面用户消息是否回显到手机、切换 Agent 的游标与请求取消、读状态含义都需按 Q2 补齐和验证。`StoredMessage.read` 当前表示宿主已接收用户消息，不应直接充当双端用户未读。`PhoneStore.append` 返回已有记录后，HTTP 提交仍会再次调用 `onMessage`；hub 的持久游标可抑制已接受序号重放，但不能据此承诺所有入口端到端幂等。

### 可复用测试入口与计划

| 层 | 现有入口 | 实施后必要验证 |
| --- | --- | --- |
| agent-link | `npm --prefix servers/agent-link test`；`test/agent-link.test.ts`、`read-receipts.test.ts` | 无手机配对收发、宿主鉴权与手机鉴权隔离、跨 Agent 等待唤醒、用户与助手增量、重复请求、重启后历史与游标 |
| agent-hub | `npm --prefix servers/agent-hub test`；`inbox-concurrency.test.mjs`、`read-receipts.test.mjs`、`chat-source.test.mjs` | 复用插件链路、多 Agent 归属、接收回执、处理中状态、重启后不重放不确定操作 |
| 工作台 | `npm --prefix applications/workbench run build`；构建后 `node --test applications/workbench/test/startup-config.test.cjs` | 主进程桥接与服务重启；聊天 IPC 需增加针对性验证；界面另做 Electron 实际操作验收，现有入口不覆盖聊天页面 |

技术准备阶段未改业务代码、未执行业务测试，上述为当时的后续验证计划。远程 main 已成功 fetch，核对 `origin/main` 与本地 main 均为 `4b0ba8ecfe81aa67adcb9d04c106a1150d1c14a3`，仅将 main 合入需求分支，未同步 dev、未推送。该阶段进入开发的前置条件已由后续 D1 满足，技术建议仅保留适用部分，范围以 D1 及当前工作项为准。

## 当前实施与自审（2026-12-04）

- 已实现：独立聊天入口与左右分栏；Agent 历史、文本/表情、来源和接收状态、草稿、复制/页面内删除；图片、文件、短语音；通话、转写展示、静音/挂断与本地通话元数据；全局原待办答复。无手机配对仍可通过宿主身份聊天，凭据保留主进程，渲染层只有固定 IPC。
- 保留既有归属：消息库最多全局 500 条/7 天，桌面和手机读取相同 Agent 消息；宿主 backend/Work 绑定和插件路由不变，未新增跨端未读同步。手机现有长轮询仍只推助手方向，桌面发出的用户消息可在手机重新读取历史时看到；不承诺本期实现完整双端实时同步。桌面以 2 秒全量刷新读取现有有限历史，不使用手机挂起 waiter，因此不会继承其 Agent 过滤缺口。手机原 waiter 过滤问题不在本次扩大修复。
- 宿主回复经鉴权后独立持久化，不依赖当前是否存在手机配对或桌面页面，避免后台长任务结果丢失；待办创建仍要求已配对手机或近期桌面心跳。桌面提交绑定原 Agent 与待办 ID，已完成/超时/重启失活待办不可继续操作。
- R1｜对象：基线 main `4b0ba8ecfe81aa67adcb9d04c106a1150d1c14a3`、HEAD `f376b882639f2a8eecda328f6349d13bba2388f1` 与本轮实际工作区 diff（含新增文件）｜通过，待提交后核对 SHA。已重新 fetch，main 未变化；未合入 dev。
- F1｜已关闭｜录音权限申请中取消/切换可能继续录制；统一取消标识与媒体清理，模拟录音取消场景通过。
- F2｜已关闭｜刷新消息可能重建媒体导致播放中断；按消息 ID 与内容保留未变节点，媒体失败显示可重试，通话元数据按开始时间排序。
- F3｜已关闭｜后台回复与手机配对耦合、跨 Agent 相同 clientId 碰撞；回复独立保存，幂等按 Agent 隔离且重复提交不重复回调，隔离接口测试通过。
- F4｜已关闭｜重启残留 pending 及跨 Agent 待办误答；读取将失活待办标过期，服务端校验待办所属 Agent、结果保留归属，拒绝错误 Agent 与重复答复测试通过。

### 有效验证

- `npm --prefix servers/agent-link run build`、工作台 `npm run build`、聊天与主 renderer 语法检查、`git diff --check` 通过。
- `npm --prefix servers/agent-link test`：25 项通过，包括新增无配对桌面身份、消息保存/重启、幂等、手机鉴权隔离、原待办答复与过期场景；旧手机控制/音频/配对回归通过。
- `npm --prefix servers/agent-hub test`：42 项通过，覆盖既有会话路由、接收回执、并发、中断不重放及语音流策略。
- `node --test applications/workbench/test/chat.test.cjs applications/workbench/test/startup-config.test.cjs`：3 项通过，覆盖固定桥接、凭据保留、附件字节及真实服务启动/重启。
- 新增 `npm --prefix applications/workbench run test:chat` 入口：构建、桥接及隔离 Electron 渲染测试。真实 renderer/preload 配合模拟 IPC 验证多 Agent 切换、草稿、文字转义与发送、图片加载、文件发送、模拟录音发送/取消、审批拒绝、多选/自定义回答、模拟通话静音/挂断及失败清理；模拟媒体不等于真实设备验收。
- 已补验锁文件目标 Electron **33.4.11 / darwin-arm64**，官方清单校验值 `9c763751c280b20ec93cecdc7f369bed876fc6728863a9ba5d7435096401f048` 一致；此前 Electron 43 结果仅作补充。官方二进制直连 60 秒超时，改用锁文件同源镜像下载并核验官方 SHA256；不升级依赖。临时运行时路径 `/private/tmp/issue-1-electron-33-runtime`，标准入口复现时设置 `ELECTRON_OVERRIDE_DIST_PATH` 指向该目录。
- 初次测试因沙箱禁止本机监听而失败，提权隔离测试后通过；另一次缺少手机 ajv 依赖，通过临时链接已有依赖后完整重跑通过。测试未调用真实用户 Agent，也未读取用户聊天数据。

### 未验证与交付条件

真实 Agent/模型连续往返、实际麦克风录音与扬声器播放、真实语音服务 WebRTC 连通性/证书/系统权限、真实图片文件往返及原待办跨端竞态仍待人工验收。尚无安装包、dev 集成或发布授权，不标为已交付。根与工作台 CHANGELOG 已记录未发布变化，未准备手机包。

- R2｜实施候选 `005100a8a7df0046168872f4dc7cceeed8708c18`｜通过：提交内容与 R1 实际审查工作区一致，17 个文件仅涉及 #1 实现、针对性测试、需求及日志；hooks 已执行。临时依赖链接已移除，工作区核对干净，未推送。
- 人工验收｜实施候选 `005100a8a7df0046168872f4dc7cceeed8708c18` / 实际 dev SHA 尚无｜待总控安排。后续仅补本交付记录，不改变已测试业务输入；本分支最新提交包含此记录。
