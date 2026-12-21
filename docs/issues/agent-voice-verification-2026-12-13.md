# 桌面 Agent 与语音联调记录

2026-12-13，本机 macOS，基线 codex/feature/mobile-pc-integration 的 0b7483a2。未发布。

## 执行端

| 入口 | 六步连接测试 | 独立会话原生提问 | 手机审批实现 |
| --- | --- | --- | --- |
| DeepSeek Harness | 通过 | 通过 | 原客户端处理 |
| Claude Code | 通过 | 通过 | Bash |
| Codex Desktop | 复用现有原生连接后通过 | 通过 | 受支持的命令 |
| Codex CLI | 本机独立运行时通过 | 通过 | 受支持的命令 |

六步为环境、启动、创建、往返、历史、续聊。DeepSeek 和 Claude Code 使用运行中的工作台接口，Codex 两端使用修改后的独立控制器和同一诊断插件。提问测试另建会话，经 AgentControlClient 读取结构化选择题，只在测试题匹配时选择蓝色，核对同一会话最终返回蓝色。没有在手机上代替用户审批。未重启 Codex。正常共享 CLI 如未启用默认模式提问，仍受原生工具可用性限制。

## 语音与回传

本机 Qwen 合成后再转写，中文测试句一致。aiortc 客户端与 Pipecat 建立 WebRTC 连接，按票据标识定向插播，错误标识返回 409，匹配通话收到非静音音频。合成输入经 VAD、ASR、Hub 和真实快模型，模拟执行端延迟返回，客户端收到两段语音，消息发送由测试接收器核对。挂断后继续处理、错误回传和提问由自动化覆盖。

真实执行端联调曾将复合指令切成三轮，限制条件晚于第一轮送达，产生无关的业务查询。调整停顿阈值并补充无工具规则后，在隔离测试中核对完整文本和单轮响应。停顿阈值不能保证任意长停顿仍属同一轮，敏感操作仍依赖原生授权。未做手机真机全程验收、真实审批或原生音频到音频模型测试。

## 自动化复核

- 在 servers/agent-hub 和 servers/agent-link 各执行 npm test。
- 在 applications/workbench 执行 npm run build 和 node --test test/*.test.cjs。
- 在 applications/call-phone-uni 执行 node --test tests/agent-bindings.test.cjs tests/agent-call.test.cjs。
- 在仓库根目录执行 servers/codex-mobile-bridge/.venv/bin/python plugins/cmb-controller/test_controller.py。
- 在 servers/voice 执行 .venv/bin/python -m unittest discover -s tests。

## 后续待办（暂缓）

- [ ] 通话中直接口头回答 Agent 的提问。后续需校验原会话、待答问题和答复归属，避免把普通谈话当成用户决定。当前只语音提醒，仍在消息中答复。权限审批保持原授权流程。

## 句中停顿复测

2026-12-13 使用相同的中文合成语音，在“我想让你帮我把那个”和“演示项目的名字读一遍”之间插入 1 秒静音。原 Silero 配置触发两次停止，加入 Smart Turn 后只触发一次。隔离 WebRTC 回环只收到一次完整转写，使用模拟执行端，未调用真实桌面工具。此样本验证分段式本地 Qwen，无法覆盖所有语速、噪声和实时识别提供方。

## 恢复旧版回合机制后的复测

以 7829b03b 的 Pipecat 聚合器和工作播报为参考，保留 Hub 的路由及任务生命周期。本机隔离三轮 WebRTC 回环通过，第一轮在回复过程中被插话，原 HTTP 流提前关闭。第二轮播放期间提交同标识通知两次，空闲后只播放一次。第三轮的短期上下文包含上一轮答复和后台结果。采用本地 Qwen 和模拟 Hub，真实手机麦克风回声、远端实时 ASR 和审批操作未在这次测试中核验。
