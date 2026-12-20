// Registration only. Opening the plugin never starts a cleanup or scans user data.
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-workspace-chat-cleaner'
export const inject = ['skills']
const skill = new URL('./SKILL.md', import.meta.url)
const summary = {
  name, provider: name, source: 'bundled',
  description: 'Windows DSH 工作区清理器。按工作区或单条对话清理本地聊天记录和缓存，或预览指定文件夹中的 AI 临时文件。另附独立的 Codex 本机清理脚本。先只读列清单，确认后备份，可恢复。',
  invocation: { modelInvocable: true, userInvocable: true },
  resourceBase: { kind: 'directory', path: fileURLToPath(new URL('.', skill)).replaceAll('\\', '/') },
}

export function apply(ctx) {
  ctx.skills.registerProvider(() => ({
    name,
    async list() {
      // Bundled skill priority in DSH 0.3.0-rc.4.
      return [{ ...summary, rank: 600, locator: skill }]
    },
    async get() {
      const raw = await readFile(skill, 'utf8')
      const content = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim()
      return { ...summary, content }
    },
  }))
}
