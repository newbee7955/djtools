import type { SambaConfig } from '@doujiao/plugin-sdk'

// A blank password in the existing editor means retain the credential for this connection.
export function sambaEditorConfig(draft: SambaConfig, previous: SambaConfig[]): SambaConfig {
  if (!draft || typeof draft.host !== 'string' || typeof draft.share !== 'string') throw Error('共享连接无效')
  if (draft.password) return draft
  const identity = (c: SambaConfig) =>
    JSON.stringify([
      c.host.trim().toLowerCase(),
      Number(c.port) || 445,
      c.share.trim().toLowerCase(),
      (c.domain || c.workgroup || '').trim().toLowerCase(),
      (c.username || '').trim(),
    ])
  const matches = previous.filter((p) => identity(p) === identity(draft))
  return matches.length === 1 ? { ...draft, password: matches[0].password } : draft
}
export function sambaRelativePath(value: string): string {
  if (!value || value === '/' || value === '\\' || value === '.') return ''
  if (typeof value !== 'string' || value.length > 4096 || /^[\\/]{2}/.test(value)) throw Error('共享路径无效')
  const parts = value.replace(/^[\\/]|[\\/]$/g, '').split(/[\\/]/)
  if (parts.some((p) => !p || p === '.' || p === '..' || /[:*?"<>|\u0000-\u001f]/.test(p) || /[. ]$/.test(p)))
    throw Error('共享路径无效')
  return parts.join('\\')
}
