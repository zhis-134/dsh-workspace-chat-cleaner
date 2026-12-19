# 给其他模型的接手指令

如果你是一个能读写这台 Windows 电脑文件、能运行 PowerShell 的模型或代理，而用户把 `dsh-workspace-chat-cleaner` 这个文件夹交给你，要清理 DSH 里的工作区对话，请按本文执行。

如果你只是网页聊天、没有这台电脑的终端或文件权限：不要假装已经删除。告诉用户你无法直接操作用户本机，只能指导他们在装有 DSH 的 Windows 电脑上运行这些命令，或把任务交给有文件权限的代理。

## 先读什么

先读同目录上一级的 `SKILL.md`（完整安全规矩和流程）和 `README.md`。需要理解算法或边界时再读 `DATA-MAP.zh-CN.md`。

把下面的 `<技能目录>` 替换为你在本机解压后、包含 `SKILL.md` 的文件夹绝对路径。保留路径两侧的引号。

## 你要做的事

1. **确认环境**：Windows，装了 DSH Desktop。用户想清的是 DSH 本机聊天数据。
2. **确认用户意图**，二选一：
   - 清掉某个工作区名下的**全部对话**并把这个工作区从 DSH 列表移除；
   - 只删某个工作区里的**一条对话**，工作区保留。
   用户如果说的是“删这个工作区/项目”，要说明：本工具只移除 DSH 登记和对话，不删项目文件夹里的文件。若他实际想删项目文件，那不是本工具范围。
3. **只读列出**：
   ```powershell
   powershell.exe -NoProfile -ExecutionPolicy Bypass -File "<技能目录>\bin\run.ps1" list
   ```
   从输出里找到工作区标题/ID，以及对话标题/完整对话 ID。不要猜，按输出为准。
4. **只读生成清单**（把下方换成真实选择）：
   ```powershell
   # 整个工作区
   powershell.exe -NoProfile -ExecutionPolicy Bypass -File "<技能目录>\bin\run.ps1" plan --workspace "3"

   # 或：只删一条对话
   powershell.exe -NoProfile -ExecutionPolicy Bypass -File "<技能目录>\bin\run.ps1" plan --workspace "2" --session "Greeting"
   ```
   需要解析可选 `--json`。检查退出码和 `ok`；把 `targets`、各类将移动的数量/字节、`edits`、`skipped`、`warnings`、`token` 用大白话向用户汇总。**不要省略 token，也不要把清单藏着直接做。**
   `plan` 只读，不改任何文件。
5. **等待用户明确确认**（例如“确认清理”）。若用户改了范围，重新运行 `plan` 拿新 token。不要替用户确认。
6. **确认 DSH 已经完全退出**。用户还在用 DSH 时运行 `apply`，脚本会拒绝。请用户关掉 DSH（确认托盘/进程里也没有 DeepSeek Harness 在跑）。
7. **带确认码执行**：
   ```powershell
   powershell.exe -NoProfile -ExecutionPolicy Bypass -File "<技能目录>\bin\run.ps1" apply --workspace "3" --token "<plan 给出的确认码>"
   ```
   如果 plan 时选了 `--session`，这里也必须带完全相同的 `--session`。
   建议加 `--json` 并用结构化字段读取结果。必须检查退出码为 0 且 `applied: true`。
8. **汇报结果**：列出：
   - 移入备份的文件数、字节数和备份目录路径（响应里的 `backupRoot`）；
   - 修正了什么记录；
   - 请用户重新打开 DSH 检查；
   - **不要自动删备份。** 等用户确认正常并明确说删备份后再删。
9. **出错就停**：若输出 `错误：`、不支持、确认码不匹配、回滚等，把原文转给用户，停止。不要换个工具自己 rm，不要手工编辑 `workspace.json`，不要绕过 DSH 运行检查。

## 恢复

只有在用户说“恢复 / 反悔”时才做。先确认 DSH 已完全退出，然后：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "<技能目录>\bin\run.ps1" restore --backup "<之前的备份目录>"
```

它只会接受本工具产生且状态为 `completed` 的备份。成功后让用户重启 DSH 检查。

## 绝对不能做

- 直接对 `workspace.json` 里的 `path` 对应的项目文件夹执行删除、移动或覆盖；
- 用通配符批量删 `.dsh` 或 `.dsh\sessions`；
- 没有确认码就自己拼一个 `apply`，或替用户跳过确认；
- 读取、输出任何 `.credentials.yaml` 等凭据内容；
- 修改 `USER.md`、已确认长期记忆、每日日志；
- 在 DSH 运行期间硬改数据文件；
- 删掉与别的对话共用的附件或无法确认归属的孤立附件。

## 脚本自己会做的安全校验

- `workspace.json` 的 `unit` 必须是 `workspace` v2；
- 目标会话日志必须是 `session.v4.jsonl.zstd`，头部 version 4；
- `files-v3.json` 若不是 formatVersion 3 布局就拒绝；
- token 与当前清单不一致就拒绝；
- 默认数据目录下若检测到 DeepSeek Harness 仍在运行，`apply` 拒绝；
- 执行前先备份；执行中出错会尽量回滚。

若启动器提示找不到运行时，请让用户找出本机 `DeepSeek Harness.exe` 的完整路径，执行：

```powershell
$env:DSH_CHAT_CLEANER_EXE = "C:\...\DeepSeek Harness.exe"
```

再运行同一条 `run.ps1` 命令。不要下载或运行来源不明的程序。

## 范围

只支持 Windows + DSH Desktop 0.3.0-rc.4 的数据布局；未知版本/格式会拒绝。只支持整工作区或单条对话两种粒度。它不是删除 ChatGPT 或 DeepSeek 云端账号数据，也不撤销对项目文件的历史修改。

## v2.0.0 新增：用户要清的是“某个普通文件夹里 AI 产生的不需要的数据”

上面讲的是清理 DSH 自己的聊天数据。如果用户指定了一个普通文件夹（例如以前让 AI 做分析/做视频/迁移过数据、现在不想用了），要求“把里面 AI 产生的那些不需要的数据清掉，原来的别动，先给我看清单”，不要套用上面的 `list/plan --workspace`，改用同一技能目录里的 `bin\run-folder.ps1`（或 `bin\ai-folder-cleaner.cmd`），详细规则见 `SKILL.md` 第二部分和 `docs/FOLDER-CLEANUP.zh-CN.md`：

1. **不要向用户要基线，不要问“几点几分交给 AI 的”，也不要分新项目/老项目。** 用户只想随手清掉指定文件夹里不需要的 AI 遗留物，判断由你来做。
2. 先只读清点：  
   `run-folder.ps1 peek --root "<那个文件夹>" --json`  
   看每个顶层项目的名字、文件数、大小、创建/修改时间、文件类型、样例文件名、最大文件。
3. 由你根据这些信息（必要时读几行说明/脚本内容）挑出**明显是 AI 留下的一次性、不需要的数据**（例如抽帧/模型/实验图/日志/调试小脚本/旧截图/草稿/缓存/重复副本）；原来的源码、配置、正式文档、原始素材、最终交付物、**拿不准的一律不选**。不能只凭扩展名乱猜。
4. 用 `run-folder.ps1 plan --root "<那个文件夹>" --pick "<相对路径>" [--pick ...]` 生成清单。`--pick` 写相对于 `--root` 的路径，可多次；可指定子文件夹或单个文件。只读。**只有被指定的才是候选，其它一律不动。**
5. 把 `plan` 的模式、将清理哪些东西/大小/为什么它们像 AI 留下的无用数据、未选的保留了什么、提醒和确认码原样用大白话告诉用户；**用户明确说“确认，按这份清单清理”后**，才能用同样的 `--root` 和全部 `--pick` 参数加 `--token` 运行 `apply`。
6. `apply` 只是把候选移入 `--root` 外面的备份区（`%LOCALAPPDATA%\AIFolderCleaner\backups\...`），再移除被清空的候选目录；**不是永久删除**。中途出错会自动回滚（尽力而为）。
7. 用户反悔：`restore --backup "<备份目录>"`；用户确认效果没问题并明确说“删备份”：`purge-backup --backup "<备份目录>"`。**用户没确认前绝不删备份、绝不自动 purge。**
8. 硬禁忌：不临时手写 `Remove-Item`/通配符；不指定 `--root` 本身、不能用 `..` 逃出文件夹；不覆盖/回滚原文件内容；不跟随快捷方式/目录联接；不碰 `--root` 之外；脚本报错/确认码不匹配/回滚就停下来把原信息告诉用户。
9. 可选高级（普通使用不要向用户提）：脚本仍支持 `snapshot` 基线、`--baseline`、`--since` 时间近似；**这些不是日常清理的前提**，不要要求用户准备。日常只用 `peek` + `plan --pick`。
