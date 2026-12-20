# AI 清理工具箱 · DSH 与 Codex

在 Windows 上按工作区、项目或单条对话清理 **DSH / Codex 本机记录**，也能单独清点指定文件夹里的 AI 临时文件。先预览具体清单，确认后备份，再清理。聊天清理不删除项目文件，不清除云端记录。删除备份需要另外确认。

**下载 Windows 双工具便携包 v2.1.0：** [Gitee 下载](https://gitee.com/zyhg123223/dsh-workspace-chat-cleaner/releases/download/v2.1.0/AI-Cleanup-Kit-v2.1.0.zip) · [GitHub 下载](https://github.com/zhis-134/dsh-workspace-chat-cleaner/releases/download/v2.1.0/AI-Cleanup-Kit-v2.1.0.zip)

全部安装包与 SHA-256 校验和：[Gitee 发行版](https://gitee.com/zyhg123223/dsh-workspace-chat-cleaner/releases/tag/v2.1.0) · [GitHub Releases](https://github.com/zhis-134/dsh-workspace-chat-cleaner/releases/tag/v2.1.0) · [更新记录](CHANGELOG.md) · [MIT 许可](LICENSE)

## 把 ZIP 和一句话交给助手

把上面的便携包交给**能在目标电脑上运行命令**的助手，把示例里的目标换成自己的。只读附件、不能操作该电脑的助手无法代为清理。

> 请解压附件，先读根目录 START-HERE.md 并校验。只检查 Codex 项目「示例」的本机聊天，保留工程、原件和成品。先列清单和风险，等我确认后再备份清理，备份另外等我同意才删。

也可以把目标换成「DSH 工作区里的某条聊天」或「指定文件夹里的临时文件」。**便携包不含安装器**，入口是 `START-HERE.md`。`CHECK.ps1` 只核对文件和环境，不会执行清理。请下载上方 ZIP，而非平台自动生成的源码压缩包。

| 目标 | 怎么开始 | 使用边界 |
| --- | --- | --- |
| DSH 工作区 / 单条对话 | [DSH 使用说明](docs/DSH.zh-CN.md) · [技能规则](SKILL.md) | 仅验证 Windows Desktop 0.3.0-rc.4、workspace v2 / session log v4。写入前需退出 DSH。 |
| Codex 项目 / 单条对话 | [技能规则](https://github.com/zhis-134/dsh-workspace-chat-cleaner/blob/main/codex-workspace-cleaner/SKILL.md) · [运行说明](https://github.com/zhis-134/dsh-workspace-chat-cleaner/blob/main/codex-workspace-cleaner/references/operations.zh-CN.md) | Python 3.12–3.14，针对 Windows 桌面版 26.1201.5006.0 的默认本机数据布局。支持在线演练、离线处理和恢复。 |
| 普通文件夹 | [如何选择临时文件](docs/FOLDER-CLEANUP.zh-CN.md) | 只处理明确选中的路径。AI 不能证明所有文件的来源，原件、成品和不确定项一律保留。 |

> 非官方社区工具。应用升级可能改变内部数据格式；遇到不匹配或锁冲突请停止。Codex 在线模式不能清当前对话，客户端可能写回历史，重启后需复查。不要用普通文件夹模式清理应用数据库。备份未加密，切勿上传。详见[安全说明](SECURITY.md)。

## 在 DSH 插件页安装或更新

原索引地址不变。已添加过的用户刷新索引，选择 **DSH 工作区清理器 2.1.0**。首次使用时，在「插件」启用实验性的「自定义插件索引」，进入「发现」→「添加索引源」，粘贴：

```text
https://raw.githubusercontent.com/zhis-134/dsh-workspace-chat-cleaner/main/dsh-index.json
```

选择该源并搜索 `dsh-workspace-chat-cleaner`，核对仓库和版本再安装。这是[自定义插件索引](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/docs/user/guide/plugin-market.zh.md)，不是官方商店收录。插件只注册技能，不自动清理或安装其他软件。只有明确指定 Codex 时才使用独立的 Python 脚本。

## 希望长期使用某一个工具？

- **仅 DSH：** 下载 DSH 手动安装包（[Gitee](https://gitee.com/zyhg123223/dsh-workspace-chat-cleaner/releases/download/v2.1.0/dsh-workspace-chat-cleaner-v2.1.0.zip) / [GitHub](https://github.com/zhis-134/dsh-workspace-chat-cleaner/releases/download/v2.1.0/dsh-workspace-chat-cleaner-v2.1.0.zip)），解压后运行 `install-for-dsh.cmd`，重启 DSH。与自定义索引安装二选一。手动升级时旧版保留在 `%USERPROFILE%\.agents\dsh-cleaner-backups`。
- **仅 Codex：** 下载 Codex 1.1.0 安装包（[Gitee](https://gitee.com/zyhg123223/dsh-workspace-chat-cleaner/releases/download/v2.1.0/codex-workspace-cleaner-v1.1.0.zip) / [GitHub](https://github.com/zhis-134/dsh-workspace-chat-cleaner/releases/download/v2.1.0/codex-workspace-cleaner-v1.1.0.zip)），解压后运行 `install-for-codex.cmd`，重启应用。已安装相同版本无需重复安装。

工具提供两套独立的备份和恢复流程。一次操作始终使用同一工具，不要混用确认码或备份。开发与打包说明见[贡献指南](CONTRIBUTING.md)。
