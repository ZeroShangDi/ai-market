# 无障碍源码审查（2026-12-01）

范围：手机 Runtime、Operator、NativeDriver 与 Android 原生服务。先做源码审查，并按主 Agent 指示修复确定性 JS 祖先定位问题；不代表真机功能通过；源码可能与手机已装 1.0.28 不完全一致。与本次新增控制通信分别验证。

## 确定性缺陷

### 软件规则原先未在执行路径生效（本轮已修复）

`runtime/index.mjs` 的 `setAppRule` 和 `appRule` 只读写 Map；`execute`、`waitFor`、`invokeApp` 没有依据规则拒绝或等待确认。README 所写「规则只在 Runtime 内生效」与代码不符。设置某包为 deny 后，调用当前 Runtime 仍会进入 Operator。

最小修复：在 Runtime 统一观察实际前台应用并核对规则；launchApp 还需核对目标包。deny 返回明确拒绝，confirm 返回需要用户确认，由外层鉴权和待办绑定完成确认，不用提示词或任意布尔参数绕过。传输层不能自行声称规则已生效。

本轮已在 Runtime 调用路径加入 deny/confirm 检查，confirm 返回 NEEDS_CONFIRMATION，不由手机自行批准；相关测试通过。尚未配置规则时仍为 normal，细粒度审批绑定与真机验证仍待完成。

### 点击祖先回退遗漏根节点且跳过边界校验

`operator/index.mjs:22` 回退祖先循环条件 `i>1`，不能选 `n:0` 根节点。深层节点可找到中间父节点，但仅根可点击时误报不可操作。回退分支直接返回父 bounds 和中心点，没有沿用普通节点的有限值、正面积和屏幕边界校验。

已修复：统一复用节点几何校验，允许检查根节点；回退只改变目标定位，不降低可见、启用、尺寸和边界前置条件。新增 `operator-ancestor.test.cjs` 覆盖根祖先、屏外父节点和非法 bounds，两项测试及既有九项 Runtime/Operator 回归通过。

## 已确认存在的能力边界

- `pressKey`、`drag` 在现有 Kotlin `perform` 没有实现，默认返回 UNSUPPORTED。审查时手机接入 Agent 已将两者从 NativeDriver capabilities 移除；Schema 保留预留定义可以，但运行时不能公布为可用。
- 原生节点动作和启动应用返回 dispatched；手势回调完成返回 completed；两者 `verified` 始终 false。需要再次观察结果，不能以状态码直接认定按钮计数/输入/滚动目标达成。
- Android 30 以下截图不支持。截图失败返回系统原因码，不能替代为成功或空图。
- setText 依赖节点 ACTION_SET_TEXT，未实现输入法连接；只适用于真正 editable 且支持该动作的目标。

## 需要真机验证，不能仅凭源码判失败

### 快照与节点引用

快照 ID 是完整前台包、版本、display 和节点内容的 SHA-256。Operator 前读取一次，NativeService 动作前再读取并比较，能阻止界面已经变化时使用旧引用。动态时钟、输入法出现、加载文本和列表刷新都会改变快照；这些场景可能频繁 STALE_SNAPSHOT，应重新观察后由 Agent 决定，不自动重复写动作。

`nodeRef` 是根到子节点索引路径。原生 `node()` 又读取当前 rootInActiveWindow，快照比较和解析之间仍可能有窗口变化；当前全部在主线程同步完成，风险需通过弹窗/页面切换测试评估。不要取消旧快照校验来让测试通过。

### 坐标系

节点 bounds 使用 `getBoundsInScreen`，display 使用无障碍服务 `resources.displayMetrics`；是否包含状态栏/导航栏、旋转和窗口缩放的差异需实际比对。建议记录屏幕像素尺寸、节点边界和截图尺寸，仅在专用测试页核对，不收集私人正文。若不一致，再切到与截图/手势一致的真实 display 指标。

### 截图与生命周期

截图使用默认显示的 `takeScreenshot` → HardwareBuffer → Bitmap → JPEG → Base64。需检查真实成功/安全窗口失败、方向、内存、尺寸和 WS payload 上限；当前无缩图，高清机 JPEG 可能比节点回执大得多。传输层不能按小 JSON 消息上限误拒截图。

Bridge 的 watchdog 在异步 gesture/screenshot 成功后没有及时移除 Runnable；闭包 finished 能避免二次 callback 和错误释放 busy，所以暂不判为功能阻断。建议 finish 中统一取消 watchdog，降低积累。

当前 NativeDriver 等待原生 callback，取消后不会假称已撤回。App 后台后 JS/WS 是否继续执行、系统回收后原生服务与 JS 会话如何重建，需要真机验证。新传输的 stop/断线应停止接受新动作并取消排队，不把已派发动作重新发送。

## 建议基础测试顺序

1. 能力发现、observe 字段与截图尺寸，确认旧快照拒绝。
2. 专用控件节点点击、坐标点击、祖先回退、长按。
3. 普通输入覆盖/追加/中文/空串，密码目标明确拒绝。
4. 节点 scroll、坐标 swipe、前后台与返回/主页/最近任务、启动测试应用。
5. waitFor、超时、排队取消、暂停、断连和重连后的旧 epoch/请求不重放。
6. 错误包、不可见/禁用/歧义/越界目标及软件规则的负向验证。

每项以「网络命令 → Runtime/Operator 回执 → USB 独立后置观察」保存证据，逐项记录 passed/failed/unsupported/blocked，不将未执行项计为通过。

## 提交前复审

- 修复控制 WS 收到合法 JSON 原始值（例如 null）时的未捕获异常，异常帧按协议关闭连接，并补充回归。
- 已完成回执的正文缓存限制为合计 4 MiB，释放已完成指令正文；超出缓存的重复查询返回 `unknown/RECEIPT_DATA_EVICTED`，仍保留指纹与请求 ID，不重新执行动作。
- 手机自动测试 106 项通过，类型检查通过；agent-link 自动测试 23 项及 TypeScript 构建通过。
- 完整真机观察、操作与独立结果核验尚未完成：手机到电脑网络地址不可达，USB 频繁断开。测试基座安装成功不等同于动作验收。
