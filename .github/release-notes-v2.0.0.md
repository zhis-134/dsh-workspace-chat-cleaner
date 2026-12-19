DSH 清理器套件首次开源发行。

包含 DSH 对话清理和 AI 接手文件夹清场两部分。先预览清单，经用户确认后移入可恢复备份；删除备份需要单独确认。

下载 `dsh-workspace-chat-cleaner-v2.0.0.zip`，解压后双击 `install-for-dsh.cmd`，重启 DSH。
其他有终端权限的模型请先读 `docs/OTHER-MODELS-PROMPT.zh-CN.md`。

兼容范围：Windows；DSH 对话清理仅验证 Desktop 0.3.0-rc.4 / workspace v2 / session log v4。
AI 判断不是准确性保证；不会撤销已经修改的原文件，也不清理云端记录。

自动检查覆盖启动、只读预览、选择边界和无效确认码拒绝，不等于完整安全审计。
