# portable-operator 原生 API

Android 无障碍原生模块参考。本文描述当前实现，不代表所有能力已经真机验收。JS 调用方应优先使用 [Operator 控制器](api.md)，由控制器校验与解析目标；不要绕过控制器直接接受外部输入。

## 导入与基础使用

```ts
import { operatorReady, operatorExecute } from '@/uni_modules/portable-operator';

if (operatorReady()) {
  operatorExecute(
    JSON.stringify({ action: { operation: 'observe', arguments: {} } }),
    (raw) => {
      const result = JSON.parse(raw);
      // result.data 是界面快照；不写入诊断日志。
    },
  );
}
```

## 导出 API

### operatorReady()

```ts
function operatorReady(): boolean;
```

无参数。返回当前进程是否持有已连接的 OperatorService。不会打开权限页或自动申请授权；true 也不保证此刻能取得活动窗口。

### operatorExecute(payload, callback)

```ts
function operatorExecute(
  payload: string,
  callback: (result: string) => void,
): void;
```

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| payload | string | 是 | NativePayload 的 JSON 字符串 |
| callback | `(result:string)=>void` | 是 | 接收 JSON 格式 Result；每次请求只完成一次 |

返回值为 void，通过回调返回结果。Android 主线程执行；同时只允许一个原生调用，繁忙返回 BUSY。10 秒看门狗返回 unknown/NATIVE_TIMEOUT，不能视为动作未发生。桥接没有取消方法，也不自动重试。

## NativePayload

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| action | `{operation,arguments}` | 是 | [控制器动作](api.md)，原生不重复完整 JSON Schema 校验 |
| snapshotId | string | 否 | 执行动作前重新读取快照并检查一致性 |
| resolved | object | 部分动作需要 | 控制器已解析的目标，见下表 |
| gesture | GesturePoint[] | swipe 需要 | 2～121 个路径点；首点 timeMs=0，之后严格递增 |

### resolved

| 字段 | 类型 | 使用场景 |
| --- | --- | --- |
| target.nodeRef | string | click、longClick、setText、scroll 的节点树路径 |
| target.point | `{x:number,y:number}` | 坐标点击、长按；指定长按时长时也需要 |
| target.bounds | `{left,top,right,bottom}` | 控制器计算的几何信息，原生不以它代替节点检查 |
| from / to | 解析后的目标 | NativeDriver / Runtime 用于生成 swipe 路径；原生实际消费 gesture |

原生不识别 target.match；属性查找、唯一性与祖先回退由控制器完成。

### GesturePoint

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| x / y | integer | 屏幕物理像素，不能越界 |
| timeMs | integer | 从 0 开始的采样时间；末点决定总时长，100～5000ms |

Android Path 使用路径几何与总时长，不执行每点的独立时间节奏。

## 动作与 Android API 对照

| operation | 原生实现 | 成功回执 | 限制 |
| --- | --- | --- | --- |
| observe | rootInActiveWindow + 节点树遍历 | completed + Snapshot | 活动窗口；最多 2000 节点、64 层 |
| click（节点） | ACTION_CLICK | dispatched | 节点可见、启用、clickable |
| longClick（节点、未指定时长） | ACTION_LONG_CLICK | dispatched | 节点可见、启用、longClickable |
| click / longClick（坐标或指定长按时长） | dispatchGesture 单点触摸 | completed | 手势取消为 unknown；指定时长的节点长按需提供中心点 |
| setText | ACTION_SET_TEXT | dispatched | editable；拒绝密码节点；replace=false 追加至原文本末尾 |
| scroll | ACTION_SCROLL_UP/DOWN/LEFT/RIGHT | dispatched | scrollable；一次语义滚动 |
| swipe | dispatchGesture + Path | completed | 需 gesture；取消为 unknown |
| back | GLOBAL_ACTION_BACK | dispatched | 无业务完成保证 |
| home | GLOBAL_ACTION_HOME | dispatched | 同上 |
| recentApps | GLOBAL_ACTION_RECENTS | dispatched | 同上 |
| launchApp | getLaunchIntentForPackage + startActivity | dispatched | 无启动入口时 TARGET_NOT_FOUND |
| screenshot | takeScreenshot(DEFAULT_DISPLAY) | completed + Screenshot | Android 30+ |

pressKey、drag 原生尚未实现。原生节点动作被拒绝时直接 failed，不自动追加坐标点击。

## 示例

### 点击已解析节点

```json
{
  "action": {"operation":"click","arguments":{"expectedPackage":"com.example.app","target":{"match":{"text":"发送"}}}},
  "snapshotId": "当前快照ID",
  "resolved": {"target":{"nodeRef":"n:0.2","point":{"x":120,"y":320}}}
}
```

这里的 match 只是原动作内容，原生真正使用 resolved.target.nodeRef。正常由 Operator 生成整个信封。

### 两点滑动

```json
{
  "action": {"operation":"swipe","arguments":{"expectedPackage":"com.example.app","from":{"point":{"x":200,"y":600}},"to":{"point":{"x":200,"y":200}},"durationMs":600}},
  "gesture": [{"x":200,"y":600,"timeMs":0},{"x":200,"y":200,"timeMs":600}]
}
```

## 返回值

与控制器共享 [Result、Snapshot、Node、Screenshot 定义](api.md#返回值)。回调返回 JSON 字符串，verified 固定为 false。

截图当前为原尺寸 JPEG、质量 82、无换行 Base64；没有缩放、编号叠加、隐藏悬浮窗或 Android 34 窗口截图的封装。截图失败返回错误，不返回 secure=true 的替代图片。

## 原生错误码

| code | 含义 |
| --- | --- |
| BUSY | 前一个原生请求尚未完成 |
| ACCESSIBILITY_UNAVAILABLE | 无已连接服务或无活动窗口 |
| NATIVE_TIMEOUT | 10 秒未收到最终回执，结果未知 |
| INVALID_ARGUMENT | 参数或手势路径不合法 |
| UNSUPPORTED | 未实现动作或 Android 版本不支持 |
| TARGET_NOT_FOUND | 节点路径不存在或应用无启动入口 |
| TARGET_NOT_ACTIONABLE | 节点不可操作 |
| WRONG_APPLICATION / STALE_SNAPSHOT | 应用或快照变化 |
| OUT_OF_BOUNDS / PASSWORD_TARGET | 坐标越界 / 密码框写入 |
| SNAPSHOT_LIMIT | 节点数或深度超过限制 |
| NATIVE_REJECTED | Android 返回动作未接受 |
| SCREENSHOT_FAILED | 图片处理失败 |
| SCREENSHOT_FAILED_<数字> | Android 截图失败回调的原始错误码 |
| EXECUTION_UNCONFIRMED | 未归类异常，不暴露原始异常正文 |

## 环境与职责

需要原生模块编译进 App，并由用户在系统中开启对应无障碍服务；H5 不能提供 Android 无障碍能力。截图额外要求 Android 30+，受保护窗口和系统限制可能导致失败。原生层不包含网络、授权 UI、限流、软件规则或任务规划；直接调用不能获得 Runtime 的约束。

源码：[UTS 导出](../../../uni_modules/portable-operator/utssdk/app-android/index.uts)、[桥接](../../../uni_modules/portable-operator/utssdk/app-android/OperatorBridge.kt)、[服务](../../../uni_modules/portable-operator/utssdk/app-android/OperatorService.kt)。
