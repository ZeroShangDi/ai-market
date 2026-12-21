---
name: agent-chat-test
description: 桌面工作台聊天页改动、Agent 接入回归或发测前逐 Agent 真机检查。以 DeepSeek Harness 为例，生成并核对连接、续聊、附件双向、原生提问审批和异常恢复证据矩阵。
---

# 桌面 Agent 聊天回归

从仓库根运行。先读对应 Issue 最新决定、现有缺陷和 plugins/cmb-controller/plugin.json。按运行目录核对实际 ID，包括未连接的入口。每个入口单独跑，桌面和 CLI 分开。用户指定单 Agent 时限定报告范围。仅明确豁免才可跳项，记录决定来源。#1 的 D2 语音豁免、Claude 无账号决定不外推到其他任务。

## 建立本轮记录

```sh
run=$(mktemp -d /private/tmp/chat-check.XXXXXX)
tool=.agents/skills/agent-chat-test/scripts/matrix.cjs
node "$tool" init dsh > "$run/result.json"
node --test applications/workbench/test/agent-presentation.test.cjs applications/workbench/test/chat-page.test.cjs applications/workbench/test/chat-interactions.cjs
```

全量时将 dsh 换成全部实际 ID（空格分隔）。记录 HEAD、工作区差异标识、运行版本、操作系统、模式、客户端版本和时间。检查唯一实例、窗口源码路径、34120 /api/health 与 34200 /health（自定义端口按实际）。专用 profile、workspace、controller、link、hub，空会话绑定。隔离无法确认时停止发送。不得读取旧聊天、使用真实业务待办、擅自重启客户端、初始化 Codex 或更改日常配置。

## DeepSeek 示例

每轮生成新标记。通过真实工作台窗口操作，服务回执辅助核对。先确认 dsh 目标和实际 Agent 路由，快速 LLM 回复不能计入。以下名称对应矩阵字段。

1. **connect / switch / search / draft / keyboard / layout** 核对列表、头像、时间、来源、顶部状态与可发送按钮。连接须有目标端回执。切换到不可用入口，检查禁发、原因、草稿隔离、返回恢复、搜索旧消息和清空搜索。验证窄窗口、键盘焦点、中文输入法、换行和双击不重发。
2. **send / receive / continue / history** 发送“记住随机代号，只回复收到加代号”。核对唯一出站 ID、真实回复和来源。再问“刚才的代号是什么”，第二问不含答案，核对同一会话及答案。重新进入页面检查顺序、去重、未读和持久记录。
3. **imageOut / fileOut / attachmentCancel / formatError** 用随机色块 PNG 和正文含另一个随机串的 UTF-8 TXT，文件名与消息不透露答案。分别要求描述颜色和读取随机串。核对附件 ID、实际读取结果。另测取消选择、过限、格式拒绝与失败恢复。DSH 曾拒绝非图片，按本轮结果记录限制和界面反馈。
4. **imageIn / fileIn / preview / save** 请目标返回实际图片和文件，确认原生来源、缩略图、预览、中文长文件名、保存取消、另存后字节或 SHA-256、失败重试。仅文本路径或自己发出的气泡不算接收。
5. **question / approval** 在专用会话请求原生提问，覆盖单选、多选、自定义、跳过。请求无业务副作用的测试审批，分别验证拒绝与已授权的无操作允许。核对 requestId、Agent、归属、送达、结果与任务恢复。重复、过期、跨 Agent 和跨手机答复必须被拒，手机未配对时桌面仍可处理自己的待办。单独记录 single、multi、custom、skip、allow、deny、duplicate、expired、crossAgent、crossPhone、desktopOnly。负向用隔离夹具。普通文字提问不算原生，插件不支持时单列限制。合成待办只证明交互与绑定。
6. **recovery / voice** 在隔离夹具验证掉线、超时、重试、重连和草稿保留，不杀用户进程。语音在范围内且获准时验证拒权、录音取消、回放、通话静音与挂断。收尾只清理本轮夹具、恢复测试设置，不关闭用户正在看的窗口。

## 核对与交付

逐格填写 status、kind、evidence。通过须有脱敏 UI 观察及对应服务回执或断言。限制、失败、阻塞写具体原因和下一步，豁免写用户决定。真实窗口和原生链路用 native，隔离交互子项及 recovery 允许 fixture，代码推断用 inspection 且不可标通过。未通过用失败、阻塞、不支持或待测。environment 填写上述环境信息及未跟踪的运行输入，脚本 diff 仅覆盖已跟踪文件。模拟与原生分开记录，禁止记录凭据、原文、个人路径。运行：

```sh
node "$tool" check "$run/result.json" dsh
```

检查参数使用独立核对的完整 ID 列表。输出逐 Agent 表、缺陷编号、未测原因及复测条件。脚本只查记录完整性，不能证明证据真实性或代替用户验收。修复后按新候选重跑受影响格，不沿用旧结论。
