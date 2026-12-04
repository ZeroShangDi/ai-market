# #1 桌面端 Agents 聊天页面

- 状态：待决策（首轮分析完成，未开始开发）
- 分支：`feature/1-desktop-agents-chat`
- 来源：用户于 2026-12-04 提出「考虑桌面端也增加手机 Agents 聊天页面」。
- 外部 Issue：无；本编号为项目本地需求编号。

## 背景与本期范围

希望在桌面工作台中也能使用类似手机端的 Agents 聊天页面，直接选择 Agent 并进行对话。当前仅登记需求；下列工作项与验收标准为建议，确认一期范围后再进入开发。

现有桌面 Agent 页面承担安装、启停、连接和工作目录管理；手机端已有 Agent 会话列表和聊天详情。优先复用现有 Agent 目录、消息协议、会话与 Work 能力，适配桌面布局；具体复用边界需要进一步分析，不直接照搬手机组件。

一期建议覆盖会话入口、列表、文本聊天及必要状态展示。跨端历史共享、附件、语音与确认操作的范围待定。新增 AI 能力仍通过可复用插件提供，客户端仅承载通用展示、传输与交互；服务端权限和待办绑定遵循现有规则。

## 现有实现与依赖

- 桌面 `src/index.html`、`src/renderer.js` 目前为 Agent、人设和设置等管理界面；Electron `main.ts` 已有管理 IPC，可复用目录与状态展示，尚无聊天页面及聊天收发 IPC。
- 手机 `agent/index.vue`、`agent/chat.vue` 与 `services/agent-link.ts` 已有好友入口、历史读取、长轮询及按 Agent 收发；可复用协议与交互经验，uni-app 组件和本地存储不能直接视为 Electron 通用实现。
- `servers/agent-link/src/server.ts` 的 `/api/messages` 与 `/api/messages/wait` 使用手机配对鉴权；`/api/host/send` 是宿主向手机发送消息，且要求已配对手机，不能直接作为桌面用户发问入口。桌面需明确独立于手机配对的本机身份与通用会话访问路径，不把手机 token 暴露给渲染层。
- 历史按 Agent 过滤已有基础，但消息历史、Work 会话、未读和手机本地通话记录不是同一存储；现有实现不能证明双端完整同步。建议复用服务端持久化与 Work 能力，先明确会话归属再设计增量接口，避免另建 AI 编排。
- 人工草稿 `docs/_features/v0.0.1/main.md` 主要涉及 Agent 管理、手机连接与人设，作为背景只读；本期不承接其中其他待办。需保留既有管理入口和配对行为。

## 工作项

| ID | 类型 | 内容 | 建议验收标准 | 状态 |
| --- | --- | --- | --- | --- |
| feat-01 | feat | 桌面聊天入口与 Agent 会话列表 | 可进入聊天、选择 Agent，显示名称、最近消息及连接状态；无手机配对时也可使用桌面聊天，保留现有管理能力 | 待确认 |
| feat-02 | feat | 聊天详情与文本收发 | 可发送文本并查看回复、处理中和失败状态，切换 Agent 时消息归属正确；断连与失败有明确反馈，恢复后不重复投递 | 待确认 |
| feat-03 | feat | 历史与跨端会话规则 | 按确认规则验证重启恢复、历史归属、双端发送与未读变化；不串 Agent、不重复展示 | 待确认 |

## 待决策与结论

- Q1：桌面聊天入口如何组织？建议独立聊天入口，保留现有 Agent 管理页，采用左侧会话列表与右侧聊天详情；具体导航与布局待确认。
- Q2：手机与桌面是否共享同一会话及历史？建议同一电脑下按 Agent 共享文字历史；需用户确认是否共享同一 Work 会话，以及双端发送、未读与状态同步预期，不能默认已有完整同步能力。
- Q3：一期是否仅包含文本与历史？建议附件、语音通话及人工确认等能力分别评估后确定，避免默认承诺手机全功能对齐。

## 验证与交付

- 2026-12-04：完成草稿、现有代码及历史资料静态核对；本地 main 与本分支起点均为 `a6a358548f9d6cde40eb5b0ff3d0cbad7fb43a15`。未 fetch，未声称已核验远程最新 main。
- worktree：`.local/dev-control/issue-1-desktop-agents-chat`，已绑定本需求会话；正式编号为 #1，#28 为已纠正的误编号，#27 测试不计正式编号。
- 本轮仅提交本文档；Q1—Q3 待用户决定，工作项尚未开发就绪。未运行应用、未做业务测试或人工验收；后续验证需覆盖无手机配对、多 Agent 隔离、文本收发、断连恢复及最终确定的历史规则。
- 参考实现：`applications/call-phone-uni/src/pages/agent/index.vue`、`applications/call-phone-uni/src/pages/agent/chat.vue`、`applications/call-phone-uni/src/services/agent-link.ts`。
- 桌面入口：`applications/workbench/src/index.html`、`applications/workbench/src/renderer.js`、`applications/workbench/electron/main.ts`。
- 参考资料：[手机聊天体验后续](mobile-chat-followups-2026-12-01.md)、[桌面工作台现有设计](desktop-workbench-v2.md)。手机旧验收目标仅供参考，不能替代当前实现核对。

## 技术准备（2026-12-04，待产品决定后实施）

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

本轮未改业务代码、未执行业务测试，上述为后续验证计划。远程 main 已成功 fetch，核对 `origin/main` 与本地 main 均为 `4b0ba8ecfe81aa67adcb9d04c106a1150d1c14a3`，仅将 main 合入需求分支，未同步 dev、未推送。进入开发的条件：用户答复 Q1—Q3，明确历史保留与未读验收口径，将工作项及可判断的验收标准更新为开发就绪；在此之前不实现产品行为。
