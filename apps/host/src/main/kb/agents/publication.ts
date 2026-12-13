import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { KbAgentClaim, KbAgentTask } from '@doujiao/plugin-sdk'
import type { KbPrivacy } from '../../../shared/kb.ts'
import {
  normalizeParsedFrontMatter, parseEntryMarkdown, updateEntryFrontMatterAtomic,
  validateEditableEntryPath, writeKbEntryAtomic
} from '../entry-writer.ts'
import { markEntrySuperseded } from '../relations.ts'
import { detectSensitiveContent } from '../sensitive.ts'

export async function suspendAgentEntries(root: string, paths: string[]): Promise<void> {
  for (const path of paths) {
    await updateEntryFrontMatterAtomic(root, path, (fm) => {
      if (!fm.source.agent) throw Error('来源不匹配，不能暂停此知识')
      return { frontMatter: { ...fm, status: 'superseded', updatedAt: new Date().toISOString() } }
    })
  }
}

/** Only approved statements go into indexed Markdown. Evidence excerpts stay in the local review database. */
export async function publishAgentClaim(
  root: string, task: KbAgentTask, claim: KbAgentClaim, privacy: KbPrivacy, previous: string[]
): Promise<string> {
  if (claim.blockedReason || claim.kind === 'unverified' || !claim.text.trim() ||
      !claim.evidence.length || !claim.evidence.some(e => claim.kind === 'proposal'
        ? e.role === 'user' || e.role === 'assistant' || e.role === 'document'
        : e.role === (claim.kind === 'decision' ? 'user' : 'tool'))) {
    throw Error('结论缺少可核验证据')
  }
  const text = claim.text.replace(/[\r\n\t]+/g, ' ').trim()
  if (detectSensitiveContent(text).sensitive) throw Error('结论包含敏感信息，无法收录')
  const label = claim.kind === 'proposal' ? '设计方案（实施状态未核实）' : claim.kind === 'decision' ? '用户决策' : '执行记录'
  const at = claim.at ?? claim.evidence.find(e => e.at)?.at
  const sha256 = createHash('sha256').update(JSON.stringify([task.key, claim.id])).digest('hex')
  const agent = {
    kind: task.kind, key: task.key, revision: task.revision,
    claimId: claim.id, claimKind: claim.kind, evidenceIds: claim.evidence.map(e => e.id),
    startedAt: task.startedAt, lastActivityAt: task.updatedAt,
    occurredAt: at, reviewedAt: new Date().toISOString()
  }
  for (const path of previous) {
    const { absPath } = validateEditableEntryPath(root, path)
    const { frontMatter } = parseEntryMarkdown(await readFile(absPath, 'utf8'))
    const old = normalizeParsedFrontMatter(frontMatter)
    if (old.source.agent?.key !== task.key) throw Error('旧条目已经变更，请先核对')
  }
  const result = await writeKbEntryAtomic(root, {
    space: 'AI 会话', category: task.kind, type: 'knowledge', privacy,
    title: label + ' · ' + text.slice(0, 54), summary: text,
    tags: [task.kind, label], source: { type: 'agent', name: task.kind, sha256, agent },
    maxAttachmentBytes: 0, ai: { status: 'skipped', reason: '已人工审核' },
    rawContent: [label + ' · ' + (at || '来源时间未知'), '', text, '',
      '来源 ' + task.kind + ' · 已审核 ' + claim.evidence.length + ' 条证据'].join('\n')
  })
  for (const path of previous) {
    if (path !== result.relativePath) await markEntrySuperseded(root, path, result.relativePath)
  }
  return result.relativePath
}
