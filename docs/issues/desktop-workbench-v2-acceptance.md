# 桌面端 Workbench v2 验收报告

日期：2026-11-24
范围：`applications/workbench`、`servers/agent-link`、`servers/agent-hub`、`applications/call-phone-uni` 配对链路、角色档案。
环境：macOS arm64；Electron 33；Node 20/22 混合（Electron 子进程以 `ELECTRON_RUN_AS_NODE` 运行）；语音模型本机已存在。

## 1. 结论

核心重构完成：一条链路承载多 Agent、多 Agent 注册表与路由、角色档案与渲染包拆分、外网双地址、桌面三页。自动化测试、编译与 Electron 截图均通过。

未覆盖：真机配对/通话、CMB 实连、可安装连接器包、语音模型下载安装。这些列入第 6 节，不视为已验收。

## 2. 自动化检查

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| agent-link 多 Agent / 双地址 / 实例 ID | `cd servers/agent-link && npx vitest run` | 9 passed |
| agent-hub 多 Agent 路由 | `cd servers/agent-hub && npm test` | 6 passed |
| Workbench 主进程编译 | `cd applications/workbench && npm run build` | 通过 |
| 手机端类型检查 | `cd applications/call-phone-uni && npx vue-tsc --noEmit` | 通过 |
| 变更日志检查 | `node container/scripts/check-changelog.mjs` | 通过 |

新增测试覆盖：

- 一条连接、多 Agent：`/api/link/status` 返回 `desktop + agents[]`，配对一次返回多个 Agent。
- 消息隔离：`POST /api/messages {agent:'codex'}` 后，`?agent=dsh` 为空、`?agent=codex` 有值。
- 宿主回复按 `agent` 归属；`/api/host/agents` 可更新注册表并同步到手机。
- 外网地址进入配对 payload，`/api/health` 的实例 ID 重启后保持一致。

## 3. 功能验收

### 3.1 单链路多 Agent

- agent-link 一个进程、一份 host token；Agent 作为注册表数据，启停不新增进程/端口。
- hub `HUB_AGENTS` 按配置创建 backend；CMB 同一适配器传 `entry`，未复制 Codex/Claude 实现。
- 手机配对一次后，同一桌面的多个 Agent 分别成为好友；后续新增 Agent 由 `link/status` 自动补齐，无需重扫（代码已实现，真机待验证）。

### 3.2 桌面三页

- Agent 页：安装检测、接入状态、启用/停用、改名、换头像、工作目录、连接器提示词与状态、应用内扫码弹窗（二维码/6 位码/倒计时/换码/复制）、设备区、异常服务条、底部四项诊断。
- 人设页：角色列表、主形象、音色试听、八个基础状态映射、persona/skills 编辑、保存只写本机档案。
- 设置页：桌面名称、通用工作目录、权限档位、局域网端口、外网地址、语音外网地址、模型、语音开关与识别/合成选择、CMB 配置、开机启动。

### 3.3 角色档案与渲染包拆分

- 档案写入 `~/.ai-market/characters/<id>/`，媒体包不参与编辑。
- 内置两套角色：铃兰（106 动作）与精灵形态；八个状态映射到具体动作 id。
- 改名字/形象/音色/设定不会改变手机渲染包，也不需要重新下载。

### 3.4 外网双通道

- 配对链接携带 `alt`；claim/status 返回 `altBaseUrl`；手机请求按局域网→外网回退。
- 外网检测使用持久实例 ID，避免“同名但不是本机”的误判。

## 4. Electron 截图验收

在上述环境下启动真实服务（语音跳过）截取：

- Agent 页：可见 DSH 绿色“运行中”、Claude“待接入”、底部诊断四项、设备区。
- 扫码弹窗：二维码、6 位码、倒计时、复制/换码按钮，未打开网页。
- 人设列表与详情：主形象、音色播放（0:11）、八状态下拉使用真实动作名。
- 设置页：分组卡片、模型回填、语音状态。

截图存放于本机 `/tmp/wb-agents3.png`、`/tmp/wb-characters4.png`、`/tmp/wb-char-detail2.png`、`/tmp/wb-settings.png`、`/tmp/wb-qr2.png`，未纳入仓库。

## 5. 已知限制

1. 本环境 Electron 需 `--no-sandbox`；`agent-link` 写 `~/Library/Application Support` 被子进程拒绝，联调用 `WORKBENCH_LINK_DATA_DIR` 指向临时目录。正常安装包需复验。
2. 语音目录通过 `WORKBENCH_SKIP_VOICE=1` 跳过；未验证真实语音链路。
3. 代码层面完成、但未真机执行的项：扫码配对、多好友列表、外网回退、图片头像同步。

## 6. 未完成项

| 项 | 状态 | 影响 |
| --- | --- | --- |
| 可安装连接器包 | 只有提示词与状态探测 | Codex/Claude 仍依赖 CMB 且需填凭据 |
| 语音环境准备 | 只显示模型是否存在、可打开目录 | 新电脑仍需手工装 venv 与模型 |
| 权限档位执行 | 仅透传到服务端 | 适配器尚未按档位限制 |
| persona 注入 | 档案可选择、保存 | Agent 对话尚未真正加载角色设定 |
| 开机启动 | 已写入系统登录项 | 未在重启后验证 |

## 7. 复验步骤

```sh
node container/scripts/check-changelog.mjs
(cd servers/agent-link && npx vitest run)
(cd servers/agent-hub && npm test)
(cd applications/workbench && npm run build)
(cd applications/call-phone-uni && npx vue-tsc --noEmit)

# 桌面截图
cd applications/workbench
env -u ELECTRON_RUN_AS_NODE WORKBENCH_SKIP_VOICE=1 \
  WORKBENCH_SCREENSHOT_DELAY=5000 WORKBENCH_SCREENSHOT=/tmp/wb.png \
  ./node_modules/.bin/electron . --no-sandbox --disable-gpu --disable-software-rasterizer
```
