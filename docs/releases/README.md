# 手机更新摘要

每次定义待发布手机版本时，由 AI 或发布人员依据本次实际变化编写 `<versionName>.json`，与 APK 的版本名称保持一致，例如：

```json
{
  "versionName": "1.0.26",
  "highlights": [
    "更新提醒更简洁，重要变化一眼看清",
    "新增更新进度弹窗，随时查看下载状态"
  ]
}
```

上面仅为格式示例，不代表已创建或发布该版本。

- 保留 1～3 条主要变化，每条最多 32 个字符，合计最多 90 个字符，不含序号、Markdown 或换行。
- 合并同类变化，用用户能理解的功能和体验描述；不堆砌内部模块名、接口、部署、签名、测试或验收记录。
- 没有值得单独提醒的变化时，可以只写「优化使用体验，修复已知问题」。不声称尚未实现的功能或未经确认的效果。
- `CHANGELOG.md` 继续完整记录实际改动及验证情况，无需为了手机展示而删减。摘要仅覆盖本次安装包实际包含的变化。
- 发布工具同时检查对应 CHANGELOG 版本章节与摘要文件，摘要缺失、版本不符或过长会阻止发布材料写入；不自动截断或从工程日志抽取首句。

签名清单仍使用 `notes` 字符串，每条摘要占一行，兼容旧客户端。新客户端遇到历史长说明时显示通用短句，不显示被截断的技术流水账。

## 各端日志与当前目录

手机完整版本日志为 `applications/call-phone-uni/CHANGELOG.md`，PC 工作台日志为 `applications/workbench/CHANGELOG.md`；根 `CHANGELOG.md` 继续保存跨端完整记录。手机摘要只描述本次 APK 包含的变化，不把 PC 未发布功能作为手机更新内容。

当前仓库目录迁移后的发布入口：

```sh
npm --prefix applications/call-phone-uni run pack:android:safe
node container/tools/app-update/cli.mjs prepare \
  --apk /绝对路径/新包.apk --baseline-apk /绝对路径/原正式包.apk \
  --base-url http://100.87.254.68:48080/api/v1/app-updates --lan true --schema 2 \
  --changelog applications/call-phone-uni/CHANGELOG.md \
  --notes docs/releases/实际版本.json --out .local/app-update/release
node container/scripts/smoke-app-update.mjs \
  .local/app-update/release/client.env /绝对路径/原正式包.apk applications/call-phone-uni
```

`pack:android:safe` 通过 HBuilderX 使用已配置的账号云端证书，只有最终打包成功才算成功，排队或提交成功不能算安装包完成。个人证书可运行 `node applications/call-phone-uni/scripts/pack-android-release.cjs --project applications/call-phone-uni`；签名配置仅保存在被忽略的 `.android-signing.local.json`。

原生插件或权限变化必须先生成包含本次原生代码的完整 APK。仅页面资源变化时，可用 `container/scripts/pack-android-offline.py --baseline 完整新原生包.apk --assets applications/call-phone-uni/dist/build/app --output 新包.apk --signing /忽略目录/签名配置.json` 重封；工具验证重封后的原生代码、证书与该完整原生基准一致，并逐个核对本次页面资源。不能把旧原生包替换页面资源当作原生插件更新。

发布材料和私钥均留在 `.local/app-update/`，只公开 `release/public/`。网络 smoke 验证清单签名、真实下载、版本、摘要、证书及 HEAD/Range，不会调用手机系统安装。
