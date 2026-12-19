# AI 接手文件夹清场器 —— 设计、判定规则与限制

版本：DSH 清理器套件 v2.0.0（`bin/dsh-folder-cleaner.cjs`）

## 它解决什么

一个普通文件夹（以前让 AI 做过分析、做视频、迁移数据等地方）现在不想用了，想把里面**AI 产生的不需要的那些数据**清掉，**原来的文件不能动**。用户不想提前准备基线、不想填“几点几分交给 AI 的”，也不想分新项目/老项目。

所以普通流程没有这些前置条件：AI 先 `peek` 只读看清里面有什么，再根据内容自己挑出候选，用 `plan --pick` 生成具体清单给用户确认，然后才 `apply`。

## 日常三步（普通使用只走这里）

### 1. `peek --root "<文件夹>" [--json]`：只读清点

读取目标文件夹（不跟随快捷方式/目录联接）并汇总：

- 总文件数、目录数、总字节；
- 每个顶层项目的名字、类型、文件数、目录数、字节数、创建/修改时间；
- 该项目的扩展名分布（前 10）、文件名样例（最多约 20 个）、最大文件；
- 全文件夹最大的文件列表（前 20）。

不改任何东西。AI 根据这些信息 + 必要时读几行说明文档/脚本内容来判断：哪些像 AI 留下的一次性垃圾（例如分析抽帧、下载的模型、实验图、日志、调试小脚本、旧二维码、草稿、缓存、重复副本），哪些是原有项目源码/配置/正式文档/原始素材/最终交付物，**不确定的保留**。不能只凭扩展名乱猜。

### 2. `plan --root "<文件夹>" --pick "<相对路径>" [--pick ...]`：只读生成清单

- `--pick` 是 AI 自己挑选的候选路径，相对于 `--root`（也接受该文件夹内的绝对路径），可写多次；可指定子文件夹（整个子树）或单个文件。
- 不允许 `--pick .`（根目录本身）、`..`、文件夹外的路径；不存在的路径报错。快捷方式/目录联接本身不能作为候选。
- 只有被 `--pick` 指定区域里的普通文件成为候选；**其它文件全部不动**（计划里 `unselectedFileCount` 给出未选文件数量）。
- 候选区域里的快捷方式/目录联接不跟随、保留；若某候选目录下还有保留内容（联接/其它特殊类型），该目录不从磁盘移除。
- 输出 `mode = "manual-pick"`、`picks`、`candidateFiles`（每个含 path、size、mtimeMs、sha256、reason）、`candidateDirs`、`unselectedFileCount`、`totals`、`warnings`、`token`。
- `--json` 看全部候选；文本模式给汇总、顶层分组、最大候选和 token。
- 这一步完全只读。

### 3. `apply`：用户明确确认后 → 先移入备份

在 `plan` 的参数原样基础上加 `--token`。脚本重新扫描、重新计算 token；清单变了（文件增删改/路径或参数变化）→ 拒绝，要重新 plan。

- 备份根默认 `<store>\backups\folder-cleanup-<YYYYMMDD-HHMMSS>-<token前6hex>\`；`<store>` 默认 `%LOCALAPPDATA%\AIFolderCleaner`（`--store` 或环境变量 `AI_FOLDER_CLEANER_STORE` 可改），**必须在 `--root` 外面**。
- 写 `manifest.json`（kind=`ai-folder-cleanup-backup`，status=`in-progress` → `files-moved` → `completed`，包含 planned 清单、token、root、movedFiles、removedDirs、warnings、movedBytes 等）。
- 对每个候选：`lstat` 确认是普通文件、size 与 SHA-256 仍一致 → 移入 `backup\files\<相对路径>`。同盘 rename；跨盘 copyFile(EXCL) → SHA-256 校验副本 → 成功才删除源。
- 然后按路径深度从深到浅移除候选目录中**已经为空**的普通目录（非空/联接等跳过并记 warning）。
- 中途异常：重建已移除目录、把已移入的文件移回（验证 SHA）。成功回滚 → `rolled-back-after-error`；回滚失败 → `rollback-failed`，错误信息会带备份路径。
- **apply 不永久删；备份保留。**

### 之后的操作

- `restore --backup "<备份目录>"`：只接受本工具备份；先对所有 movedFiles 做冲突检查（备份里存在且目标位置没有同名文件），有冲突就什么都不改直接拒绝；恢复文件（跨盘校验哈希）并恢复 mtimeMs，重建被移除目录；status→`restored`；不覆盖已有同名文件。
- `purge-backup --backup "<备份目录>"`：只接受 status=`completed` 的备份；永久删除该备份目录并确认已不存在。**只有用户确认清理效果并明确说“删备份”后才可运行。**

## 确认码 token

`token = first 12 hex (uppercase, XXXX-XXXX-XXXX) of SHA-256(JSON payload)`。

payload：schema v1、kind、根目录（小写）、mode、baselineId/cutoffMs（如使用自动模式）、每个候选文件的 `[path,size,mtimeMs,sha256]`、候选目录路径。

- 改候选路径/内容/时间、换根目录/参数 → 旧 token 失效；
- `apply` 重新 scan 后比对，不匹配就拒绝，不创建备份；
- token 只防“清单变了还拿旧确认”，不是身份认证。安全来自：用户确认 + 只清候选 + 先备份。

## 安全边界

1. 只处理 `--root` 这一个真实目录；不能是磁盘根。扫描用 `lstat`，symlink/junction 记为 `reparse`，**不进入、不跟随、不当候选**。
2. `--store`（备份）必须在 `--root` 之外。
3. `peek`、`plan` 只读；`apply/restore/purge-backup` 才写/动。
4. 不删除没有被 `--pick` 指定的任何东西；不改、不回滚原文件内容；没有“恢复旧内容”功能。
5. 用户明确确认具体清单前不能 apply；备份在用户确认前不能 purge。
6. dump/脚本报错就停，不手写 `rm`/通配符去补删。

## 可选高级能力（普通使用不需要提）

早期精确模式仍在脚本里保留：
- `snapshot --root ...`：在 AI 动手前拍一份基线（路径、大小、时间、SHA-256，存文件夹外）。
- `plan --root ... --baseline latest`：和基线比对，只列基线里没有的新路径；原文件被改只报告保留；疑似被改名/移走的原文件按 SHA-256 自动保留。
- `plan --root ... --since "YYYY-MM-DD HH:mm"`：没有基线时按文件创建时间近似筛候选（早于它的/被改过的/创建时间未知的保留）。
- `baselines` 查看基线。

注意：这些只是可选高级功能，**普通清理不要让用户提供基线或接手时间**。有 `--pick` 时不能同时混用 `--baseline`/`--since`。

## 已知限制

- 验证环境：Windows + Node 24（DSH 自带 Electron 运行时作 Node）；未验证 macOS/Linux/网络共享。
- AI 挑选是判断，不是数学保证：所以必须先让用户看清单确认，并且先移入可恢复的备份。
- 被指定文件夹里的快捷方式/联接不跟随；原文件被改过的内容不还原（需要另行备份/git 等）。
- 占用/权限不足会导致 apply 报错并尝试回滚，不绕过。
- 无基线自动时间模式仅作可选高级功能，存在创建时间不可靠的已知近似误差。

## 开发验证（合成文件夹，非真实用户数据）

- `peek` 顶层汇总、大小、样例与最大文件正确；
- `plan --pick`：只有指定的文件夹/文件成为候选；未指定的原文件、README 保留；`--pick .`、`..`、不存在路径、与 `--since` 混用被拒绝；错误 token 无任何改动；
- `apply`：候选移入备份、空候选目录移除、未选文件完全不变；`restore` 冲突时拒绝不覆盖，恢复后树与 apply 前一致；`purge-backup` 后备份消失、restore 不可用；
- 早期基线模式/时间模式/目录联接/中文空格路径启动器/跨盘备份恢复的既有测试仍通过；共 6 组测试通过。
