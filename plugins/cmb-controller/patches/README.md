# CMB 兼容补丁

控制器启动前以 `git apply --check` 验证补丁，仅在可完整应用时安装；已完整安装的补丁直接跳过。版本或本地修改不匹配时明确报错，不覆盖其他修改。

- `dsh-capture-worker.patch`：修复同一个 DSH 的 ego 浏览器捕获进程被识别成第二个主进程。只排除选中 profile 内确实存在的固定脚本，并重新核验其父进程为唯一已验证 Host；真正的多实例、不同 profile 与无法核验的进程仍拒绝自动控制。
- `claude-accessibility-ready.patch`：等待 Chromium 异步初始化辅助功能树，保留身份、焦点与取消检查；只读识别原客户端的账号受限提示，连接前明确返回账号问题。

这些修复位于 CMB 自己的客户端/平台层，未在工作台内另写 Agent 基础控制。源码位于独立的本地 CMB 仓库；这里保存可重现补丁，避免只留下未纳入本仓库的本机修改。更新上游后应重新核验，并在上游包含修复时移除对应补丁。

CMB 基线已更新为上游 v2.2.2（`4fff1510`）。Codex v13 与后续会话流的结构化兼容由上游 `bridge/clients/codex/ipc.py` 和共享服务实现提供，因此移除旧的 `codex-stream-v13.patch`，保留上游 owner、provider、cwd、修订号和任务保护校验。以上两个本机补丁已按此基线重建；其他上游版本仍须先核验补丁匹配。

## 2026-11-30 本机复测

- 独立 CMB 仓库：`codex/cmb-update-20261130`，本机修复提交 `75201ad9`，原始改动保存在仓库外备份及 `backup-before-update-20261130` stash。
- 控制器 7 项、Node 24.14.1 + 锁文件依赖的桌面源码 2000 项通过（1 项跳过）；四个 macOS 原生 helper 构建自检通过。
- Python 完整源码 discovery 初轮 4732 项、106 项跳过；Claude 预检引入的 fixture 调用序列和可选 `cryptography` 依赖缺失导致 13 失败、1 导入错误。同步 fixture 并在独立 `.local/cmb-update-venv` 补依赖后，仅复跑原失败四组 115 项，全部通过，未重复整套 discovery。
- 客户端/任务审计/Bridge 定向回归、Claude AX 原生合成场景及模块边界检查通过；日志位于独立 CMB 的 `.tmp/cmb-update-*.log`。
- 真实只读扫描确认本机 Codex 与 DSH 正在运行且主进程身份明确，Claude 已安装未运行；没有通过测试启停用户客户端或发送真实账号消息，未将此结果等同于五类 Agent 往返或手机真机验收。
