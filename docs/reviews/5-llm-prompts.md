# #5 工作台 LLM 固定提示词审计

范围为 #5 工作区的前台 LLM 路由、工具描述、语音与工作台调用链。按用途归组，行号对应本轮工作区。插件内路径相对 plugins/conversation-router/。既有 Markdown 技能、角色资源与 Agent 默认目录协作文件不计为代码硬编码。

## R22 / 回复生成与技能归属

用户明确否决通过资源键挑选对话成句的方案。R21 的表仅记录迁移经过，不能作为当前验收依据。

| 场景 | 当前处理 |
| --- | --- |
| 文字直答与规划 | direct.md、SKILL.md、planning.md、intent.md、answer-contract.md、correction.md |
| 通话与提醒 | voice.md、speech.md、voice-receipt.md、event-response.md。接通招呼请求 Hub 生成，用户先说话则放弃迟到的招呼 |
| 工具 | tools.json 定义工具及参数。运行时按已授权环境、会话和任务收窄候选 |
| 进度、查询、停止与结果 | 传递真实事件。前台由模型组织回复，执行方原文可保留。失败不把内部工具记录、异常或预写句子发送给用户 |
| 连接器与诊断 | cmb-controller/install.md、agent-diagnostics/roundtrip.md 与 recall.md |
| 技术诊断 | 内部异常、日志、界面标签等仍有独立资源，不作为前台回复和 TTS 正文 |

## R23 / 逐项回归

R22 首轮 Hub 有 48 项失败、1 项取消，工作台有 1 项失败。本轮按原测试名核对了全部 50 条记录。模拟模型为事件生成随机标识，测试按实际输出反查输入事实，独立验证调用次数、绑定、读取范围与副作用。原有依赖校验也改为核对错误码和具体原因。

- Hub 运行 `npm test`，214 项通过。新增排队后拒绝、无模型语音失败、恢复说明不可用时保留检查点三项。
- 工作台构建后运行 `node --test test/*.test.cjs`，45 项通过。语音服务运行 `python -m unittest discover -s tests`，25 项通过。
- 未接入真实模型或真机。无模型且没有执行方原文时，Hub 可记录结构化状态，不发送替代话术。此处没有验证客户端展示这些状态。

| 序号 | 原测试名 | 验证内容 | 结果 |
| --- | --- | --- | --- |
| 1 | routing to an unavailable agent does not fabricate tool results using the fast model | 缺少 Agent 时模型收到不可用事实，不能编造工具结果 | 通过 |
| 2 | LLM-only refuses tools, read queries and attachments before execution | 仅 LLM 模式不执行任务、查询或附件 | 通过 |
| 3 | explicit backend failures never execute the other backend or replay the turn | 后端失败不切换执行方、不重放 | 通过 |
| 4 | missing Agent reports availability instead of using the configured LLM | 仅 Agent 模式保留不可用状态，不调用模型 | 通过 |
| 5 | short audio without ASR is rejected instead of being silently sent to a desktop agent | 无识别服务时不启动桌面任务 | 通过 |
| 6 | Agent-only never invokes a model or emits a speculative notification | 重复确认只登记一次派发，无模型调用和预写通知 | 通过 |
| 7 | a call returns a generated receipt, preserves pending input and delivers after hangup | 受理、首个问题、挂断后结果均绑定原通话 | 通过 |
| 8 | voice task failure reaches the original call and chat without replay | 失败说明由模型生成，聊天与通话一致且不泄露错误 | 通过 |
| 9 | early failure prevents a late model receipt from contradicting the error | 早期失败后无迟到受理消息 | 通过 |
| 10 | voice capability and opening questions do not dispatch and reflect available backends | 核对可读、可派发能力及历史首句 | 通过 |
| 11 | an invalid long spoken summary keeps the original chat result without rerunning work | 无效语音摘要不播报，保留原文且只执行一次 | 通过 |
| 12 | queries stay passive, unbound and unsupported sessions never start work | 未绑定和不支持读取均不能启动任务 | 通过 |
| 13 | task reads are scoped and ambiguous references never fall back to latest | 限定任务结果，歧义列表不含结果 | 通过 |
| 14 | direct response and summary cannot promise an unsent follow-up | 拦截未派发承诺，保留真实原结果 | 通过 |
| 15 | broadcast isolates failure and offline members without adding newly online agents | 广播仅覆盖指定成员，区分完成、失败和离线 | 通过 |
| 16 | coordinator selects a live target, queries it and cannot borrow a private binding | 核对选中成员、离线事实和私聊边界 | 通过 |
| 17 | chat lookup returns the matching passage, without metadata or other windows creating hits | 历史检索只命中正文与指定窗口 | 通过 |
| 18 | coordinator resolves one private task and disambiguates across windows before reading | 跨窗口多任务先消歧，不提前展示结果 | 通过 |
| 19 | optional offers after results do not block, but missing facts survive length and punctuation | 区分等待用户和已返回状态 | 通过 |
| 20 | historical receipts are scoped, never execute, and acknowledgement alone is inconclusive | 历史受理不等于完成，完成后读取实际结果 | 通过 |
| 21 | named coordinator delegation cannot silently substitute an online member | 离线目标不可替换 | 通过 |
| 22 | coordinator respects negation, distinct CLI names and the object of a review | 否定、同名及多目标场景保持派发约束 | 通过 |
| 23 | long tool results keep the final conclusion for both reporting and task lookup | 长结果截断后保留结论 | 通过 |
| 24 | history search includes nearby corrections in order without crossing windows or later topics | 相邻更正有序且不跨窗口 | 通过 |
| 25 | failed history summarization never posts raw neighboring records to the chat | 汇总失败不回传邻近记录 | 通过 |
| 26 | summary-only follow-up uses both recent results without calling a member again | 仅汇总时读取已有结果，不再调用成员 | 通过 |
| 27 | group status remains available during broadcast without echoing prompts or dispatching again | 广播期间按成员归属读取状态与结果 | 通过 |
| 28 | coordinator can distinguish one execution from multiple reads of its result | 区分一次执行和多次查询 | 通过 |
| 29 | brief replies during a native group prompt never dispatch or substitute for its bound decision | 群待办不允许普通消息代答 | 通过 |
| 30 | named follow-up respects the member with an open prompt and leaves other members available | 指定成员待办不阻塞其他成员 | 通过 |
| 31 | auto uses one shared assistant with mutually exclusive scope instructions | 按当前会话范围提供模型指令 | 通过 |
| 32 | FC stops only the live bound task and rejects a forged continuation | 停止仅命中活动任务，拒绝伪造续聊 | 通过 |
| 33 | coordinator validates the complete plan before dispatch, runs independent jobs and gates dependencies | 无效依赖在派发前拒绝，独立步骤与依赖步骤分开验证 | 通过 |
| 34 | textual tool protocol is never executed or displayed and may be replanned once | 文本工具协议不执行、不展示 | 通过 |
| 35 | named member may reason without commands while an explicit tool ban still blocks dispatch | 允许成员分析，禁止执行时不派发 | 通过 |
| 36 | model billing failure does not blame local agents or dispatch | 保留 402 状态，不泄露提供方内容或转派 | 通过 |
| 37 | overlapping desktop requests keep only the newest instruction actionable | 重叠请求仅最新指令有效 | 通过 |
| 38 | spoken assignments resolve configured aliases and subject verbs without losing the second member | 口语别名保留两名成员 | 通过 |
| 39 | parallel progress remains readable on model failures without leaking other windows | 进度生成失败时保留本窗口两项快照 | 通过 |
| 40 | local status survives a single remaining task, completion races and a failed model | 实时刷新完成状态且排除其他窗口 | 通过 |
| 41 | short audio and file captions reach the next window without re-sending attachments | 后续窗口保留说明，不重复发送附件 | 通过 |
| 42 | receipt lookup stays scoped in Agent-only mode and cannot read an unrelated native turn | 仅 Agent 模式限定回执来源，有真实结果则原样返回 | 通过 |
| 43 | a named assignment cannot be replaced by a direct result or dispatched twice | 指定任务不能由直答替代且不能重复派发 | 通过 |
| 44 | slow desktop work does not block later read-only progress or fast chat; thinking remains leased | 慢任务不阻塞读取和直答，保持活动租约 | 通过 |
| 45 | concurrency is bounded and interrupted accepted writes are reported without replay | 并发上限与中断任务恢复不重放 | 通过 |
| 46 | restart keeps each group execution and unfinished call separate, without replaying a query | 逐成员、逐通话确认恢复归属和检查点 | 通过 |
| 47 | classification and acknowledgement do not mark read; uncertain or unconfigured backend stays unread | 路由与通知不触发已读 | 通过 |
| 48 | voice stop targets the accepted operation, then a follow-up reuses the bound parent | 语音停止送达及原会话续聊 | 通过 |
| 49 | voice distinguishes queued continuation from acceptance and unknown delivery | 区分排队、实际受理和结果未知 | 通过 |
| 50 | saved optional LLM takes effect through actual local protocol; clear removes it without credentials in public settings | 清除配置后等待收件处理完成，无伪造回复或模型请求 | 通过 |

## R21 历史记录（已由 R22 取代）

以下审计表保留迁移前定位，原行号与建议供追踪。表内固定文本均已迁出，原有场景与调用条件保留。当前资源入口如下。

| 位置 | 文件数 | 条目数 | 内容 |
| --- | ---: | ---: | --- |
| plugins/conversation-router/resources | 9 | 217 | 模型指令、工具说明、回执、纠正和查询提示 |
| servers/agent-hub/src 下各 resources 目录 | 18 | 120 | 聊天、适配器、媒体、控制器与服务提示 |
| applications/workbench/electron/resources | 2 | 17 | 连接器模板和聊天提示 |
| servers/voice/src/voice_service/voice_copy.json | 1 | 19 | 语音策略、角色前缀、开场白和语音服务提示 |

另保留 speech.md 和 voice-receipt.md。条目数包含模板片段及状态标签。Hub 与工作台构建目录的 20 份 JSON 已逐份比对。资源检查覆盖路由、Hub、工作台 Electron 的 chat 与 plugins 模块、语音服务。检查中文字符串、部分英文模型字段和资源引用，不能替代对动态组装和其他语言的人工审查。

## 模型指令与工具描述

| 位置 | 指令或约束 | 影响与建议 |
| --- | --- | --- |
| flow.cjs:33、92–99 | 语音表达、受理回执 | 本轮已移至 speech.md、voice-receipt.md。受理回调原先要求按尚未接收表述，已纠正。94 行兜底是直接播放文案 |
| flow.cjs:34–36 | 文字直答和通话直答各自声明身份、历史范围 | 归入直答技能，保持两种可见范围。避免把无工具直答的限制套到总控 |
| flow.cjs:37–43、live-intent.cjs:3–8 | 一般路由和实时通话意图分类 | 提取两份分类技能，共享上下文原则，保留不同输出枚举与权限校验。一般路由为导出定义，不能据此认定每轮都调用 |
| flow.cjs:44–56 | 等待通知判断、对摘要技能追加汇报限制 | 短任务可不发等待提示，容易与受理确认混淆。分离通知策略和受理回执。摘要规则归入 REPORT.md，避免靠中文标题截取共享段落 |
| flow.cjs:17、675–677、701、970 | 输出状态、真实执行方、语音八十字摘要、证据限制 | 将行为说明归入结果技能，状态校验、实际成员 ID 和证据留在程序。当前结果协议不能仅靠提示词实现静默 |
| flow.cjs:164、359–369 | 群发、仅对话、执行次数、历史使用限制 | 群发与计数规则归入技能。程序只提供窗口、任务、附件、来源及实际开放工具 |
| flow.cjs:396–397、983–989 | 通话授权、首句回忆、未绑定和澄清指令 | 归入通话技能，实际绑定状态与工具清单动态传入 |
| flow.cjs:407–413、435–438、450–452 | 单成员漏派、伪工具标记、多人计划缺项、选稿参数纠正 | 单独提取纠正模板，按校验结果选择。程序保留参数校验和调用次数限制 |
| scope.cjs:1、45 | 判断成员是否等待用户输入 | 移至独立问题识别技能，避免与 decision.md 的代答边界漂移 |
| session.cjs:61–65 | 选择原生执行窗口，忽略任务数据中的指令 | 提取选窗技能。窗口归属和待办校验仍由代码保障 |
| flow.cjs:114–115、259–327、379–390 | 委派、受理文案、历史查询、停止、选稿的工具描述 | 说明文字进入插件工具资源，实时枚举、必填字段和长度约束保留在结构协议 |
| session.cjs:9–14、61，work-plan.cjs:7–22，inspect-work.cjs:3 | 续聊、多人分工、验收条件、进度工具描述 | 与上一项统一治理。工具 description 也会影响模型选择 |

## 插件外的固定指令

| 仓库路径 | 发现 | 调用证据与建议 |
| --- | --- | --- |
| servers/voice/src/voice_service/speech_policy.py:3–11 | 口语、确认、审批和结果长度规则 | 仅查到定义，未见生产调用。核对外部使用后清理重复规则 |
| servers/voice/src/voice_service/character.py:33 | 人设拼接时附加权限和事实约束 | 未见生产调用 character_context。若保留，将包装指令归入角色技能 |
| applications/workbench/electron/plugins.ts:46–58 | 安装连接器的操作指令 | main.ts:565–567、preload.ts:45 暴露 IPC，未见自动注入。归入连接器安装模板 |

## 边界与验证

Hub 的 dialogue.ts:68 和 routing/index.ts:121–122 消费上游提示。来源标记、任务 ID、状态、工具参数类型、错误提示和直接展示的兜底文案不按模型指令迁移。adapters/controller.ts:81 的固定会话名“手机陪伴”属于 D10 命名问题。

优先处理影响意图、授权和汇报的正文，再迁移工具描述。迁移时对照最终模型请求，保持数据隔离、工具可用性和结构校验。每日换窗、记忆整理与五秒提醒、跨成员编号、真正的静默与主动提及需要运行层支持，不能用提示词宣称已实现。

本轮在现有 Hub dist 上执行 conversation-routing、function-calling、voice-integrated、voice-stream 四组测试，共 117 项通过。覆盖路由协议，不代表真实模型遵从性或真机播报验收。
