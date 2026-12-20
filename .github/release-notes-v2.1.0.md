## AI 清理工具箱 v2.1.0 · Windows

以前的 DSH 清理器、Codex 清理器 1.1.0 和便携交接流程现在从同一仓库发布。沿用原有的 DSH 插件和自定义索引地址，保留旧版。清理核心未改写。

### 下载哪一个？

- **[AI-Cleanup-Kit-v2.1.0.zip](https://github.com/zhis-134/dsh-workspace-chat-cleaner/releases/download/v2.1.0/AI-Cleanup-Kit-v2.1.0.zip)**：双工具便携包。交给能在目标 Windows 电脑上运行命令的助手，先读 `START-HERE.md` 并核验。不含安装器和运行时。
- `dsh-workspace-chat-cleaner-v2.1.0.zip`：只安装 DSH 技能，解压后运行 `install-for-dsh.cmd`。使用自定义索引的用户刷新原索引即可，二选一。
- `codex-workspace-cleaner-v1.1.0.zip`：只安装 Codex 技能，解压后运行 `install-for-codex.cmd`。需要 Python 3.12–3.14。
- `SHA256SUMS`：三份 ZIP 的 SHA-256。GitHub 自动生成的 Source code 不是便携包。

### 使用边界

只处理本机数据，不删除云端记录。先核实目标、预览清单，等明确确认后备份并执行。聊天与项目文件分开授权，备份不自动删除。DSH 聊天仅验证 Desktop 0.3.0-rc.4，写入前需退出 DSH。Codex 针对 Windows 26.1201.5006.0 的默认数据布局，支持在线演练与离线处理；重启后可能回写，需另行复查。

测试基于虚构数据，不代表所有客户端版本均兼容。请保管好未加密备份，不要公开真实聊天或个人资料。
