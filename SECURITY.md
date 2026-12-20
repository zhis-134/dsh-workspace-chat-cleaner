# 安全问题与数据隐私

本项目会移动和删除本地文件。请先阅读限制、预览完整清单并保留备份。
DSH 对话清理仅验证 Windows / DSH Desktop 0.3.0-rc.4 / workspace v2 / session log v4。
普通文件夹清理中的 AI 判断不能保证准确，不确定的文件应当保留。

报告问题时请使用虚构数据，勿公开聊天日志、个人文件、访问令牌或备份内容。
如发现可能导致越界清理或数据丢失的问题，请通过 GitHub 仓库的私密漏洞报告渠道联系维护者（若已启用）；未启用时可先提交不含复现细节的 Issue 请求私密联系渠道。

Codex 清理器直接读写特定版本的本机内部数据格式，非官方接口。支持范围见 [Codex 运行说明](https://github.com/zhis-134/dsh-workspace-chat-cleaner/blob/main/codex-workspace-cleaner/references/operations.zh-CN.md)。遇到不兼容、写锁、活动任务或归属不明请停止。先预览并核对具体清单、分别确认；当前对话不能在线清理，运行中的客户端可能重新写入历史，重启后需要复查。备份未加密，请妥善保管。校验和只能验证字节是否一致，不能代替来源验证。
