import { basename, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import type { AgentEvent, AgentSourceRow } from './adapter-types.ts'
import { absoluteProject, safeStat, streamFile } from './adapters/common.ts'
import { containsPrivateBlock, safeModelText } from './model-excerpts.ts'
import { isScriptMaterial, removeScriptMaterial, type ScriptFilterState } from './script-filter.ts'

const MAX_DOCUMENT_BYTES = 1024 * 1024

// Resolve only explicit links inside this task's project. No directory traversal,
// network locations, filesystem enumeration or paths supplied by the model.
export async function linkedDesigns(source: AgentSourceRow, events: AgentEvent[], warnings: string[]): Promise<AgentEvent[]> {
  const root = source.locator.projectPath
  if (!root || !isAbsolute(root) || /^[\\/]{2}/.test(root) || parse(root).root === resolve(root) ||
      source.projectPaths?.length || source.kind === 'chatgpt') return []
  const folder = join(root, 'docs', 'design')
  const names = new Set<string>()
  const scriptState: ScriptFilterState = {}
  const privateBlocks: string[] = []
  const pattern = /(?:^|[\s(（"'`\[])(file:\/\/\/[^\s"'`<>()\[\]]+?\.md|(?:[a-z]:[\\/]|\/)[^\s"'`<>()\[\]]+?\.md|(?:\.\/)?docs[\\/]design[\\/][^\\/:*?"<>|`\[\]\r\n()]{1,160}?\.md)(?=$|[\s#)"'`\]，。；、）])/gim
  links: for (const event of events) {
    if (event.role === 'tool' || event.role === 'document') continue
    const filtered = removeScriptMaterial(event.text, scriptState)
    if (containsPrivateBlock(event.text, privateBlocks) || !safeModelText(filtered.text)) continue
    if (event.role !== 'assistant') continue
    for (const [, raw] of filtered.text.matchAll(pattern)) {
      let path: string | undefined
      try {
        path = /^file:/i.test(raw) ? absoluteProject(raw).projectPath : resolve(root, decodeURIComponent(raw))
      } catch { continue }
      if (!path || relative(folder, path) !== basename(path) || !/^[^.\s\\/:*?"<>|\x00-\x1f][^\\/:*?"<>|\x00-\x1f]{0,159}\.md$/i.test(basename(path))) continue
      const name = basename(path)
      if (isScriptMaterial(raw) || isScriptMaterial(name)) continue
      if (names.has(name)) continue
      if (names.size === 3) {
        warnings.push('已跳过前 3 份以外的设计文档，可单独导入。')
        break links
      }
      names.add(name)
    }
  }
  const docs: AgentEvent[] = []
  for (const [index, name] of [...names].entries()) {
    const path = join(folder, name)
    const stat = await safeStat(root, path)
    if (!stat?.isFile() || stat.nlink !== 1) continue
    if (stat.size > MAX_DOCUMENT_BYTES) {
      warnings.push(`已跳过第 ${index + 1} 份设计文档，文件超过 1 MiB，可单独导入。`)
      continue
    }
    const chunks: Buffer[] = []
    for await (const chunk of streamFile(root, path, MAX_DOCUMENT_BYTES)) chunks.push(chunk)
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
    if (text.trim() && !text.includes('\0')) docs.push({
      id: 'design:' + name, role: 'document', text: name + '\n' + text, at: stat.mtime.toISOString()
    })
  }
  return docs
}
