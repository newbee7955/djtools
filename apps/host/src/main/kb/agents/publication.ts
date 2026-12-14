import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { KbAgentClaim, KbAgentSource, KbAgentTask } from '@doujiao/plugin-sdk'
import type { KbPrivacy } from '../../../shared/kb.ts'
import {
  normalizeParsedFrontMatter, parseEntryMarkdown, updateEntryFrontMatterAtomic,
  validateEditableEntryPath, writeKbEntryAtomic
} from '../entry-writer.ts'
import { markEntrySuperseded } from '../relations.ts'
import { detectSensitiveContent } from '../sensitive.ts'
import { isScriptMaterial } from './script-filter.ts'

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
  root: string, task: KbAgentTask, claim: KbAgentClaim & { restorePublication?: boolean }, privacy: KbPrivacy, previous: string[]
): Promise<string> {
  const auto = claim.autoPublished === true
  if (auto && (privacy !== 'private' || !claim.modelReviewed || previous.length ||
      (claim.kind !== 'decision' && claim.kind !== 'experience' && claim.kind !== 'proposal'))) throw Error('此结论需要人工审核')
  if (claim.blockedReason || claim.kind === 'unverified' || !claim.text.trim() ||
      (claim.kind === 'experience' && !claim.evidence.some(e => e.role === 'assistant')) ||
      !claim.evidence.length || !claim.evidence.some(e => claim.kind === 'proposal'
        ? e.role === 'user' || e.role === 'assistant' || e.role === 'document'
        : e.role === (claim.kind === 'fact' ? 'tool' : 'user'))) {
    throw Error('结论缺少可核验证据')
  }
  if (isScriptMaterial(claim.text)) throw Error('SQL 或脚本不能直接收录为知识')
  const text = claim.text.replace(/[\r\n\t]+/g, ' ').trim()
  if (detectSensitiveContent(text).sensitive) throw Error('结论包含敏感信息，无法收录')
  const labels = { proposal: '设计方案', decision: '用户决策', experience: '实践经验', fact: '执行记录' }
  const implementation = claim.implementation ?? (claim.kind === 'proposal' ? 'unknown' : undefined)
  const statusLabels = { implemented: '已实施', planned: '计划实施', unknown: '实施状态未核实' }
  const label = labels[claim.kind] + (implementation ? '（' + statusLabels[implementation] + '）' : '')
  const at = claim.at ?? claim.evidence.find(e => e.at)?.at
  const sha256 = createHash('sha256').update(JSON.stringify([task.key, claim.id])).digest('hex')
  const agent: KbAgentSource = {
    kind: task.kind, key: task.key, revision: task.revision,
    claimId: claim.id, claimKind: claim.kind, evidenceIds: claim.evidence.map(e => e.id),
    startedAt: task.startedAt, lastActivityAt: task.updatedAt,
    occurredAt: at, reviewedAt: new Date().toISOString(), reviewMode: auto ? 'model' : 'manual', implementation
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
    maxAttachmentBytes: 0, ai: { status: 'skipped', reason: auto ? '已模型复核' : '已人工审核' },
    restoreAgentPublication: !auto && claim.restorePublication,
    rawContent: [label + ' · ' + (at || '来源时间未知'), '', text, '',
      '来源 ' + task.kind + ' · ' + (auto ? '模型复核 ' : '已审核 ') + claim.evidence.length + ' 条证据'].join('\n')
  })
  for (const path of previous) {
    if (path !== result.relativePath) await markEntrySuperseded(root, path, result.relativePath)
  }
  return result.relativePath
}
