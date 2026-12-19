# DSH 工作区对话与 AI 临时文件清理器

[下载 Windows 安装包](https://github.com/zhis-134/dsh-workspace-chat-cleaner/releases/download/v2.0.0/dsh-workspace-chat-cleaner-v2.0.0.zip) · [使用指南](SKILL.md) · [MIT 许可](LICENSE) · [更新记录](CHANGELOG.md)

在 DeepSeek Harness（DSH）里按工作区或单条对话清理本地记录，也能让 AI 列出项目目录中可能用完的临时文件。先看清单，确认后移入备份，需要时可以恢复。

> 非官方社区工具。对话清理仅验证 Windows 上的 DSH Desktop 0.3.0-rc.4（workspace v2 / session log v4）。普通文件夹模式依赖人工复核或 AI 判断，无法自动证明文件来源。

## 在 DSH 插件页搜索

支持 Windows 版 DSH Desktop 0.3.0-rc.4。已有手动安装的同名技能时，选一种安装方式即可。

1. 在「插件」的实验性插件中启用「自定义插件索引」（Custom plugin indexes）。
2. 打开「发现」→「添加索引源」，粘贴下方地址。
3. 选择这个源，搜索 **工作区清理器** 或 **dsh-workspace-chat-cleaner**。确认来源是本仓库后安装。插件只注册技能，启用时不会执行清理。

```text
https://raw.githubusercontent.com/zhis-134/dsh-workspace-chat-cleaner/main/dsh-index.json
```

这是项目自建索引。具体菜单见 [DSH 插件索引文档](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/docs/user/guide/plugin-market.zh.md)。若无法访问 GitHub，可用下面的 ZIP 方式安装同一套清理脚本。

## 用 Windows 安装包快速开始

1. 下载上方 ZIP，完整解压，双击 `install-for-dsh.cmd`，然后重启 DSH。升级时旧版保留在 `%USERPROFILE%\.agents\dsh-cleaner-backups`。
2. 在对话中直接说出需求，下面三种示例任选一种。
3. 核对清单后再确认。清理 DSH 对话时，需完全退出 DSH 后在独立 PowerShell 执行确认命令。检查结果后再决定是否删除备份。

| 目标 | 可以直接发给 AI 的话 |
| --- | --- |
| 查看清单 | 用 dsh-workspace-chat-cleaner 只读列出我的工作区。 |
| 清理单条对话 | 只清工作区「1」里的「Greeting」这条对话，先让我看清单。 |
| 清理临时文件 | 帮我找出指定文件夹里 AI 留下的临时文件，原始资料和成品保留，先给我看清单。 |

其他有终端权限的助手可先读[接手说明](docs/OTHER-MODELS-PROMPT.zh-CN.md)。开发者请参阅[贡献指南](CONTRIBUTING.md)和[安全说明](SECURITY.md)。

## 两种清理模式

1. **DSH 工作区对话清理器（原有，v1.0.0，行为不变）**：清理 **DSH 保存在本机的聊天数据**，可以清某个工作区名下全部对话，或只清一条；**绝不碰工作区指向的项目文件夹**。
2. **AI 接手文件夹清场器（v2.0.0 新增）**：指定一个不想再用的普通文件夹（以前让 AI 做过分析、视频、迁移的地方），让 AI 先只读看看里面有什么，自己挑出像 AI 留下的、不需要的数据（不确定的保留），给你看具体清单；你确认后先移入可恢复备份，确认效果后才永久释放空间。**不需要基线，也不用告诉它几点几分交给 AI 的。**

> 第一部分清理的是 DSH 自己保存的对话记录、附件副本和缓存，**不是** ChatGPT / DeepSeek 账号云端的聊天记录。第二部分清理的是指定普通文件夹里 AI 接手之后新增的文件；它不改原文件、不撤回已经改过的内容，也不会碰其他文件夹。

## 包里有什么

| 路径 | 给谁看 | 作用 |
|---|---|---|
| `SKILL.md` | DSH 的 AI | 两部分的完整安全规矩和流程 |
| `README.md` | 人 | 你现在看的说明 |
| `bin/run.ps1` / `bin/dsh-chat-cleaner.cmd` | 人 / 代理 | 第一部分启动器（DSH 聊天清理） |
| `bin/dsh-chat-cleaner.cjs` | 核心程序 | 第一部分：聊天数据盘点、计划、确认码、备份、清理、恢复 |
| `bin/run-folder.ps1` / `bin/ai-folder-cleaner.cmd` | 人 / 代理 | 第二部分启动器（AI 接手文件夹清场） |
| `bin/dsh-folder-cleaner.cjs` | 核心程序 | 第二部分：只读清点、按 AI 挑选生成清单、确认码、备份、清理、恢复、删备份 |
| `docs/FOLDER-CLEANUP.zh-CN.md` | 想理解/维护的人 | 第二部分的设计、判定规则、限制 |
| `docs/DATA-MAP.zh-CN.md` | 想理解/维护的人 | 第一部分 DSH 0.3.0-rc.4 数据地图与算法 |
| `docs/OTHER-MODELS-PROMPT.zh-CN.md` | 其他有终端权限的模型 | 接手指令 |
| `install-for-dsh.cmd` / `install-for-dsh.ps1` | 另一台电脑上的人 | 把整个技能装进当前用户的 DSH 技能库 |

---

## 第一部分：清理 DSH 工作区对话（原有）

能做的：

- `list`：只读列出每个工作区（标题、ID、项目路径）和名下对话。
- `plan --workspace "工作区"`：清整个工作区名下全部对话并移除 DSH 登记（不删项目文件夹）。
- `plan --workspace "1" --session "Greeting"`：只清其中一条对话，工作区保留。
- `apply ... --token`：先备份，把相关数据移入备份，并修正登记和缓存记录。
- `restore --backup`：把一份 `completed` 备份放回原位。

```powershell
# 1. 只读列出
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "<技能目录>\bin\run.ps1" list

# 2. 只读预览
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "<技能目录>\bin\run.ps1" plan --workspace "3"

# 3. 完全退出 DSH 后，经用户确认过才执行
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "<技能目录>\bin\run.ps1" apply --workspace "3" --token "XXXX-XXXX-XXXX"

# 4. 反悔恢复（DSH 完全退出后）
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "<技能目录>\bin\run.ps1" restore --backup "<备份目录>"
```

它会处理：目标对话日志目录、只被这些对话引用的附件副本、请求图片缓存、会话预览缓存、相关上传缓存记录、相关授权记录、相关待确认记忆建议、`workspace.json` 登记。它**不会碰**：项目文件夹、其它工作区、未选中的对话、已确认的长期记忆/用户档案/每日日志、共用附件、无法确认归属的孤立附件。

第一部分继续遵守原有的限制：只支持 Windows + DSH Desktop 0.3.0-rc.4 的已验证数据布局；apply 时 DSH 必须完全退出；执行后**不要自动删备份**，等用户确认后另行处理。详细规则见 `SKILL.md` 第一部分和 `docs/DATA-MAP.zh-CN.md`。

---

## 第二部分：AI 接手文件夹清场（v2.0.0）

### 它解决什么问题

一个文件夹（比如以前让 AI 做分析、做视频、做迁移的地方）现在不想用了、想清掉里面 AI 产生的不需要的那些数据，但**原来的文件不能动**。不用提前准备基线，也不用告诉工具“几点几分交给 AI 的”——直接指给 AI 看那个文件夹，它自己根据内容挑。

**日常就三步：先只读看看 → 它挑出候选给你看 → 你同意后先移备份。**

```powershell
# 1. 只读清点这个文件夹（名字、大小、日期、文件类型、样例文件）
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "<技能目录>\bin\run-folder.ps1" peek --root "E:\那个文件夹"

# 2. AI 根据内容挑出像 AI 留下的一次性垃圾（不确定的都保留），列成具体清单
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "<技能目录>\bin\run-folder.ps1" plan --root "E:\那个文件夹" --pick "video_analysis" --pick "dsh-inspect" --pick "chatgpt-pair-qr.png"

# 3. 用户看过清单、明确确认后，把上面 --pick 和确认码带上
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "<技能目录>\bin\run-folder.ps1" apply --root "E:\那个文件夹" --pick "video_analysis" --pick "dsh-inspect" --token "XXXX-XXXX-XXXX"
```

- `--pick` 写相对于 `--root` 的路径，可以写多次，可以是整个子文件夹或单个文件。**只有 `--pick` 指定的东西是候选，其它文件全部不动。**
- 你不需要自己想该给 `--pick` 什么——`peek` 后由 AI 根据名字/类型/大小/日期/样例判断，例如：做视频分析留下的抽帧、模型权重、实验图、调试小脚本、旧二维码截图……原来的源码、配置、正式文档、最终成片、原始素材都不动；**拿不准的保留**。
- `plan` 只读，给出完整候选和确认码；用户明确说“确认，按这份清单清理”后，才 `apply`。
- `apply` 只是把候选文件移到文件夹外面的备份区（默认 `%LOCALAPPDATA%\AIFolderCleaner\backups\...`），再移除被清空的候选目录；不是直接永久删除。后悔可 `restore --backup "<备份目录>"`（不覆盖后来新建的同名文件）。
- 用户确认清理效果没问题并明确说“删备份”后，才 `purge-backup --backup "<备份目录>"` 永久释放空间。
- 不跟随快捷方式/目录联接；中途出错尽量自动回滚；原文件即使被 AI 改过也不回滚、不覆盖。

> 高级可选（普通使用不需要）：`snapshot --root` 可在开工前拍一份基线；有基线时 `plan/apply --baseline latest` 可精确比对，或 `--since "YYYY-MM-DD HH:mm"` 按创建时间近似。日常请直接用 `peek` + `--pick`，不要要求用户先准备这些。

第二部分的限制：只验证 Windows 普通本地文件夹；AI 挑选是判断，不是百分之百保证——所以必须先看清单确认，且先备份。完整规则见 `SKILL.md` 第二部分与 `docs/FOLDER-CLEANUP.zh-CN.md`。

---

## 怎样在 DSH 里用

1. 把整个 `dsh-workspace-chat-cleaner` 文件夹解压。双击其中的 `install-for-dsh.cmd`，它会把这个文件夹复制到
   `C:\Users\<你的用户名>\.agents\skills\dsh-workspace-chat-cleaner`。
2. 重新打开 DSH，让它识别新技能。
3. 直接用话说明白，例如：
   - “用 dsh-workspace-chat-cleaner 先列一下我的 DSH 工作区。”（原有聊天清理）
   - “清掉工作区「3」的全部对话，只清 DSH，不删项目文件夹。”
   - “把 `E:\那个文件夹` 里 AI 产生的不需要的数据清掉，原来的别动，先给我看清单。”
4. 对话模式先用 `list`，文件夹模式先用 `peek` 清点并挑选候选，再用 `plan` 给你看清单和确认码；你明确确认后才 `apply`；确认没问题并说“删备份”后才永久释放空间。

## 给别的模型 / 别的电脑用

- **有终端和文件权限的代理**：把整个文件夹或 ZIP 给它，让它先读 `docs/OTHER-MODELS-PROMPT.zh-CN.md` 和 `SKILL.md`。它会用包里同样的脚本：先看清单，经你确认再执行。
- **ChatGPT 网页普通聊天**：它碰不到你电脑上的文件，不能直接清理；只能当说明书阅读器，真正执行要在那台电脑上由人或代理运行脚本。
- **另一台 Windows 电脑**：解压 → 双击 `install-for-dsh.cmd` → 重启 DSH；脚本优先用那台电脑 DSH 自带的运行时。若自动找不到，设置：

  ```powershell
  $env:DSH_CHAT_CLEANER_EXE = "C:\...\DeepSeek Harness.exe"
  ```

  然后重新运行命令。不需要安装 Python / 新软件/管理员权限。

## 安全设计

- **默认只读**：`peek`、`plan` 只输出清单，不改任何东西。
- **确认码绑定清单**：目标清单一变，旧确认码失效。
- **先备份再动**：apply 只把候选移入备份；中途出错自动回滚（尽力而为）。
- **最小范围**：第二部分只动 `--pick` 指定的候选，不跟随联接；第一部分只动 DSH 自己的聊天数据。
- **备份不自动删**：用户确认后才 `purge-backup`。
- 详细限制与验证范围见 `SKILL.md` 与 `docs/`。