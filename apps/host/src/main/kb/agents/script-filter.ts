const FENCE = /^[\s>]*(?:[-+*]\s+)?(\x60{3,}|~{3,})(.*)$/
const SCRIPT_FILE = /\.[a-z0-9]*(?:sql|sqlite3?)\b|\.(?:ps[dm]1|ps1|sh|bash|zsh|fish|ksh|csh|bat|cmd|vbs|vbe|wsf|hta|ahk|pyw?|m?js|cjs|jsx|tsx?|m[ct]s|rb|pl|php|lua|r|go|java|kt|cs|rs|swift|ipynb|groovy|awk)(?![a-z0-9_])|(?:^|[\\/'"\x60])(?:makefile|dockerfile|jenkinsfile)(?![a-z0-9_])/iu
const SQL_SINGLE = /\b(?:SELECT\s+(?:\d+|NULL|TRUE|FALSE|'[^']*')|(?:USE|DESCRIBE|DESC|SHOW\s+CREATE\s+TABLE)\s+[\w\x60.]+|SHOW\s+(?:TABLES|DATABASES))\s*;/i
const COMMAND = /(?:^|[\s:：\x60\p{P}])(?:n(?:pm|px)\s+(?:run|exec|install|ci|test|start|create)|pnpm\s+(?:run|exec|dlx|install|test|start)|yarn\s+(?:run|exec|add|install|test|start)|(?:bash|zsh|fish|sh|pwsh|powershell(?:\.exe)?|cmd(?:\.exe)?)\s+(?:[-\/]|\.\.?[\\/])|(?:psql|mysql|mariadb|sqlite3|sqlcmd|python(?:3)?|node(?:\.exe)?)\s+[-./\\]|git\s+(?:status|checkout|switch|clone|pull|push|reset|merge|rebase|commit|add)\b|docker\s+(?:run|exec|compose|build)\b|kubectl\s+(?:apply|exec|get|delete|rollout)\b)/iu
const SHELL = /^\s*(?:#!\s*\/|\$\s+\S|PS\s+[A-Z]:[\\/][^>]*>|(?:sudo|echo|printf|chmod|chown|mkdir|rm|mv|cp|curl|wget|grep|rg|sed|awk|cat|export|set-executionpolicy|invoke-expression)\s+[-./$'\x22\x60\w]|(?:&|\.{1,2}[\\/])\s*[\w"'$]|(?:Write-Host|Get-ChildItem|Start-Process|Remove-Item|New-Item|Set-Location)\s+\S)/im
const CODE = /(?:^|[\s:：\x60])(?:(?:const|let|var)\s+[$\w]+\s*[:=]|(?:async\s+)?(?:function|def|class)\s+[$\w]+\s*[({:]|\w+(?:\.\w+)*\s*=\s*(?:\w+\s*\(|['"]|\{|[\d])|(?:print|console\.(?:log|error|warn)|require|eval|exec|process\.exit|alert|fetch)\s*\(|#\s*include\s*[<"]|from\s+[\w.]+\s+import\s+\w+|import\s+[\w{*].*?\s+from\s+['"]|(?:SELECT|VALUES)\s*\()/im
const SQL_INFIX = /\b(?:SELECT\s+(?:(?!\bSELECT\b)[^;。！？]){1,2500}\bFROM\s+[\w"[\x60.]|INSERT\s+INTO\s+[\w"[\x60.]|REPLACE\s+INTO\s+[\w"[\x60.]|UPDATE\s+[\w"[\x60.]+\s+SET\s+|DELETE\s+FROM\s+[\w"[\x60.]|(?:CREATE|DROP|ALTER|TRUNCATE)\s+(?:(?:OR\s+REPLACE|TEMPORARY|TEMP|UNIQUE)\s+)?(?:TABLE|INDEX|VIEW|MATERIALIZED\s+VIEW|DATABASE|SCHEMA|PROCEDURE|FUNCTION|TRIGGER|ROLE|USER|TYPE)\s+[\w"[\x60.]|GRANT\s+\S+\s+ON\s+\S+|WITH\s+\w+\s+AS\s*\()/i
const SQL_START = /^\s*(?:--\s*(?:migration|flyway|liquibase)|\/\*![0-9]*|SELECT(?:\s*$|\s+(?:\*|[\w"[\x60.]+(?:\s*(?:,|;|$|\(|AS\b|FROM\b))|\d+\s*;?$))|(?:EXPLAIN(?:\s+ANALYZE)?\s+)?(?:INSERT\s+INTO|REPLACE\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM|ALTER\s+TABLE|CREATE\s+(?:TEMPORARY\s+)?(?:TABLE|PROCEDURE|FUNCTION|TRIGGER)|DROP\s+(?:TABLE|VIEW)|SET\s+[@\w.]+\s*=|BEGIN(?:\s+TRANSACTION)?\s*;|COMMIT\s*;|ROLLBACK\s*;|DELIMITER\s+\S+|WITH\s+\w+\s+AS\s*\())/i

function inspectionText(text: string): string {
  const decode = (value: string) => value.replace(/%([0-7][a-f0-9])/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
  return decode(decode(text)).normalize('NFKC').replace(/\p{Cf}/gu, '')
}

export interface ScriptFilterState {
  fence?: string
  scriptTag?: boolean
  statement?: 'sql' | 'code'
}

/** Remove script blocks before redacted text is split into evidence records. */
export function removeScriptMaterial(text: string, state: ScriptFilterState = {}): { text: string; removed: boolean } {
  const kept: string[] = []
  let removed = false
  for (const line of text.split('\n')) {
    const inspected = inspectionText(line)
    if (state.scriptTag || /<script\b/i.test(inspected)) {
      removed = true
      state.scriptTag = !/<\/script\s*>/i.test(inspected)
      continue
    }
    const fence = inspected.match(FENCE)
    if (state.fence) {
      removed = true
      if (fence && fence[1][0] === state.fence[0] && fence[1].length >= state.fence.length && !fence[2].trim()) {
        state.fence = undefined
      }
      continue
    }
    if (fence) {
      removed = true
      state.fence = fence[1]
      state.statement = undefined
      continue
    }
    if (state.statement === 'sql' && !inspected.trim()) state.statement = undefined
    if (state.statement === 'code' && /^\s*[}\])](?:\s*;)?\s*$/.test(inspected)) {
      state.statement = undefined
      removed = true
      continue
    }
    if (state.statement || SQL_START.test(inspected)) {
      removed = true
      if (state.statement !== 'code') state.statement = /;\s*(?:--.*)?$/.test(inspected) ? undefined : 'sql'
      continue
    }
    const segments = line.split(/(?<=[。！？])(?=\s*\S)/)
    const prose = segments.filter(segment => {
      const candidate = inspectionText(segment)
      const sql = SQL_INFIX.test(candidate) || SQL_SINGLE.test(candidate)
      const code = CODE.test(candidate)
      const technologicalNames = /(?<![\w./\\])(?:Node|Vue|Next|Nuxt|Express|React)\.js(?![\w./\\])/gi
      const names = candidate.replace(technologicalNames, '')
      const inlineSql = Array.from(candidate.matchAll(/\x60([^\x60]+)\x60/g)).some(([, snippet]) => SQL_START.test(snippet))
      const script = sql || code || inlineSql || SCRIPT_FILE.test(names) || COMMAND.test(candidate) || SHELL.test(candidate)
      removed ||= script
      if (sql && /(?:\(|\bAS|\bFROM)\s*$/.test(candidate)) state.statement = 'sql'
      if (code && /[{([]\s*$/.test(candidate)) state.statement = 'code'
      return !script
    })
    if (prose.length) kept.push(prose.join(''))
  }
  return { text: removed ? kept.join('\n').trim() : text, removed }
}

/** Detect executables and their references in claims, names and paths. */
export function isScriptMaterial(text: string): boolean {
  return removeScriptMaterial(text).removed
}
