# 手机控制通信接收

仅在用户于「权限设置 → 开启控制」选择已配对电脑后，连接 `agent-link /api/control/socket`。使用现有配对 Bearer 凭据；默认关闭，不持久化“已开启”状态。控制指令与聊天正文分离，不提供远程源码执行。

`session.mjs` 处理连接代次、有效期、请求去重、取消与回执，动作继续经 `dispatchRuntimeCall → Runtime → Operator → NativeDriver`。请求在实际执行前写本机 accepted 清单，至少保留一天；同 ID 不再次执行，存储失败/容量满则拒绝。断线停止旧 Runtime，等待已派发原生动作结束后才新建连接代次，不把旧任务重发给新连接。

协议：手机 `hello {deviceId,epoch,capabilities}`，服务端 `ready {deviceId,deviceEpoch}`；执行消息含 `type:'execute',requestId,deviceId,deviceEpoch,expiresAt,call`；手机回 `type:'result',requestId,deviceEpoch,result`。`expiresAt` 是最长 120 秒的 ISO 时间。取消必须匹配 `deviceEpoch`，取消执行中原生手势不保证撤回，也不伪造成功。

无障碍需要控制其他 App，因此普通 onHide 不自动销毁连接。用户可在权限页或专用控制测试页停止，停止与进程退出后不自动恢复开启。Android 对后台 JS 的限制仍需真机验证，当前不宣称前台服务或锁屏持久连接已实现。

测试页 `pages/control-test/index` 只包含无业务副作用的测试控件。USB 只核验真实动作结果，不替代网络执行链路。NativeDriver 不声明原生尚未实现的 pressKey/drag。

Runtime 中配置的 `confirm` 和 `deny` 规则在执行前检查。`confirm` 返回 NEEDS_CONFIRMATION，等待外层既有授权/待办工作流接入，不在手机弹窗中自动批准，也不接受远程批准字段作为绕过方式。未配置的 App 规则为 normal；用户开启控制即授权所选电脑进行当前会话内操作。
