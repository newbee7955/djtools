import { checkBalancedParens } from './connector-store.ts'

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/** Format a date as `yyyy-MM-dd HH:mm` in local time (CQL/JQL server comparison format). */
export function formatQueryTime(input: Date | string): string {
  const date = input instanceof Date ? input : new Date(input)
  if (Number.isNaN(date.getTime())) throw new Error('同步游标时间无效')
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

function escapeQuoted(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function quoteList(values: string[]): string {
  return values.map((v) => `"${escapeQuoted(v)}"`).join(',')
}

export interface ConfluenceCqlOptions {
  spaceKeys: string[]
  labels?: string[]
  extra?: string
  updatedSince?: Date | string
}

export function buildConfluenceCql(options: ConfluenceCqlOptions): string {
  const spaceKeys = (options.spaceKeys ?? []).map((s) => String(s).trim()).filter(Boolean)
  if (spaceKeys.length === 0) throw new Error('构建 CQL 需要至少一个空间')
  const parts: string[] = ['type = page']
  if (spaceKeys.length === 1) parts.push(`space = "${escapeQuoted(spaceKeys[0])}"`)
  else parts.push(`space in (${quoteList(spaceKeys)})`)
  if (options.labels && options.labels.length > 0) {
    parts.push(`label in (${quoteList(options.labels.map((l) => String(l).trim()).filter(Boolean))})`)
  }
  const extra = String(options.extra ?? '').trim()
  if (extra) {
    if (!checkBalancedParens(extra)) throw new Error('CQL 括号不匹配')
    parts.push(`(${extra})`)
  }
  if (options.updatedSince) {
    parts.push(`lastmodified >= "${formatQueryTime(options.updatedSince)}"`)
  }
  return parts.join(' and ')
}

export interface JiraJqlOptions {
  projectKeys: string[]
  labels?: string[]
  extra?: string
  updatedSince?: Date | string
}

function jqlValue(value: string): string {
  const v = value.trim()
  if (/^[A-Za-z0-9_.-]+$/.test(v)) return v
  return `"${escapeQuoted(v)}"`
}

export function buildJiraJql(options: JiraJqlOptions): string {
  const projectKeys = (options.projectKeys ?? []).map((s) => String(s).trim().toUpperCase()).filter(Boolean)
  if (projectKeys.length === 0) throw new Error('构建 JQL 需要至少一个项目')
  const parts: string[] = [`project in (${projectKeys.map(jqlValue).join(',')})`]
  if (options.labels && options.labels.length > 0) {
    parts.push(`labels in (${options.labels.map((l) => jqlValue(String(l))).join(',')})`)
  }
  const extra = String(options.extra ?? '').trim()
  if (extra) {
    if (!checkBalancedParens(extra)) throw new Error('JQL 括号不匹配')
    parts.push(`(${extra})`)
  }
  if (options.updatedSince) {
    parts.push(`updated >= "${formatQueryTime(options.updatedSince)}"`)
  }
  parts.push('order by updated asc')
  return parts.join(' and ')
}
