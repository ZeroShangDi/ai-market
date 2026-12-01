# 网络控制与 USB 独立核验

此脚本通过 `plugins/mobile-control/cli.mjs` 下发全部命令。ADB 只执行 `get-state`、`uiautomator dump /dev/tty`、`screencap -p` 来核验结果；不使用 ADB input 或 USB 注入动作。

先在手机主动开启控制，打开「无障碍测试」专用页面。脚本不会替用户打开业务 App 或自动授予权限。指定唯一 USB 序列号与本机私有配置：

```sh
node applications/call-phone-uni/scripts/operator-control-test.mjs \
  --config /private/path/control.json \
  --device d4400cd9 \
  --adb /Applications/HBuilderX.app/Contents/HBuilderX/plugins/launcher-tools/tools/adbs/adb
```

默认包名 `uni.UNID608100`，隔离测试包可用 `--package` 指定。配置沿用插件 `baseUrl`、`tokenFile` 或 `hostToken` 格式，凭据不写报告、不提交仓库。

当前基础阶段实际尝试：network observe、network screenshot、节点/坐标点击、长按、普通输入，以及错误前台包、越界点、密码目标三项拒绝验证。点击/长按须由 USB 确认计数增加，输入须由 USB 读取「输入结果」确认；`dispatched` 或 `completed` 单独都不算通过。

选择器不唯一、USB 不可用、测试页缺失/改变则 blocked，不盲目挑第一个目标。执行结果 unknown 后停止后续写动作，不自动重放。没有 USB 时仍可只读 network observe，但写动作不会宣称 USB 验证通过。

截图保存网络图与可取得的 USB 图，默认标 blocked，需人工比对后再补证据，不能仅凭图片字节存在判通过。scroll/swipe/waitFor 需要专用后置条件，当前列为 blocked；`--phase navigation` 仅列 back/home/recentApps/launchApp 的单独测试待办，不自动离开测试页面。pressKey/drag 依据能力发现列 unsupported 或 blocked。

结果位于 `.local/control-validation/run-<timestamp>/report.json`，可通过 `--output` 指定私有目录。报告只存请求 ID、回执状态/错误码和专用测试控件摘要，不保存完整节点树、输入正文或令牌。截图仅限已确认的专用测试页；请在验收后按需删除本机证据。

退出码：0 全部通过/不支持；1 存在失败；2 存在 blocked，表示验收尚不完整。完整命令列表与能力并不等于全部已验收。
