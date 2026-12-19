# DSH 0.3.0-rc.4 数据地图与清理原理（Windows）

本文是给维护者、审查者或想理解脚本为什么这样做的模型看的技术说明。所有路径默认以 DSH 数据目录 `%USERPROFILE%\.dsh` 为根。

## 核心对象

- **工作区（workspace）**：`storages\workspace.json` 里的一条登记，记录显示标题、项目 `path`、`sessionIds`、时间戳。`path` 只是项目文件夹的位置，**不是**可删数据。
- **对话（session）**：`sessions\` 下的独立日志目录；同一工作区的 `sessionIds` 列出它名下的对话。一个对话只属于一个工作区。
- **附件（attachment）**：内容寻址对象 Store。图片等可能同时被多个对话引用；只有目标对话引用、其它任何现存对话都不引用的对象才可由本工具移入备份。

## `storages\workspace.json`（domain v2）

顶层：

```text
unit:    { name: "workspace", version: 2 }
global:  initialized, defaultWorkspaceId?, workspaceIds[], archivedSessionIds[], pinnedSessionIds[], pendingMutation?
tables.workspaces[workspaceId]: { path, title, sessionIds[], createdAt, updatedAt }
```

- `workspaceIds` 是显示顺序，也是登记权威。
- `defaultWorkspaceId` 是“首次默认工作区”的历史身份标记。删除默认工作区登记后它仍可留在 global 里（DSH 自己就这样，防止再次自动创建）；脚本保持这个行为。
- 整工作区清理：删除 `tables.workspaces[id]`，从 `workspaceIds` 移除，并从 `archivedSessionIds`、`pinnedSessionIds` 过滤掉目标对话。
- 单条对话清理：只从该工作区的 `sessionIds` 过滤目标对话（并清理 archive/pin 引用），工作区记录保留。
- 任何情况下都不改 `path` 指向的文件夹。

## `sessions\--<编码后的 cwd>--\<sessionId>\session.v4.jsonl.zstd`

- DSH 的 JSONL 持久化后端把每个对话放在一个独立目录。
- 默认 zstd 压缩的文件由多个独立 Zstandard 帧串联（文档说每批持久事件一个帧）；帧按标准 zstd 帧格式解析后分别解压再拼接。
- 不能只解压第一帧：本机测试的 Node 24.16.0 的 `zstdDecompressSync` 对整文件只返回第一帧；Node 24.22.3 返回全部。脚本 `splitZstdFrames` 自己遍历标准帧头/块边界、逐帧解压，所以两种运行时结果一致。
- 解压后第一行 JSON 头部应为 `type=session, version=4, id=<目录名>`；不符合就拒绝。
- 对话中引用附件的稳定形式是 `sha256:<64位小写十六进制>`。脚本收集目标日志里出现且确实是附件对象文件名的哈希；对**所有其它现存会话日志**（包括未分组会话）也做同样收集，用于排除共用附件。

## `attachments\v1\objects\<前2位>\<sha256>`

- 原始附件字节，按内容 sha256 寻址，无扩展名。
- 判定：目标对话引用集合 `T`，所有其它现存日志引用集合 `O`，附件对象全集 `A`。
  - 可移动：`T \ O`（只被目标引用）；
  - 保留：`T ∩ O`（还和其他会话共用），以及所有不在 T 中的对象（包括无任何现存会话引用的孤立对象）。
- 本工具不凭时间、目录名或猜测动孤立附件。

## `cache\attachments\request-images\...`

- 请求图片缓存，文件名为变体哈希（派生图与原图字节可能不同）。
- 归属判定（满足其一且附件属于 `T \ O`）：
  1. 文件内容的 sha256 等于某个目标专属原始附件的哈希；
  2. 文件名（去掉 `sha256:` 前缀）等于 `llm-deepseek\files-v3.json` 某条记录的 `variantId`，且该记录的 `attachmentId` 是目标专属附件。
- 不能确认的缓存不动。

## `llm-deepseek\files-v3.json`

- `formatVersion: 3`，`records: [{scope, attachmentId, variantId, fileId, bytes, createdAt, expiresAt}, ...]`。
- 记录是 DSH 对上游模型服务 Files API 的本地缓存/映射，不含原始项目文件。
- 只删除 `attachmentId` 属于目标专属附件（`T \ O`）的记录；共用附件的记录保留。
- 上游服务那边的副本不能由本脚本删除，文件记录的 `expiresAt` 显示短期自动过期；不要向用户承诺“已从所有服务器删除”。

## `storages\session_projcache\sessions\<sessionId>.json`

- 会话投影缓存，其中 `record.rows.title.val` 或 `record.rows.titleSnapshot.val.title` 可用于给用户显示对话标题。标题可能为空/未缓存。
- 目标对话对应的缓存文件直接移入备份。

## `storages\cua_permissions_<hash>.json`

- DSH 的电脑操作（CUA）授权记录：`global.applications[appId].sessions[sessionId] = {...}`。
- 只从每个应用的 `sessions` 对象里删目标 `sessionId` 的键；其它会话的授权和整个文件结构保留。删除后若某应用 sessions 为空对象，仍保留应用元数据，不做额外推测性变更。

## `memories\SUGGESTIONS.jsonl`

- 待确认的长期记忆建议队列，每行一个 JSON，可含 `sessionId`。
- 只移除 `sessionId` 属于目标的整行；其它行逐字保留。
- **不动** 已确认的 `memories\USER.md`、`memories\projects\**\MEMORY.md`、`memories\daily\*.md`、已确认 key 记忆、归档。若用户要清这些，需另给明确范围和方案，不能用本脚本顺手删。

## 备份、清单与恢复

- 默认备份根：`%USERPROFILE%\.dsh\backups\chat-cleanup-<YYYYMMDD-HHMMSS>`。
- `files\<相对 .dsh 的路径>`：被移动的日志目录、附件对象、缓存等原件。
- `originals\<相对 .dsh 的路径>`：将被改写的每个 JSON/JSONL 的原始副本（`workspace.json`、按需的 `files-v3.json`、`cua_permissions_*.json`、`SUGGESTIONS.jsonl`）。
- `manifest.json`：工具版本、时间、DSH home、动作、工作区/目标会话 ID、token、统计、`status`（in-progress / files-moved / completed / rolled-back-after-error / restoring / restored 等）、移动文件与原件的相对路径和哈希。
- `restore` 只接受本工具生成且 `status=completed` 的备份，且必须恢复回 manifest 记录的同一 home；目标位置已有文件就拒绝覆盖（原始 JSON 除外——那是本工具自己改写过的副本，按 manifest 覆盖还原）。
- 应用执行前会要求默认 home 下没有其它 DeepSeek Harness 进程（排除运行脚本自身的 Electron-as-Node 进程）。使用非默认 `--home` 的隔离测试/自定义数据目录不做进程检查，用户须自行保证 DSH 已退出。

## 运行时与 zstd

- 压缩包不捆绑 Node.js。启动器 `bin\run.ps1` 依次尝试：`DSH_CHAT_CLEANER_EXE` → `DSH_NODE_EXECUTABLE` → 运行中的 DSH 进程可执行文件 → 卸载注册表项/开始菜单快捷方式 → PATH 上的 Node.js。
- 用 DSH 的 `DeepSeek Harness.exe` 时会设置 `ELECTRON_RUN_AS_NODE=1`，让它当 Node 用。参数通过 `DSH_CHAT_CLEANER_ARGS_B64`（UTF-8 JSON 的 Base64）传入，避免中文/空格/引号在 PowerShell 5.1 → Electron 的命令行转义问题。
- 由于脚本自己也逐帧解析 zstd，较旧的 Node 24.16 与 DSH 自带 24.22 的结果已对拍一致。但旧 Node 若没有 `zstdDecompressSync` 仍会明确报错，不会静默漏删。

## 为什么要求 DSH 完全退出

- 我们曾在真实机器上通过 DSH 界面的“删除工作区”更新内存登记，再用脚本移走文件，成功让磁盘变干净；但侧栏仍在内存里缓存旧会话名单，必须重启才消失，刷新页面还不够。
- 对通用脚本，直接改 `workspace.json` 时若 DSH 还开着，它内存里的旧登记可能在后续操作写回磁盘；旧会话的缓存也可能被重新写回。
- 所以 v1 把“DSH 已完全退出”设为 apply/restore 的硬前提。执行后再重启 DSH 是正常且必要的一步。

## 已知边界

- 仅 Windows DSH Desktop 0.3.0-rc.4 验证；不保证其它 DSH 版本/平台，未知数据形状一律拒绝。
- 会话是否显示标题依赖投影缓存；缓存缺失时标题显示为未知，用户可用完整对话 ID 指定。
- 工作区标题可能重名（脚本报错要求用 ID）；对话标题在工作区内可能重名（要求用 ID 或更长前缀）。
- `files-v3` 远端上传副本、云端账号聊天记录/用量、其它 DSH profile 不在清理范围。
- 附件判定只依据现存会话日志文本中的 sha256 引用；若其它会话的日志格式未知，脚本会拒绝处理该计划而不是冒险删共享附件。
