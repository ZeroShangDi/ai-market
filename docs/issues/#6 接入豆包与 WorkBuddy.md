# #6 接入豆包与 WorkBuddy

- 状态：暂缓，实验代码已存入本地 Git stash，尚未交付
- 分支：feature/6-doubao-workbuddy
- 基线：main ae98e22f
- 来源：用户要求「接入豆包与 WorkBuddy」，授权自行规划、正常重启和无敏感标记测试。

## 背景与本期范围

复用 [CMB 控制器插件](../../plugins/cmb-controller/README.md) 的发现、连接、统一会话和诊断链路。实现 macOS 已安装客户端的文字会话，不新增模型语义分支，不开放调试端口，不提供附件、原生审批代答或远程停止。

## 工作项

| ID | 类型 | 内容 | 验收标准 | 状态 |
| --- | --- | --- | --- | --- |
| feat-01 | feat | 豆包 | 识别 Doubao.app，新会话收发、历史、同会话复述标记及异常保护 | AX 实验通过六步，后台接入未完成 |
| feat-02 | feat | WorkBuddy | 绑定目录和权限，核实原生回复、续聊和中断保护 | AX 实验仅验证首轮，后台接入未完成 |

## 待决策与结论

- D1｜关联 Q1、Q2｜用户授权自主规划，明确拒绝端口方案。采用 AXObserver，系统界面或原生协议变更时重评。临时端口仅限此前获准的一次豆包测试，测试后已正常退出、恢复普通启动并核对端口关闭。候选不包含此路径。
- D2｜关联 Q2｜用户要求按工作台可信配置执行。程序仅从控制器启动时绑定的工作台配置文件读取权限和目录，不采信消息正文或模型参数。原生权限无法对应时拒绝，保留原客户端沙箱与人工操作。
- D3｜关联 Q3｜用户确认工作台每次询问对应 WorkBuddy 默认权限，不限制对应允许完全访问。工作目录内自动尚无确认的映射，不能放宽权限。
- D4｜替代 D1 的 AX 选型｜总控根据用户反馈暂缓。正式接入须后台运行，不抢焦点、不模拟输入、不开调试端口、不轮询。只有确认原生会话归属、权限、目录和完成事件后才恢复实现。

## 已暂缓的 AX 实验记录

- R1｜基于 ae98e22f 的未提交工作区。确认 CMB 原有五类入口没有可复用的两个桌面适配器。工作台、Agent Hub、插件共用现有控制器协议，动作和观察按入口隔离。回合从原生事件确认，历史仅为已确认回合的本地记录。
- F1｜豆包私有管道无响应，已改为无端口辅助功能。Doubao.app 2.43.6 独立 AX 首轮和续聊均匹配；另用真实 HTTP 控制器、Agent Hub 客户端和诊断插件通过六步，其他 CMB 客户端用测试替身隔离。后续增加可见行身份校验，待复核。
- F2｜WorkBuddy 从 5.13.2 自动更新到 5.14.2，旧管道不再响应，已改用系统辅助功能。空目录首轮标记匹配。确认会话文件中存在关联请求的 end_turn，续聊编辑阶段未通过，不自动发送。
- F3｜同名目录和跨权限风险。已增加工作台配置、原生工作区、会话与沙箱校验。负例覆盖同名目录、权限收紧、错误链路、中断、迟到回执与重复操作。
- 限制：依赖已授权的系统辅助功能、可见窗口和当前客户端结构。无法证明跨进程的账号连续性，重启后旧绑定不复用。尚未进行手机真机测试、发测或部署。

## 2026-12-31 后台接口复核

- 豆包 CLI 2.43.1 提供 ACP 标准输入输出、工作目录与指定会话恢复。隔离验证遇到设备注册失败和登录要求，未证明可使用现有桌面会话。
- WorkBuddy 5.14.2 自带启动器缺少可执行组件。独立 @tencent-ai/agent-harness 0.2.0-beta.16 能响应 JSON-RPC，但不接受启动器的 --acp-version v1 参数。未验证其能绑定桌面任务。官方本地助理发送接口未提供目录、任务及权限选择。
- 工作台权限修复可独立使用。局部保存 Agent 设置时保留已有权限，显式传入无效值时回到每次询问。此修复不启用任何新客户端。

## GitHub 调研与选型（2026-12-31）

以下结论来自公开仓库与文档。仓库作者的验证范围与本机验证分开记录，未在本机运行以下桥接项目。

### WorkBuddy

- 优先核对 [Codex-WorkBuddy-Desktop-Bridge](https://github.com/gosick233-cloud/Codex-WorkBuddy-Desktop-Bridge)。它通过 Sidecar 为任务创建独立 CLI Host，使用 ACP 和 SSE 接收 session_end，并把结果登记到桌面历史。[实现](https://github.com/gosick233-cloud/Codex-WorkBuddy-Desktop-Bridge/blob/main/workbuddy_bridge/acp.py)依赖 Windows 命名管道和动态服务端口，默认 fullAccess 不符合本项目权限要求。历史可见不能证明可以续接已有桌面会话。先核对 macOS 5.14.2 是否提供受支持的等价接口、回合标识和权限协商，再决定是否适配。
- [OpenBot 桥接](https://github.com/yummyyyyyyyyyyyyyyyyyyy/openbot-workbuddy-bridge)报告 5.11.3 已无旧 Host Gateway，使用 CDP 调用渲染进程 SDK。[workbuddy-remote](https://github.com/vergess3/workbuddy-remote) 和 [workbuddy-bridge](https://github.com/luoliabalabala/workbuddy-bridge) 同样依赖调试接口，排除。
- [Nia Teams](https://github.com/nia-teams/agent-bridge) 使用 CodeBuddy Agent SDK，可参考会话管理。[官方本地助理 API](https://open.workbuddy.cn/docs/openapi) 支持发消息和查询历史，但未提供指定本地任务、目录与权限的发送参数。文档中的实时 ACP 通道用于云端任务。

### 豆包

- [Codync](https://github.com/leepokai/Codync/blob/main/docs/upstream-agents/doubao.md) 和 [Antumi](https://github.com/flyhero/antumi/blob/main/docs/DOUBAO.md) 使用官方 CLI 的 doubao acp serve。优先核对独立授权后的会话 ID、目录、审批事件、断线恢复和桌面端双向可见性。若只能创建 CLI 自有会话，须单独确认产品范围。
- [Fullstop000/doubao-cli](https://github.com/Fullstop000/doubao-cli) 的桌面模式依赖 CDP，Headless 使用独立认证和非公开服务接口。[DSH 豆包桥接](https://github.com/wjingshan/dsh-doubao-bridge) 与 [OpenCLI](https://github.com/chefzejia/opencli/blob/main/docs/adapters/desktop/doubao-app.md) 也需要调试端口，均不直接采用。

## 后续调研边界与恢复条件

1. 默认只读公开资料。操作本机客户端、安装、重启、登录或发测试消息须另获授权。不得提取登录凭据、复用私密令牌或绕过原生审批。
2. 日常收发必须后台完成，不抢焦点、不模拟键鼠、不依赖可见窗口或控件状态，不开放浏览器调试端口。优先复用 CMB 插件与原生协议。
3. 只按可信配置绑定账号、工作目录、权限、会话与回合。禁止静默提权、代答或用自然语言规则判断意图和完成状态。
4. 用原生事件确认受理、成功、失败和取消。不轮询，不以历史更新或文字静止推断完成。结果不明时保留待核实状态，不自动重发。
5. 恢复开发前，分别证明两端能在 macOS 后台创建并续接目标会话，校验同名目录、权限收紧、跨窗口、断线和迟到回执。区分桌面、独立 CLI 与云端任务，分别记录验证版本和未验证项。借用代码前核对许可证和归属要求。
