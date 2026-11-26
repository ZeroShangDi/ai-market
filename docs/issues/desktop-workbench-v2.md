# 桌面端 Workbench v2：单链路多 Agent 与三页重构

日期：2026-11-24
状态：2026-11-24 完成；验收见 [桌面端 Workbench v2 验收报告](./desktop-workbench-v2-acceptance.md)。可安装连接器包与真机验证仍列在验收报告第 6 节。

## 1. 目标

把桌面端从"服务状态面板"改成"多 Agent 值守台"：

- 一条链路、一套服务，同时承载多个 Agent；每个 Agent 在手机上是一个独立好友。
- 一套插件模型，覆盖所有 Agent，不按 Agent 复制插件。
- 角色档案与手机渲染包分离，改人设不影响手机校验和下载。
- 局域网直连 + 外网地址双通道，一个二维码给两种走法。
- 三个页面：Agent、人设、设置；服务状态收进顶条和底部诊断条。

## 2. 三条定论

1. **一套服务，N 个 Agent。** agent-link 一个进程、hub 一个进程、一份 token 和端口。Agent 是注册表里的一行，启停 Agent 不动链路；所有已启用 Agent 可同时在线、各自会话。
2. **一套插件。** 插件包、安装提示词、状态模型只有一套；宿主差异在插件内部适配层消化。CMB 只是可选传输实现，不是插件来源，也不决定支持几个 Agent。
3. **人设编辑不碰手机包。** persona/skills/音色属于服务端角色档案；手机只下载动作视频、边界、场景和形象。两者只靠 `characterId + 版本` 关联。

## 3. 术语

| 词 | 含义 |
| --- | --- |
| 桌面（desktop） | 一台跑 Workbench 的电脑；一个手机连接对应一台桌面 |
| Agent | 桌面上可接入的一个智能体，如 DSH、Codex、Claude |
| 好友 | 手机上的 Agent 会话条目，一个 Agent 一个 |
| 主 Agent | 群聊统筹标记，不参与消息路由 |
| 角色档案 | 服务端可编辑的 persona/skills/音色/形象描述 |
| 渲染包 | 手机侧只读的动作素材与场景映射 |

## 4. 数据模型

### 4.1 agent-link 存储（v2）

```ts
interface AgentDescriptor {
  id: string;            // dsh | codex | claude | 自定义
  name: string;          // 可改
  icon: string;          // 图标 key 或 URL
  kind: string;          // dsh | cmb | ...
  state: 'ready' | 'stopped' | 'error';
  detail?: string;
}

interface StoredMessage {
  // 既有字段不变
  agent: string;         // v2 新增，消息归属
}

interface StoreData {
  version: 2;
  pairing: Pairing | null;      // 仍是一台桌面一份
  agents: AgentDescriptor[];    // v2 新增
  messages: StoredMessage[];
  nextSeq: number;
}
```

迁移：v1 没有 `agent` 的消息归入当前唯一 Agent（默认 `dsh`），`agents` 由启动参数补齐。

### 4.2 hub 配置

`HUB_AGENTS`（JSON 数组）取代单值 `HUB_AGENT`：

```json
[
  { "id": "dsh",   "name": "DSH",   "icon": "dsh",   "backend": { "kind": "cmb", "entry": "deepseek" }, "character": "whale-3" },
  { "id": "codex", "name": "Codex", "icon": "codex", "backend": { "kind": "cmb", "entry": "codex" } },
  { "id": "claude","name": "Claude","icon": "claude","backend": { "kind": "cmb", "entry": "claude" } }
]
```

一个传输一个类，Agent 只是配置行；`createBackend(cfg)` 负责实例化。

### 4.3 角色档案与渲染包

```
角色档案（host，可编辑，~/.ai-market/characters/<id>/profile.json）
  name / avatar / poster
  persona.md / skills.md
  voice: { mode: clone|preset, audio, text }
  states: 8 项映射
  characterId + version

渲染包（phone，只读）
  actions[]（视频 + bounds + 权重）
  scenes（状态 → 动作 id）
  poster/avatar
```

手机包不再包含 persona.md、skills.md、voice 参考音；新包格式从下一版开始剔除，旧包保留兼容。

### 4.4 八个基础状态

`idle / listening / thinking / working / speaking / done / error / rest`

映射只认这 8 个；其余 100 多个动作保留为随机彩蛋，不进入映射表。

## 5. 接口变更

### 5.1 手机侧

| 方法 | 路径 | 变化 |
| --- | --- | --- |
| GET | `/api/link/status` | 返回 `desktop`、`device`、`agents[]`、`cursor` |
| POST | `/api/pair/claim` | 返回一个 token + `desktop` + `agents[]`；保留 `agent` 兼容旧版 |
| GET | `/api/messages` | 新增 `?agent=` 过滤 |
| GET | `/api/messages/wait` | 新增 `?agent=` 过滤 |
| POST | `/api/messages` | 新增 `agent` 字段 |
| GET | `/api/health` | 新增持久 `instance` 与 `agents` |

### 5.2 宿主侧

| 方法 | 路径 | 变化 |
| --- | --- | --- |
| POST | `/api/host/send` | 必须带 `agent` |
| POST | `/api/host/agents` | 新增：同步 Agent 注册表 |
| POST | `/api/host/approval` | 新增 `agent`，弹窗归属到好友 |
| POST | `/api/host/question` | 新增 `agent` |

### 5.3 外网双通道

- agent-link 新增 `--public-url`；配对 payload 增加 `alt`，claim/status 同时返回。
- `/api/health` 返回持久实例 ID，外网检测用它确认"访问到的就是这台机器"。
- 手机请求层：局域网优先，网络失败切外网，并记住本次可用通道；文件与语音换票复用同一封装。

## 6. 手机端模型与迁移

```ts
DesktopConnection { id, baseUrl, altBaseUrl?, token, device, agents: AgentFriend[] }
AgentFriend { id, name, icon, unread, lastMessage, lastAt }
```

存储键 `agent-link.bindings.v1` → `agent-link.connections.v2`。旧 binding 迁移为"一个连接 + 一个好友"，同 baseUrl 合并。列表页仍按好友展示，聊天页传 `agent`。

## 7. 插件模型

```ts
interface PluginState {
  installed: boolean;
  version: string | null;
  hostReady: boolean;      // 宿主已加载插件
  connected: boolean;      // 插件已连上 agent-hub
  error?: string;
}
```

状态机：`missing → installed(待重启) → connected`，异常回 `installed` 或 `missing`。安装提示词一套，按宿主名替换称呼；复制入口在 Agent 详情。

## 8. 页面结构

- **Agent 页**：顶部服务细条（异常才出现，可重启）；Agent 卡片（头像、改名、状态、通道、主 Agent 角标）；操作：扫码/启动/停止/断开；详情抽屉：工作目录、端口、插件、日志；已连接设备；底部诊断细条（4 项，点开详情）。
- **扫码**：应用内弹窗，二维码 + 6 位码 + 复制链接 + 倒计时 + 刷新，不打开网页。
- **人设页**：列表（形象、名字、状态数、音色试听、已下发）；详情（名字、头像、8 状态映射与试播、音色、persona、skills、选择给哪个 Agent）。
- **设置页**：通用、模型、语音、Agent 与工作目录、权限、网络（含外网地址与检测）、诊断。

## 9. 非目标

- 群聊本体（主 Agent 只留标记和设置）。
- 生图/视频模型。
- 多手机同时连接（pairing 仍为单份）。
- 直接编辑手机渲染包媒体。

## 10. 验收标准

1. 一条 agent-link 同时服务 ≥2 个 Agent，消息互不串台；新增 Agent 无需重扫码。
2. hub 按 `agent` 路由到各自 backend，各自会话状态独立。
3. 改角色档案（名字/头像/persona/skills/音色）不改变手机渲染包校验，不触发下载。
4. 外网地址配置后，配对 payload 同时带局域网与外网；局域网失败自动切外网。
5. 三页可用：Agent 卡可改名换头像、扫码弹窗、插件提示词与状态、诊断条；人设可编辑并选择；设置项覆盖模型/语音/目录/权限/网络。
6. 既有测试通过；新增 agent-link 多 Agent、hub 路由、双地址、角色档案测试通过；Electron 截图正常。

## 11. 任务对照

P1 agent-link 多 Agent → P2 外网双地址 → P3 hub 注册表 → P4 插件模型 → P5 角色档案 → P6 手机端迁移 → P7-P9 三页 UI → P10 联调 → P11 验收。

## 12. 实施与验收（2026-11-24）

### 已完成

| 项 | 结果 | 证据 |
| --- | --- | --- |
| agent-link 多 Agent | 一条进程/一份 token；消息带 `agent`；`/api/host/agents`、`/api/host/pair`、`/api/host/unpair` | `servers/agent-link` 9 项测试通过 |
| 外网双地址 | payload 带 `alt`；claim/status 返回 `altBaseUrl`；持久 `instance`；`/api/health` 暴露 | 多 Agent 测试覆盖 alt 与实例持久化 |
| hub 多 Agent | `HUB_AGENTS` 注册表，同传输一个类、Agent 是配置行；按消息 `agent` 路由 | `servers/agent-hub` 6 项测试通过 |
| 插件模型 | 一套提示词 + DSH 连接器状态探测；其余宿主显示未安装 | 桌面 Agent 详情可见 |
| 角色档案拆分 | 档案写 `~/.ai-market/characters`，不碰渲染包；8 状态映射 | 人设页与详情可用 |
| 桌面三页 | Agent / 人设 / 设置；应用内扫码弹窗；底部诊断条；服务异常条 | Electron 截图核对 |
| 手机外网回退 | 配对 payload 解析 `alt`，请求失败按局域网→外网回退 | `vue-tsc --noEmit` 通过 |

### 未完成 / 已知缺口

1. **手机端多好友**：已按“一条连接、多个好友”实现——配对一次写入全部 Agent，同桌面新增 Agent 自动补齐，消息按 `agent` 过滤。未做真机验证。
2. **连接器包**：目前只有提示词与状态探测，没有可安装的插件包；Codex/Claude 仍依赖 CMB 且需要填写 CMB 凭据。
3. **语音“准备环境”**：仅显示模型是否存在并打开目录，没有下载/校验/安装流程；新电脑仍需手工装 venv 与模型。
4. **开机启动**：设置项已保存，但未写入系统登录项。
5. **权限档位**：只传到服务端，适配器尚未按档位执行。
6. 未做真机配对、语音通话与 CMB 实连验证。
