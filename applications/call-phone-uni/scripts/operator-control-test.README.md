# 网络控制与 USB 独立核验

此脚本通过 `plugins/mobile-control/cli.mjs` 下发全部命令。ADB 只执行 `get-state`、`uiautomator dump /dev/tty`、`screencap -p` 来核验结果；不使用 ADB input 或 USB 注入动作。

先确认手机已配对、桌面连接可用并已开启系统无障碍服务并手动开启手机控制，再打开「无障碍测试」专用页面。脚本不会替用户打开业务 App 或自动授予权限。指定唯一 ADB 设备序列号与本机私有配置：

```sh
node applications/call-phone-uni/scripts/operator-control-test.mjs \
  --config /private/path/control.json \
  --device d4400cd9 \
  --adb /Applications/HBuilderX.app/Contents/HBuilderX/plugins/launcher-tools/tools/adbs/adb
```

默认包名 `uni.UNID608100`，隔离测试包可用 `--package` 指定。配置沿用插件 `baseUrl`、`tokenFile` 或 `hostToken` 格式，凭据不写报告、不提交仓库。

基础阶段覆盖观察、截图、节点和坐标点击、带时长长按、普通输入、语义滚动、坐标滑动，以及错误前台包、越界点和密码目标的拒绝路径。通过 ADB 独立确认计数、输入回显与滚动位置。另通过 CLI 验证等待可见控件、等待超时、测试 App 的空函数清单和调用未知函数。 `dispatched` 或 `completed` 单独不算通过。

选择器不唯一、USB 不可用、测试页缺失/改变则 blocked，不盲目挑第一个目标。执行结果 unknown 后停止后续写动作，不自动重放。没有 USB 时仍可只读 network observe，但写动作不会宣称 USB 验证通过。

只在 ADB 确认仍处于专用页时保存可取得的网络图与 ADB 图。截图标为 blocked，待人工比对后再记录结果。pressKey/drag 依据能力发现列为 unsupported 或 blocked。

## 独立导航验证

`--phase navigation` 只列出待执行项目。为避免在测试中离开用户正在使用的应用，单独在允许切换界面的设备上，通过同一插件 CLI 逐条执行。每步都先确认当前界面和预期目的地。ADB 只用于读取界面或焦点活动。

| 动作 | 起始界面 | 独立成功条件 |
| --- | --- | --- |
| `back` | 从「权限设置」进入专用测试页 | 回到同一 App 的「权限设置」，可见「检查无障碍读取」 |
| `home` | 本 App 界面 | 系统默认桌面进入前台 |
| `recentApps` | 已确认的系统桌面 | 厂商对应的最近任务界面出现，包含测试 App 的任务卡片。部分设备由桌面自身显示最近任务，需要检查界面标记 |
| `launchApp` | 已确认的桌面或最近任务界面 | 目标包 `uni.UNID608100` 进入前台，保持原有配对状态。隔离测试包使用其实际包名 |

前三项可用 `expectedPackage` 约束起始包。启动动作使用测试 App 的 `packageName`。遇到未知回执时停止后续导航，通过独立观察确认实际界面。

结果位于 `.local/control-validation/run-<timestamp>/report.json`，可通过 `--output` 指定私有目录。报告只存请求 ID、回执状态/错误码和专用测试控件摘要，不保存完整节点树、输入正文或令牌。截图仅限已确认的专用测试页；请在验收后按需删除本机证据。

退出码：0 全部通过/不支持；1 存在失败；2 存在 blocked，表示验收尚不完整。完整命令列表与能力并不等于全部已验收。
