---
name: codex-workspace-cleaner
description: "Windows 本机 Codex 的项目对话清理、单聊清理、按原备份复查残留和恢复，以及用户指定的普通文件夹内 AI 临时产物清点。适用于只清 Codex、不删工程、检查清理后仍有文件的情况。DSH 对话请改用 dsh-workspace-chat-cleaner。"
---

# Codex 清理器 1.1.0

按用户说的对象分开处理。清理聊天不授权进入项目文件夹。项目目录有残留时，在用户指明目录并要求查看或清理后单独清点。两者都要求时，分别展示范围、清单和确认码，明确确认后才能执行。清理完不自动删备份。只用当前技能目录的脚本，Windows 上的 Python 3.12–3.14 标准库即可。

## 在线模式（优先）

只要求演练时运行 plan 和 rehearse，不修改真实数据。当前项目开着时，只处理其他空闲项目。普通文件夹使用独立的 folder.py。

1. 用 `python -I scripts/chat.py list` 核实项目 ID。用 `python -I scripts/live.py plan --project "项目ID"` 预览。可追加 `--session "对话ID"` 保留登记。复查已清过的对话，把项目参数替换为 `--prior "原聊天备份目录或已核实的本地 ID 清单 JSON"`。不用为了测试生成新备份。核对清单来源和授权范围，绝不凭文件夹名猜 ID。ID 清单只对已移除项目的孤立缓存有效，不能用来清现存对话。
2. 将 plan 换成 rehearse，在内存副本中模拟数据库删除、检查非目标 ID 和回滚，文件只做路径和索引校验。展示目标、缓存、日志、保留的生成产物、blockers 和 token。未确认、无 token、确认码变化、锁冲突、活动轮次、排队、写入过近、无法判定归属时停止，不能自动改用离线写入。
3. 仅在用户明确确认新版清单后，使用同一选择参数和 `apply --token "本次确认码"`。在线模式不处理生成图片和可视化作品。目标含当前对话时需换到另一对话。共享数据库仍有短暂写锁；不能保证客户端不回写。处理结果包含 backup 和两次校验的 status。若没有 clean_at_last_check 则报告未清干净，不重试删除。随后可用 `python -I scripts/live.py verify --backup "新备份目录"` 复查。输出如有异常就保留备份，勿自行删除暂存文件。

4. “校验当时为零”和“重启后未回写”要分开汇报。应用可能稍后写回输入历史和已读状态。用户要求复查时，用最近一次已完成的聊天备份运行 verify，报告 reappeared 和 settingCounts；若仅缓存回写，使用同一备份目录重新 plan --prior，重新确认再处理。即使已有新清单，也不能自动循环清理。无权擅自退出应用。

## Codex 本机聊天（离线模式）

从当前技能目录执行，其他位置请传脚本的绝对路径。脚本只支持默认用户目录下的 .codex 与 references/operations.zh-CN.md 中的数据布局，遇到不支持、归属冲突、清单过期或程序错误就停下，不直接修改数据库。

1. `python -I scripts/chat.py list` 只读列项目。以完整项目 ID 选择，不能以文件夹名、相同工作目录或正文关键词推断归属。
2. `python -I scripts/chat.py plan --project "项目ID"` 计划移除项目登记、全部已关联对话及专属子记录。保留项目只清一条时追加 `--session "对话ID"`。以前清过的项目用 `plan --prior "原聊天备份目录"` 复查回写的索引、提示词历史和诊断记录。
3. 输出中 files、tables、settings、indexRows 是本次涉及的文件和记录。outputs 单独列出，默认保留，可能是成品。只有用户明确选择完整生成目录才可用重复的 `--pick-output "outputs 中的相对目录"` 重新出清单。核实没有用户原件和共享依赖，不确定就不选。历史输入、诊断日志可能含隐私，不要转贴正文或无关项目名称。
4. 汇总主对话、子记录数、文件及大小、要改的记录、保留项、unfinished、blockers 和 token。操作前核实目标任务已结束。无 token 不执行。等用户对当前具体清单确认后，完全退出 ChatGPT/Codex 桌面端和 CLI。禁止强杀进程。用原参数把 plan 改成 apply 并追加 `--token "确认码"`。当前助手运行在 Codex 内时，给用户独立 PowerShell 命令或由另一个可用本地终端的助手在退出后执行。不要改为后台常驻任务。
5. 记录返回的 backup。检查 applied、verification.clean。重新打开应用后，再用 `python -I scripts/chat.py verify --backup "本次备份目录"` 查是否回写。有残留需再次出清单，不能声称彻底擦除。单独的 outputs 不计入默认清理范围。

## 普通项目文件夹

1. `python -I scripts/folder.py peek --root "绝对路径"` 只读检查。只选可证明是可再生成的临时项，例如渲染分段、检查预览或字节码。优先用生成脚本、清单、构建目录核对；不靠扩展名或时间猜。不要执行用户项目中的脚本。保留原件、简历、照片、源代码、项目、依赖、成片和不确定内容。不能把整份作品当成垃圾。
2. `python -I scripts/folder.py plan --root "绝对路径" --pick "相对文件或子目录"`。多个目标重复传 --pick。具体列出范围、数量、大小、判断依据、保留项、token。选目录会包含其所有文件。没有合适的候选时告知用户，别强凑清单。
3. 明确确认后把 plan 改成 apply 并原样保留参数，追加 --token。报告 moved、backup、retainedDirectories。可在 Codex 里执行文件夹清理，不要求退出应用。

## 恢复及永久删除备份

按原模块执行 `restore --backup "完整备份目录"`。聊天恢复需要完全退出。恢复不覆盖不同内容，原备份留存。永久删除须另行明确提出，并用同一模块 `purge-plan --backup "目录"` 展示范围、大小、不可逆风险和新确认码。用户明确同意该备份后才执行 `purge-backup --backup "目录" --token "新确认码"`。不据此清除旧版、其他工具或其他用户的备份。详细限制见 [运行说明](references/operations.zh-CN.md)。
