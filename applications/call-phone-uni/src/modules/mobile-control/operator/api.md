# Operator 控制器 API

本文按当前源码描述接口，供调用方像查组件 API 一样查阅。原生编译、安装与逐项真机验收是不同状态；以下能力已实现，但本轮尚未完成逐项真机验收。

## 快速开始

```ts
import { Operator } from './index.mjs';
// App 中 NativeDriver 通过 uni 的 @ 路径加载。
import { NativeDriver } from './native-driver';
const operator = new Operator(new NativeDriver());
const result = await operator.execute({ operation: 'observe', arguments: {} });
```

生产调用经 Runtime 排队；直接调用 Operator 不包含限流、暂停和应用权限规则。

## 实例 API

| 方法 / 属性 | 类型 | 说明 |
| --- | --- | --- |
| `new Operator(driver)` | `Operator` | driver 提供 capabilities、observe、perform |
| `execute(action, options?)` | `Promise<Result>` | 校验、读取当前界面、定位并执行 |
| `options.signal` | `AbortSignal` | 派发前取消；派发后等待原生真实回执 |
| `options.gesture` | `({snapshot,resolved,action}) => Point[]` | 内部手势路径生成钩子，通常由 Runtime 提供 |
| `driver.capabilities` | `string[]` | 实际支持列表；不能按 Schema 的预留项判断支持 |

## Action

```ts
type Action = { operation: string; arguments: Record<string, unknown> };
```

不接受额外字段；设备、请求 ID、过期时间和连接信息不属于本接口。动作及参数均经过 Schema 校验。

## Target 目标定位

三种结构只能选择一种：

| 类型 | 格式 | 说明 |
| --- | --- | --- |
| 属性匹配 | `{match:{resourceId?,text?,description?,role?}}` | 至少一个属性，每个为 1～256 字符；精确 AND 匹配 |
| 节点引用 | `{snapshotId,nodeRef}` | 两项必填，均为 1～256 字符；必须来自当前快照 |
| 坐标 | `{point:{x,y}}` | 非负整数，屏幕物理像素，必须在当前显示范围内 |

匹配多个返回 TARGET_AMBIGUOUS；不自动选择第一个。节点须可见、启用且几何有效。点击/长按可向上寻找支持对应动作的祖先；没有可操作节点时返回错误，不再无条件尝试坐标。setText、scroll 不接受纯坐标。

## 指令 API

下表“默认 —”表示无默认值；必填由“必填”列决定。

### observe

读取前台活动窗口。返回 Snapshot；最多 2000 节点、64 层深度，超限失败，不截断冒充完整结果。

参数：空对象 `{}`。

```json
{
  "operation": "observe",
  "arguments": {}
}
```

### screenshot

Android 30+。返回 Screenshot；独立截图，不保证与上一次 observe 同一时刻。

参数：空对象 `{}`。

```json
{
  "operation": "screenshot",
  "arguments": {}
}
```

### click

节点使用 ACTION_CLICK；纯坐标使用触摸手势。节点回执为 dispatched；手势完成为 completed。

| 参数 | 类型 | 必填 | 默认 | 约束 |
| --- | --- | --- | --- | --- |
| expectedPackage | string | 是 | — | 最短 `1`；最长 `256` |
| target | Target | 是 | — | 见 Target |

```json
{
  "operation": "click",
  "arguments": {
    "expectedPackage": "com.example.app",
    "target": {
      "match": {
        "text": "发送"
      }
    }
  }
}
```

### longClick

未指定时长的节点目标使用 ACTION_LONG_CLICK；指定时长则在目标中心执行手势。纯坐标默认 600ms。

| 参数 | 类型 | 必填 | 默认 | 约束 |
| --- | --- | --- | --- | --- |
| expectedPackage | string | 是 | — | 最短 `1`；最长 `256` |
| target | Target | 是 | — | 见 Target |
| durationMs | integer | 否 | 见说明 | 最小 `400`；最大 `3000` |

```json
{
  "operation": "longClick",
  "arguments": {
    "expectedPackage": "com.example.app",
    "target": {
      "point": {
        "x": 120,
        "y": 320
      }
    },
    "durationMs": 800
  }
}
```

### setText

使用 ACTION_SET_TEXT；replace=false 表示将文字追加到原文本末尾，并非光标位置输入。空字符串可清空。密码框拒绝；不自动点击发送或收起键盘。

| 参数 | 类型 | 必填 | 默认 | 约束 |
| --- | --- | --- | --- | --- |
| expectedPackage | string | 是 | — | 最短 `1`；最长 `256` |
| target | Target | 是 | — | 见 Target |
| text | string | 是 | — | 最长 `6000` |
| replace | boolean | 否 | true | 见 Target |

```json
{
  "operation": "setText",
  "arguments": {
    "expectedPackage": "com.example.app",
    "target": {
      "match": {
        "resourceId": "com.example.app:id/input"
      }
    },
    "text": "测试文字"
  }
}
```

### swipe

起终点均支持 Target，解析为屏幕点。Runtime 可生成曲线路径；直接 NativeDriver 调用提供两点直线。Android 保证路径与总时长，不保证逐点时间节奏。

| 参数 | 类型 | 必填 | 默认 | 约束 |
| --- | --- | --- | --- | --- |
| expectedPackage | string | 是 | — | 最短 `1`；最长 `256` |
| from | Target | 是 | — | 见 Target |
| to | Target | 是 | — | 见 Target |
| durationMs | integer | 否 | 600ms | 最小 `100`；最大 `5000` |

```json
{
  "operation": "swipe",
  "arguments": {
    "expectedPackage": "com.example.app",
    "from": {
      "point": {
        "x": 200,
        "y": 600
      }
    },
    "to": {
      "point": {
        "x": 200,
        "y": 200
      }
    },
    "durationMs": 600
  }
}
```

### scroll

对目标容器执行一次 Android 方向滚动，不提供距离参数，不保证像素位移。

| 参数 | 类型 | 必填 | 默认 | 约束 |
| --- | --- | --- | --- | --- |
| expectedPackage | string | 是 | — | 最短 `1`；最长 `256` |
| target | Target | 是 | — | 见 Target |
| direction | enum | 是 | — | up / down / left / right |

```json
{
  "operation": "scroll",
  "arguments": {
    "expectedPackage": "com.example.app",
    "target": {
      "snapshotId": "观察返回的快照ID",
      "nodeRef": "n:0.2"
    },
    "direction": "down"
  }
}
```

### back

执行系统返回。

| 参数 | 类型 | 必填 | 默认 | 约束 |
| --- | --- | --- | --- | --- |
| expectedPackage | string | 否 | — | 最短 `1`；最长 `256` |

```json
{
  "operation": "back",
  "arguments": {}
}
```

### home

执行系统主页。

| 参数 | 类型 | 必填 | 默认 | 约束 |
| --- | --- | --- | --- | --- |
| expectedPackage | string | 否 | — | 最短 `1`；最长 `256` |

```json
{
  "operation": "home",
  "arguments": {}
}
```

### recentApps

执行系统最近任务。

| 参数 | 类型 | 必填 | 默认 | 约束 |
| --- | --- | --- | --- | --- |
| expectedPackage | string | 否 | — | 最短 `1`；最长 `256` |

```json
{
  "operation": "recentApps",
  "arguments": {}
}
```

### launchApp

按包名查找启动 Intent；无可启动入口返回 TARGET_NOT_FOUND，不等同于确认应用已显示。

| 参数 | 类型 | 必填 | 默认 | 约束 |
| --- | --- | --- | --- | --- |
| packageName | string | 是 | — | 格式 `^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$` |

```json
{
  "operation": "launchApp",
  "arguments": {
    "packageName": "com.example.app"
  }
}
```

## 返回值

```ts
type Result = {
  status: 'completed' | 'dispatched' | 'failed' | 'unknown';
  verified: false;
  data?: Snapshot | Screenshot;
  error?: { code: string };
};
```

| status | 含义 | 后续处理 |
| --- | --- | --- |
| completed | 观察/截图完成，或原生手势完成 | 需要时再观察业务效果 |
| dispatched | Android 接受节点、全局动作或启动请求 | 重新观察，不能直接当业务完成 |
| failed | 明确拒绝或派发前校验失败 | 根据错误修正参数或权限 |
| unknown | 可能已执行但无法确认 | 先观察，禁止盲目重放 |

`verified` 固定为 false，不因原生回调成功变为 true。

### Snapshot

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| snapshotId | string | 根据当前快照内容计算的 SHA-256，界面不变时可相同 |
| foregroundPackage | string | 活动窗口所属包名 |
| appVersion | string | 应用版本，读取失败为空字符串 |
| display | `{width:number,height:number}` | 当前显示尺寸，物理像素 |
| nodes | Node[] | 活动窗口节点，非全部应用/全部窗口 |

### Node

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| nodeRef | string | 树路径，例如 n:0.2；并非跨快照稳定 ID |
| resourceId | string | Android 资源 ID，可能为空 |
| role | string | Android className，非网页 ARIA role |
| text / description | string | 文本 / contentDescription；密码节点为空 |
| bounds | `{left,top,right,bottom}` | 屏幕坐标矩形 |
| visible / enabled | boolean | 可见 / 启用 |
| clickable / longClickable | boolean | 支持点击 / 长按 |
| editable / scrollable | boolean | 支持编辑 / 滚动 |
| password | boolean | 密码节点标记 |

### Screenshot

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| mime | string | 当前固定 image/jpeg |
| base64 | string | 无 data URL 前缀的图片编码 |
| width / height | number | 图片像素尺寸 |
| secure | boolean | 成功返回时为 false；受保护画面失败，不伪造图片 |

## 错误码

| code | 说明 |
| --- | --- |
| INVALID_ARGUMENT | 参数格式错误或存在额外字段 |
| ACCESSIBILITY_UNAVAILABLE | 服务未就绪或无法读取活动窗口 |
| UNSUPPORTED | 不在实际能力列表中 |
| CANCELLED | 派发前取消 |
| STALE_SNAPSHOT | 引用快照已变化 |
| WRONG_APPLICATION | 当前应用与 expectedPackage 不一致 |
| TARGET_NOT_FOUND / TARGET_AMBIGUOUS | 无匹配 / 多个匹配 |
| TARGET_NOT_ACTIONABLE | 目标不可见、禁用或不支持动作 |
| OUT_OF_BOUNDS / NODE_REQUIRED | 坐标越界 / 此动作要求节点 |
| PASSWORD_TARGET | 禁止向密码节点写入 |
| INVALID_SNAPSHOT / INVALID_NATIVE_RECEIPT | driver 返回格式不满足要求 |
| NATIVE_REJECTED | Android 拒绝动作 |
| EXECUTION_UNCONFIRMED | 未归类异常，无法确认执行情况 |

原生直接返回的 NATIVE_TIMEOUT、SNAPSHOT_LIMIT、SCREENSHOT_FAILED 等也可能透传。具体原生行为见[原生 API](native-api.md)。

## 预留与边界

pressKey、drag 仅有 Schema 预留，NativeDriver 未声明支持，调用返回 UNSUPPORTED。控制器不包含网络、配对、任务规划、限流、审批 UI 或具体 App 的业务流程。运行时职责见[Runtime 文档](../runtime/README.md)。

源码：[Operator](index.mjs)、[NativeDriver](native-driver.ts)、[动作 Schema](contracts/action.schema.json)。
