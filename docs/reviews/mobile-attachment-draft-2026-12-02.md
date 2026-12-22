# 手机附件草稿开发与验收记录

日期：2026-12-02（北京时间）。状态：开发及自动验证完成，待人工验收；未合并、未发布、未生成 APK。

## Git Flow 与隔离范围

- 基准分支：`codex/feature/mobile-pc-integration`。
- 基准提交：`091476dab9fc49e5bdeff625c37e0d54edf31c34`。
- 功能分支：`codex/feature/mobile-attachment-draft`，由 `git flow feature start mobile-attachment-draft` 创建。
- Worktree：`/private/tmp/ai-market-attachment-draft`。原工作区 `/Users/v-shangjunhao/MyProject/ai-market` 保留原分支及其他任务的修改。
- Git Flow 通过本次命令的 `git -c` 参数指定 develop 为基准分支，master 为现有 `codex/architecture/multi-app-platform`，feature 前缀为 `codex/feature/`；不替换公共分支命名。Git Flow 保存了该功能分支的 base 关联。
- 提交检查已通过 `node container/scripts/install-git-hooks.mjs` 安装，未绕过 hook。

## 实现范围

单图片/文件选择后仅进入页面草稿，支持移除、文字组合及一次发送；失败保留原草稿，相同输入重试复用 clientId 和已上传附件。发送中的重复点击被阻止；未知发送结果不自动重放。历史同一消息显示原文及所有图片/文件附件，沿用原来源和接收回执，语音不进入草稿。

H5 释放 Blob URL、选择器 DOM 和 focus/cancel 监听；Android 文件通过原有 SAF 选择器复制到私有缓存，相册/相机图片也使用自有副本。只删除自有副本，不删除用户源文件。页面卸载清理草稿，正在发送的副本待请求结束释放；点击发送后离页不会自动撤销请求。

共享 SAF 实现提取至 `container/shared/android-document-picker.ts`，原 `container/mobile/src/services/android-document-picker.ts` 兼容导出。文件限制 25 MB，不接受空文件；无法确认文档大小时提示保存到本机后重新选择。一次选择一个附件，未实施跨页面草稿持久化、非 Android 原生文件选择或杀进程后的缓存回收。

## 自动验证

- 手机 `npm test`：120 项，118 通过，2 项现有原生依赖打包用例按环境条件跳过，0 失败。本轮新增 12 项行为用例，包括并发防重、上传失败、丢响应幂等重试、文本/作用域变更、草稿与来源/回执映射、移除/替换/离页释放、H5 取消兜底、Android 取消/超时/回调恢复/缓存限制和源图片保护。
- 手机 `npm run type-check`：通过。
- 手机 `npm run build:h5`：通过；仅有现有 Sass legacy API 弃用提示。
- 手机 `npm run build:app`：通过，为 App 资源编译，不等于原生 APK 打包或真机运行。
- 原 container/mobile `NODE_PATH=<现有手机依赖目录> node --test container/mobile/tests/*.test.cjs`：47 项全部通过。
- agent-hub `npm run build` 与 `node --test test/conversation-routing.test.mjs test/read-receipts.test.mjs test/chat-source.test.mjs`：15 项全部通过，覆盖附件不进入快速纯文本模式、真实接收回执和来源。监听临时本机 HTTP 的回执测试在获准的沙箱外运行后通过。
- `git diff --check`：通过。测试复用本机已有依赖，不提交依赖目录或构建产物。

以上自动检查不代表 Android SAF 真实桥接、相机/相册、Agent 原文件读取或浏览器实际交互已人工验收。

## 人工验收步骤

1. 在此 worktree 手机目录启动 `npm run dev:h5`，从 Agent 列表进入已配对的真实会话。先发送纯文字，核对未读/真实接收回执和回复来源。
2. 从「更多」分别选择图片与文件。确认消息区未新增消息、Agent 未收到请求、输入框出现草稿；输入文字后点击发送，确认只有一条含正文与附件的消息。另分别验证纯图片、纯文件。
3. 取消选择、移除草稿，再重新选择。确认取消不丢已有内容；移除不发送；离开页面再进入不恢复旧草稿。附件查看及历史重进应显示同条正文与全部附件。
4. 在上传前断网后发送，确认明确失败、正文和附件仍在；恢复连接后手动重试。模拟发送响应丢失时，核对重试不产生重复投递。连续点击发送只投递一次。
5. 发送期间离开页面，核对已点击的请求只完成一次，重进历史无重复；使用浏览器性能/开发工具确认旧 Blob URL 和选择器 DOM 被释放。
6. 验证录音发送、语音通话及来源/已读语义保持原行为；附件请求由选定 Agent 处理并能读取实际原文件，不只核对卡片展示。
7. Android 真机需在运行此分支资源的调试环境验证系统文件窗口、取消和再次打开、相册、相机、组合发送及打开历史附件；核对原相册文件未删除、私有副本在移除/成功/离页后清理。另测空文件、超过 25 MB、不可读取及无法报告大小的文档提供者。

如需生成新 APK，须先按根 AGENTS.md 提醒确认语音与桌宠待办范围；本次没有生成安装包。

## 人工通过后的合并

本轮不得提前执行 finish。用户明确验收通过后，先核对原分支的新提交和两处 worktree 状态；原工作区仍可能有其他任务修改，不得自动 stash、清理或混入。若基准发生变化，先解决集成差异并重跑受影响检查。

在原基准工作区执行 Git Flow finish，使用 `-k` 保留功能分支，避免删除仍被 worktree 使用的分支；使用中文 Conventional Commits 标题与编号正文填写合并说明。所需参数：

```sh
git -c gitflow.branch.master=codex/architecture/multi-app-platform \
  -c gitflow.branch.develop=codex/feature/mobile-pc-integration \
  -c gitflow.prefix.feature=codex/feature/ \
  -c gitflow.prefix.release=release/ \
  -c gitflow.prefix.hotfix=hotfix/ \
  -c gitflow.prefix.support=support/ \
  -c gitflow.prefix.versiontag= \
  flow feature finish -k --no-ff mobile-attachment-draft
```

应通过编辑器将合并提交说明写为中文（不要接受 Git 默认英文合并说明）；合并并核对结果后，再按用户意愿清理 worktree/功能分支。此记录仅给出后续操作，当前未执行合并。
