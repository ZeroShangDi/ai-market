# 手机控制通信与验证架构

更新：2026-12-01。本文区分已实现的协议链路与尚未完成的真机能力验收。

## 分层

1. Agent 使用 `plugins/mobile-control` 的受管理入口，提交结构化 Runtime 调用；不把控制动作写成聊天消息，也不上传代码执行。
2. `agent-link` 认证宿主请求，绑定设备 ID、连接代次、请求 ID 和截止时间，将命令转发到独立 WS 控制连接。
3. 手机用户在权限页选择已配对电脑并主动开启控制；手机用配对凭据连接 `/api/control/socket`，默认不自动开启。
4. 手机 `ControlSession` 检查信封、持久记录已接受 ID，剥离外层字段后调用 `dispatchRuntimeCall`。
5. Runtime 管理队列、限频、等待、暂停停止和 App 规则；Operator 校验纯动作、定位和快照；NativeDriver 调用本应用 Android 无障碍桥接。
6. Android 回执经原链路返回，始终保留 `verified:false`；Agent 再读取界面判断业务结果。测试时额外使用 USB ADB 独立核验，ADB 不代替无障碍执行。

## 执行语义

- 手机 hello 注册实际能力与新连接代次；旧连接代次的命令拒绝执行。
- 宿主请求和手机接收都在副作用之前记录已接受 ID；重启或断线后不会重新执行结果不确定的动作。
- `dispatched` 只表示系统接受动作；`completed` 表示观察或原生手势回调完成。两者均不直接证明业务目标达成。
- `failed` 表示明确拒绝或未执行，`unknown` 表示效果无法确认。unknown 不自动重放；取消已执行的原生动作不假称成功撤回。
- 宿主最多保留 10000 个请求 ID 指纹，手机接受清单至少保留一天，容量满拒绝新请求。宿主磁盘不保存屏幕、输入或结果正文；敏感内容不写诊断日志。
- 解绑撤销既有控制连接；用户停止后不自动恢复开启。离开本 App 仍保留控制会话，以便操作其他软件，Android 后台实际持续性待真机验证。

## 已实现与边界

协议、真实 WS 与手机 ControlSession 联调、JS Runtime/Operator 校验均已有自动测试。当前 NativeDriver 公布 11 个原生已有分支的动作，不公布未实现的 pressKey、drag；是否能在特定机型实际完成必须逐项验收。

当前信任边界为已认证宿主和手机主动开启的一台电脑。按 Agent、任务与人工待办细分授权尚未接入，不应直接作为无人值守的生产控制服务。Runtime 的 confirm 只返回 NEEDS_CONFIRMATION，不自行批准，也不接受远程布尔值绕过；未来应绑定现有服务端审批。

仍需研究的架构项：后台/锁屏连接生命周期、服务重建、能力版本化、细粒度授权、任务取消与已执行效果核对、截图体积与屏幕坐标一致性，以及通用 App 函数注册。不得将未验收分支标为可用。

## 开发与安装

手机现有正式包没有 HBuilderX 的 PullDebugActivity，不能直接资源同步。需一次包含原生插件的自定义调试基座，此后 JS/页面/WS 可直接运行；修改原生插件时才重做基座。

自定义基座和正式包签名可能不同。HBuilderX 有安装失败后卸载重试路径，因此保留正式数据时应使用隔离测试包名 `uni.UNID608100.controltest`。不要用卸载正式 App、修改签名块或关闭验证来解决签名冲突。

测试脚本与矩阵见 [真机验证](../issues/accessibility-validation-2026-12-01.md) 和 [脚本说明](../../applications/call-phone-uni/scripts/operator-control-test.README.md)。源码审查见 [审查记录](../reviews/accessibility-source-audit-2026-12-01.md)。
