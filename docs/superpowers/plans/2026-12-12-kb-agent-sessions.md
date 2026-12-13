# AI Agent 会话接入知识库 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让豆角知识库自动扫描 Codex/ChatGPT、Claude Code、ZCode 的本地会话，并导入 Antigravity 导出的 JSON，把清洗、脱敏后的会话正文与可校验摘要写入知识库。

**Architecture:** 每个工具一个 adapter，统一输出 `AgentSession`；共享 `sanitize/redact` 模块做确定性清洗；用 `writeKbEntryAtomic` 直接写 Markdown（`source.type='agent'`），由现有 watcher 建索引；摘要默认走抽取式，AI 摘要必须带证据引用并通过校验。

**Tech Stack:** Electron main (TypeScript)、Node 24 `node:sqlite`、`zlib.zstdDecompressSync`、现有 KB worker/watcher、React 插件 UI。

## Global Constraints

- 会话正文必须逐字保留 user / assistant 最终文本；思考过程、系统提示、工具 schema 一律不入库。
- 工具输出只保留截断摘要（默认 2KB/20 行），原始输出不写正文。
- 所有写入前必须脱敏：`sk-`、`ghp_`、AK/SK、JWT、私钥、连接串、Cookie、`password=`。
- 默认 `privacy='normal'` + 强制脱敏；私密模式只影响 embedding/云端 AI，不影响清洗。
- 子线程（subagent/sidechain/fork）也要入库，`parentId` 可选。
- 一期 Antigravity 只支持「导出 JSON 导入」，不做本地逆向。
- 不修改用户已编辑的 entry；重新同步生成新 entry 并把旧 entry 标记 `superseded`。
- 新增来源类型必须同步 `KB_SOURCE_TYPES`、`normalizeParsedFrontMatter`、`cleanSourceMeta`、搜索校验四处，避免再次出现 Confluence 白名单漏项。

---

## File Map

**共享类型与校验**
- Modify `apps/host/src/shared/kb.ts` — `KB_SOURCE_TYPES` 加 `agent`；`KbAgentKind`/`KbAgentSourceMeta`；`KbSourceMeta.agent`；`KbSearchFilters.agent`
- Modify `apps/host/src/main/kb/entry-writer.ts` — 解析/清洗 `source.agent`
- Modify `apps/host/src/main/ipc/plugin-policy.ts` — `agent` 过滤字段、agents IPC 参数校验

**Agent 适配层**
- Create `apps/host/src/main/kb/agents/types.ts`
- Create `apps/host/src/main/kb/agents/redact.ts`
- Create `apps/host/src/main/kb/agents/sanitize.ts`
- Create `apps/host/src/main/kb/agents/codex.ts`
- Create `apps/host/src/main/kb/agents/claude-code.ts`
- Create `apps/host/src/main/kb/agents/antigravity-import.ts`
- Create `apps/host/src/main/kb/agents/service.ts`

**IPC / SDK**
- Modify `apps/host/src/main/ipc/bridge.ts`
- Modify `apps/host/src/preload/plugin.ts`
- Modify `packages/plugin-sdk/src/types.ts`

**KB 插件 UI**
- Create `plugins/knowledge-base/src/components/AgentSourcesTab.tsx`
- Modify `plugins/knowledge-base/src/App.tsx`
- Modify `plugins/knowledge-base/src/utils/format.ts`
- Modify `plugins/knowledge-base/src/components/SearchTab.tsx`

**测试**
- Create `apps/host/tests/kb-agent-types.test.mjs`
- Create `apps/host/tests/kb-agent-sanitize.test.mjs`
- Create `apps/host/tests/kb-agent-codex.test.mjs`
- Create `apps/host/tests/kb-agent-claude.test.mjs`
- Create `apps/host/tests/kb-agent-antigravity.test.mjs`

---

## Task 1: 共享类型与 entry-writer 支持 `agent`

**Files:**
- Modify: `apps/host/src/shared/kb.ts:90-130,280-290`
- Modify: `apps/host/src/main/kb/entry-writer.ts:92-105,151-177`
- Modify: `apps/host/src/main/ipc/plugin-policy.ts:488-491`
- Test: `apps/host/tests/kb-agent-types.test.mjs`

**Interfaces:**
- Produces: `KB_SOURCE_TYPES` 包含 `'agent'`；`KbAgentKind = 'codex' | 'claude-code' | 'zcode' | 'antigravity'`；`KbAgentSourceMeta`；`KbSourceMeta.agent?`；`KbSearchFilters.agent?`

- [ ] **Step 1: 写失败测试**

```js
import assert from 'node:assert/strict'
import test from 'node:test'

const shared = await import('../src/shared/kb.ts')

test('KB_SOURCE_TYPES 包含 agent', () => {
  assert.ok(shared.KB_SOURCE_TYPES.includes('agent'))
})

test('KbSearchFilters 允许 agent 字段', () => {
  const filters = { sourceType: 'agent', agent: 'codex' }
  assert.equal(filters.agent, 'codex')
})
```

- [ ] **Step 2: 运行并确认失败**

Run: `node --test apps/host/tests/kb-agent-types.test.mjs`
Expected: FAIL，`KB_SOURCE_TYPES` 没有 `agent`。

- [ ] **Step 3: 修改共享类型**

`apps/host/src/shared/kb.ts`：

```ts
export type KbAgentKind = 'codex' | 'claude-code' | 'zcode' | 'antigravity'

export interface KbAgentSourceMeta {
  agent: KbAgentKind
  sessionId: string
  threadId?: string
  parentId?: string
  project?: string
  model?: string
  startedAt?: string
  endedAt?: string
  messageCount?: number
  toolCount?: number
}

export const KB_SOURCE_TYPES = ['screenshot', 'clipboard', 'file', 'mcp', 'confluence', 'jira', 'agent'] as const
export type KbSourceType = (typeof KB_SOURCE_TYPES)[number]

export interface KbSourceMeta {
  type: KbSourceType
  name?: string
  path?: string
  size?: number
  mtime?: number
  mode?: KbFileIngestMode
  sha256: string
  remote?: KbRemoteSourceRef
  agent?: KbAgentSourceMeta
}

export interface KbSearchFilters {
  // ...
  sourceType?: KbSourceType
  agent?: KbAgentKind
  // ...
}
```

- [ ] **Step 4: 同步 entry-writer 与搜索校验**

`entry-writer.ts` 的 `cleanSourceMeta` 增加：

```ts
const agent = cleanAgentRef(source.agent)
if (agent) cleaned.agent = agent
```

新增：

```ts
function cleanAgentRef(input?: KbAgentSourceMeta): KbAgentSourceMeta | undefined {
  if (!input) return undefined
  const agent = input.agent
  if (agent !== 'codex' && agent !== 'claude-code' && agent !== 'zcode' && agent !== 'antigravity') return undefined
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId.slice(0, 128) : ''
  if (!sessionId) return undefined
  const out: KbAgentSourceMeta = { agent, sessionId }
  for (const key of ['threadId', 'parentId', 'project', 'model', 'startedAt', 'endedAt'] as const) {
    const value = input[key]
    if (typeof value === 'string' && value.trim()) out[key] = value.trim().slice(0, 512)
  }
  if (Number.isFinite(input.messageCount)) out.messageCount = Math.max(0, Math.round(input.messageCount!))
  if (Number.isFinite(input.toolCount)) out.toolCount = Math.max(0, Math.round(input.toolCount!))
  return out
}
```

`normalizeParsedFrontMatter` 的 `sourceType` 判断改为：

```ts
const sourceType: KbSourceType = (KB_SOURCE_TYPES as readonly string[]).includes(String(rawSource.type))
  ? (rawSource.type as KbSourceType)
  : 'file'
const agent = cleanAgentRef(
  rawSource.agent && typeof rawSource.agent === 'object'
    ? (rawSource.agent as KbAgentSourceMeta)
    : undefined
)
if (agent) source.agent = agent
```

`plugin-policy.ts` 的 `validateKbSearchFilters` 增加：

```ts
case 'agent':
  if (value !== 'codex' && value !== 'claude-code' && value !== 'zcode' && value !== 'antigravity') {
    throw Error('筛选 Agent 来源无效')
  }
  break
```

并在 `assertKeys` 的 filters 允许字段中加入 `'agent'`。

- [ ] **Step 5: 运行测试与 typecheck**

Run: `node --test apps/host/tests/kb-agent-types.test.mjs`
Expected: PASS

Run: `npm run typecheck -w apps/host`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add apps/host/src/shared/kb.ts apps/host/src/main/kb/entry-writer.ts apps/host/src/main/ipc/plugin-policy.ts apps/host/tests/kb-agent-types.test.mjs
git commit -m "feat(kb): add agent source type and metadata"
```

---

## Task 2: 统一会话模型 + 脱敏/清洗

**Files:**
- Create: `apps/host/src/main/kb/agents/types.ts`
- Create: `apps/host/src/main/kb/agents/redact.ts`
- Create: `apps/host/src/main/kb/agents/sanitize.ts`
- Test: `apps/host/tests/kb-agent-sanitize.test.mjs`

**Interfaces:**
- Produces:
  - `AgentSession`, `AgentTurn`, `AgentToolActivity`
  - `redactSecrets(text: string): { text: string; redactions: number }`
  - `sanitizeSession(session: AgentSession): { session: AgentSession; markdown: string; summary: string; redactions: number }`

- [ ] **Step 1: 写失败测试**

```js
import assert from 'node:assert/strict'
import test from 'node:test'

const { redactSecrets } = await import('../src/main/kb/agents/redact.ts')
const { sanitizeSession } = await import('../src/main/kb/agents/sanitize.ts')

test('脱敏常见密钥', () => {
  const input = 'key=sk-abcdefghijklmnopqrstuvwxyz token=ghp_1234567890abcdef password=hunter2'
  const { text, redactions } = redactSecrets(input)
  assert.ok(redactions >= 3)
  assert.ok(!text.includes('sk-abcdefghijklmnopqrstuvwxyz'))
  assert.ok(!text.includes('ghp_1234567890abcdef'))
  assert.ok(!text.includes('hunter2'))
})

test('清洗丢弃 reasoning，保留 user/assistant 与工具摘要', () => {
  const result = sanitizeSession({
    agent: 'codex',
    sessionId: 's1',
    title: '测试会话',
    turns: [
      { id: 'u1', role: 'user', text: '帮我修 bug' },
      { id: 'a1', role: 'assistant', text: '已修复' }
    ],
    toolActivity: [
      { id: 't1', kind: 'command', name: 'npm test', status: 'completed', exitCode: 0, outputSummary: 'ok' }
    ],
    stats: { userTurns: 1, assistantTurns: 1, toolCalls: 1 }
  })
  assert.match(result.markdown, /帮我修 bug/)
  assert.match(result.markdown, /已修复/)
  assert.doesNotMatch(result.markdown, /reasoning/i)
  assert.match(result.summary, /帮我修 bug/)
})
```

- [ ] **Step 2: 运行并确认失败**

Run: `node --test apps/host/tests/kb-agent-sanitize.test.mjs`
Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现类型与脱敏**

`types.ts`：

```ts
import type { KbAgentKind } from '../../../shared/kb.ts'

export interface AgentTurn {
  id: string
  role: 'user' | 'assistant'
  text: string
  at?: string
  phase?: string
}

export interface AgentToolActivity {
  id: string
  kind: 'command' | 'file-change' | 'tool'
  name: string
  target?: string
  status?: string
  exitCode?: number
  outputSummary?: string
  files?: { path: string; kind?: string }[]
  at?: string
}

export interface AgentSession {
  agent: KbAgentKind
  sessionId: string
  threadId?: string
  parentId?: string
  title: string
  project?: string
  model?: string
  startedAt?: string
  endedAt?: string
  turns: AgentTurn[]
  toolActivity: AgentToolActivity[]
  stats: { userTurns: number; assistantTurns: number; toolCalls: number }
}
```

`redact.ts` 至少覆盖：

```ts
const PATTERNS: { re: RegExp; replace: string }[] = [
  { re: /\bsk-[A-Za-z0-9_-]{16,}\b/g, replace: '[REDACTED_KEY]' },
  { re: /\bghp_[A-Za-z0-9]{20,}\b/g, replace: '[REDACTED_TOKEN]' },
  { re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, replace: '[REDACTED_TOKEN]' },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, replace: '[REDACTED_AWS_KEY]' },
  { re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, replace: '[REDACTED_JWT]' },
  { re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g, replace: '[REDACTED_PRIVATE_KEY]' },
  { re: /\b(password|passwd|pwd|secret|token|api[_-]?key)\s*[:=]\s*["']?[^\s"']{3,}/gi, replace: '$1=[REDACTED]' },
  { re: /\b(mysql|postgres|postgresql|mongodb|redis):\/\/[^\s"'`]+/gi, replace: '[REDACTED_DSN]' }
]

export function redactSecrets(input: string): { text: string; redactions: number } {
  let text = input
  let redactions = 0
  for (const { re, replace } of PATTERNS) {
    text = text.replace(re, (match, ...args) => {
      redactions++
      return typeof replace === 'function' ? (replace as any)(match, ...args) : match.replace(re, replace)
    })
  }
  return { text, redactions }
}
```

- [ ] **Step 4: 实现 sanitize**

```ts
export function sanitizeSession(session: AgentSession): {
  session: AgentSession
  markdown: string
  summary: string
  redactions: number
} {
  let redactions = 0
  const clean = (text: string) => {
    const r = redactSecrets(text)
    redactions += r.redactions
    return r.text
  }
  const turns = session.turns
    .filter((t) => t.text.trim())
    .map((t) => ({ ...t, text: clean(t.text.trim()) }))
  const toolActivity = session.toolActivity.map((t) => ({
    ...t,
    outputSummary: t.outputSummary ? clean(t.outputSummary).slice(0, 2000) : undefined
  }))
  const cleaned: AgentSession = { ...session, turns, toolActivity }
  const markdown = [
    `## 摘要`,
    buildExtractiveSummary(cleaned),
    '',
    `## 会话记录`,
    ...turns.map((t) => `### ${t.role === 'user' ? '用户' : '助手'}${t.at ? ` · ${t.at}` : ''}\n\n${t.text}`),
    '',
    `## 工具活动（${toolActivity.length}）`,
    ...toolActivity.map((t) => `- ${t.name}${t.target ? ` ${t.target}` : ''}${t.status ? ` [${t.status}]` : ''}${t.exitCode !== undefined ? ` exit=${t.exitCode}` : ''}${t.outputSummary ? `\n  ${t.outputSummary.replace(/\n/g, '\n  ')}` : ''}`)
  ].join('\n')
  return { session: cleaned, markdown, summary: buildExtractiveSummary(cleaned), redactions }
}

function buildExtractiveSummary(s: AgentSession): string {
  const firstUser = s.turns.find((t) => t.role === 'user')?.text ?? ''
  const lastAssistant = [...s.turns].reverse().find((t) => t.role === 'assistant')?.text ?? ''
  const files = [...new Set(s.toolActivity.flatMap((t) => t.files?.map((f) => f.path) ?? []))].slice(0, 8)
  return [
    firstUser ? `目标：${firstUser.slice(0, 120)}` : '',
    lastAssistant ? `结论：${lastAssistant.slice(0, 200)}` : '',
    files.length ? `涉及文件：${files.join('、')}` : '',
    `用户 ${s.stats.userTurns} 轮 / 助手 ${s.stats.assistantTurns} 轮 / 工具 ${s.stats.toolCalls} 次`
  ].filter(Boolean).join('\n')
}
```

- [ ] **Step 5: 运行测试**

Run: `node --test apps/host/tests/kb-agent-sanitize.test.mjs`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add apps/host/src/main/kb/agents/types.ts apps/host/src/main/kb/agents/redact.ts apps/host/src/main/kb/agents/sanitize.ts apps/host/tests/kb-agent-sanitize.test.mjs
git commit -m "feat(kb): add agent session sanitizer and secret redaction"
```

---

## Task 3: Codex/ChatGPT adapter（SQLite 优先）

**Files:**
- Create: `apps/host/src/main/kb/agents/codex.ts`
- Test: `apps/host/tests/kb-agent-codex.test.mjs`

**Interfaces:**
- Consumes: `AgentSession`, `AgentTurn`, `AgentToolActivity`
- Produces:
  - `detectCodexSource(home?: string): { dbPath: string; indexPath: string; available: boolean }`
  - `scanCodexSessions(options: { dbPath: string; indexPath?: string; limit?: number }): AgentSession[]`

- [ ] **Step 1: 写失败测试（临时 SQLite fixture）**

```js
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const { scanCodexSessions } = await import('../src/main/kb/agents/codex.ts')

test('解析 Codex thread_items 并丢弃 reasoning', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-codex-'))
  const dbPath = join(dir, 'thread_history_1.sqlite')
  const db = new DatabaseSync(dbPath)
  db.exec(`create table thread_turns (thread_id text, turn_id text, rollout_ordinal integer, status text, started_at integer, completed_at integer)`)
  db.exec(`create table thread_items (thread_id text, turn_id text, item_id text, rollout_ordinal integer, created_at_ms integer, item_json text, item_type text, updated_at_ordinal integer)`)
  db.prepare('insert into thread_turns values (?,?,?,?,?,?)').run('th1', 'turn1', 0, 'completed', 1, 2)
  const rows = [
    ['u1', 'userMessage', { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: '修一下 bug' }] }],
    ['r1', 'reasoning', { type: 'reasoning', id: 'r1', summary: ['内部思考'], content: [] }],
    ['c1', 'commandExecution', { type: 'commandExecution', id: 'c1', command: 'npm test', cwd: 'D:/p', status: 'completed', exitCode: 0, aggregatedOutput: 'ok' }],
    ['a1', 'agentMessage', { type: 'agentMessage', id: 'a1', text: '已修复', phase: 'final' }]
  ]
  const insert = db.prepare('insert into thread_items values (?,?,?,?,?,?,?,?)')
  rows.forEach(([id, type, json], i) => insert.run('th1', 'turn1', id, i, i, JSON.stringify(json), type, i))
  db.close()

  const sessions = scanCodexSessions({ dbPath })
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0].turns.length, 2)
  assert.equal(sessions[0].toolActivity.length, 1)
  assert.equal(sessions[0].turns[1].text, '已修复')
})
```

- [ ] **Step 2: 运行并确认失败**

Run: `node --test apps/host/tests/kb-agent-codex.test.mjs`
Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现 adapter**

关键查询：

```ts
const items = db.prepare(`
  select thread_id, turn_id, item_id, item_type, item_json, created_at_ms
  from thread_items
  where thread_id = ?
  order by rollout_ordinal
`).all(threadId)
```

解析规则：

```ts
function parseCodexItem(row: { item_type: string; item_json: string }): { turn?: AgentTurn; tool?: AgentToolActivity } {
  const item = JSON.parse(row.item_json)
  if (row.item_type === 'userMessage') {
    const text = (item.content ?? []).filter((p: any) => p.type === 'text').map((p: any) => p.text).join('\n')
    return { turn: { id: item.id, role: 'user', text } }
  }
  if (row.item_type === 'agentMessage') {
    return { turn: { id: item.id, role: 'assistant', text: String(item.text ?? ''), phase: item.phase } }
  }
  if (row.item_type === 'commandExecution') {
    return { tool: {
      id: item.id, kind: 'command', name: item.command ?? 'command', target: item.cwd,
      status: item.status, exitCode: item.exitCode,
      outputSummary: String(item.aggregatedOutput ?? '').slice(0, 2000)
    } }
  }
  if (row.item_type === 'fileChange') {
    const files = (item.changes ?? []).map((c: any) => ({ path: c.path, kind: c.kind?.type }))
    return { tool: { id: item.id, kind: 'file-change', name: 'fileChange', files } }
  }
  return {} // reasoning / 其它一律丢弃
}
```

线程标题：读 `session_index.jsonl` 的 `id -> thread_name`。子线程：`select distinct thread_id from thread_items`，不只看 index；`parentId` 暂用 `thread_turns.root_turn_id` 或留空。

- [ ] **Step 4: 运行测试**

Run: `node --test apps/host/tests/kb-agent-codex.test.mjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/host/src/main/kb/agents/codex.ts apps/host/tests/kb-agent-codex.test.mjs
git commit -m "feat(kb): add codex thread history adapter"
```

---

## Task 4: Claude Code adapter

**Files:**
- Create: `apps/host/src/main/kb/agents/claude-code.ts`
- Test: `apps/host/tests/kb-agent-claude.test.mjs`

**Interfaces:**
- Produces: `scanClaudeCodeSessions(options: { rootDir: string }): AgentSession[]`

- [ ] **Step 1: 写失败测试（临时 JSONL fixture）**

```js
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { scanClaudeCodeSessions } = await import('../src/main/kb/agents/claude-code.ts')

test('解析 Claude Code JSONL', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-claude-'))
  const project = join(dir, 'D--p')
  mkdirSync(project, { recursive: true })
  const records = [
    { type: 'user', sessionId: 's1', cwd: 'D:/p', timestamp: '2026-12-12T10:00:00Z', message: { role: 'user', content: [{ type: 'text', text: '你好' }] } },
    { type: 'assistant', sessionId: 's1', cwd: 'D:/p', timestamp: '2026-12-12T10:00:01Z', message: { role: 'assistant', content: [{ type: 'text', text: '在' }, { type: 'thinking', thinking: '内部' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } }
  ]
  writeFileSync(join(project, 's1.jsonl'), records.map((r) => JSON.stringify(r)).join('\n'))
  const sessions = scanClaudeCodeSessions({ rootDir: dir })
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0].turns.length, 2)
  assert.equal(sessions[0].toolActivity[0].name, 'Bash')
  assert.doesNotMatch(JSON.stringify(sessions[0]), /内部/)
})
```

- [ ] **Step 2: 运行并确认失败**

Run: `node --test apps/host/tests/kb-agent-claude.test.mjs`
Expected: FAIL

- [ ] **Step 3: 实现 adapter**

要点：

- `find` 递归 `**/*.jsonl`（排除 `memory`）。
- 每行 JSON；`type` 为 `user`/`assistant`；`message.content` 数组。
- `text` → turn；`thinking` → 丢弃；`tool_use` → tool activity；`tool_result` → 截断输出（可选 2KB）。
- `isSidechain`/`parentUuid`：保留 `parentId`（子线程也入库）。
- 标题取第一条用户文本前 50 字；项目取 `cwd`。

- [ ] **Step 4: 运行测试**

Run: `node --test apps/host/tests/kb-agent-claude.test.mjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/host/src/main/kb/agents/claude-code.ts apps/host/tests/kb-agent-claude.test.mjs
git commit -m "feat(kb): add claude code session adapter"
```

---

## Task 5: Antigravity JSON 导入

**Files:**
- Create: `apps/host/src/main/kb/agents/antigravity-import.ts`
- Test: `apps/host/tests/kb-agent-antigravity.test.mjs`
- Create: `docs/AGENT_SESSION_IMPORT_FORMAT.md`

**Interfaces:**
- Produces: `parseAntigravityExport(raw: unknown): AgentSession[]`

导入 JSON 约定（一期）：

```json
{
  "agent": "antigravity",
  "sessions": [
    {
      "sessionId": "cascade-id",
      "title": "会话标题",
      "project": "D:/project",
      "model": "gemini",
      "startedAt": "2026-12-12T10:00:00Z",
      "endedAt": "2026-12-12T10:10:00Z",
      "turns": [
        { "role": "user", "text": "..." },
        { "role": "assistant", "text": "..." }
      ]
    }
  ]
}
```

- [ ] **Step 1: 写失败测试**

```js
import assert from 'node:assert/strict'
import test from 'node:test'
const { parseAntigravityExport } = await import('../src/main/kb/agents/antigravity-import.ts')

test('解析 Antigravity 导出 JSON', () => {
  const sessions = parseAntigravityExport({
    agent: 'antigravity',
    sessions: [{ sessionId: 'c1', title: 'T', turns: [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'ok' }] }]
  })
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0].turns.length, 2)
})
```

- [ ] **Step 2: 实现解析与校验**

拒绝非对象、缺 `sessionId`、turns 超过 10000 的输入；`role` 只允许 user/assistant；文本截断到 200k 字符。

- [ ] **Step 3: 运行测试**

Run: `node --test apps/host/tests/kb-agent-antigravity.test.mjs`
Expected: PASS

- [ ] **Step 4: Commit**

```bash
git add apps/host/src/main/kb/agents/antigravity-import.ts apps/host/tests/kb-agent-antigravity.test.mjs docs/AGENT_SESSION_IMPORT_FORMAT.md
git commit -m "feat(kb): add antigravity json import"
```

---

## Task 6: 预览 / 入库服务与 IPC

**Files:**
- Create: `apps/host/src/main/kb/agents/service.ts`
- Modify: `apps/host/src/main/ipc/bridge.ts`
- Modify: `apps/host/src/main/ipc/plugin-policy.ts`
- Modify: `packages/plugin-sdk/src/types.ts`
- Modify: `apps/host/src/preload/plugin.ts`

**Interfaces:**
- Produces:
  - `listAgentSources(): Promise<AgentSourceSummary[]>`
  - `previewAgentSessions(input): Promise<AgentSessionPreview[]>`
  - `ingestAgentSessions(input): Promise<{ written: number; paths: string[] }>`
  - `importAntigravityJson(filePath: string): Promise<AgentSession[]>`
  - SDK `kb.agents.list/preview/ingest/importAntigravityJson`

- [ ] **Step 1: 实现 service**

```ts
const AGENT_SPACE = 'AI 会话'

export async function ingestAgentSessions(sessions: AgentSession[]): Promise<{ written: number; paths: string[] }> {
  const kb = KbService.getInstance()
  const status = await kb.getStatus()
  const rootDir = status.config.rootDir
  const paths: string[] = []
  for (const raw of sessions) {
    const { session, markdown, summary } = sanitizeSession(raw)
    const sha256 = createHash('sha256').update(markdown).digest('hex')
    const result = await writeKbEntryAtomic(rootDir, {
      title: session.title || `${session.agent}-${session.sessionId.slice(0, 8)}`,
      space: AGENT_SPACE,
      category: `${session.agent}${session.project ? '/' + sanitizeCategoryPath(session.project) : ''}`,
      type: 'knowledge',
      tags: [session.agent, session.project].filter(Boolean).slice(0, 5),
      privacy: 'normal',
      source: {
        type: 'agent', name: `${session.agent} 会话`, sha256,
        agent: {
          agent: session.agent, sessionId: session.sessionId, threadId: session.threadId,
          parentId: session.parentId, project: session.project, model: session.model,
          startedAt: session.startedAt, endedAt: session.endedAt,
          messageCount: session.turns.length, toolCount: session.toolActivity.length
        }
      },
      maxAttachmentBytes: status.config.maxAttachmentBytes,
      summary,
      rawContent: markdown,
      ai: { status: 'skipped', reason: 'agent-session deterministic summary' }
    })
    paths.push(result.relativePath)
  }
  return { written: paths.length, paths }
}
```

- [ ] **Step 2: 加 IPC**

`bridge.ts`：

```ts
handle('plugin:kb:agents:list', async () => listAgentSources())
handle('plugin:kb:agents:preview', async (_e, input) => previewAgentSessions(validateAgentPreviewInput(input)))
handle('plugin:kb:agents:ingest', async (_e, input) => ingestAgentSessions(validateAgentIngestInput(input)))
handle('plugin:kb:agents:import-antigravity', async (_e, filePath) => importAntigravityJson(validateJsonPath(filePath)))
```

`plugin-policy.ts` 注册通道并校验参数（数组上限 100、sessionId 长度、文本长度）。

- [ ] **Step 3: SDK/preload**

`KbPluginApi` 增加：

```ts
agents: {
  list(): Promise<KbAgentSourceSummary[]>;
  preview(request: KbAgentPreviewRequest): Promise<KbAgentSessionPreview[]>;
  ingest(request: KbAgentIngestRequest): Promise<KbAgentIngestResult>;
  importAntigravityJson(filePath: string): Promise<KbAgentSessionPreview[]>;
};
```

preload 把方法映射到 IPC。

- [ ] **Step 4: 测试**

Run: `npm run typecheck -w apps/host`
Expected: PASS

Run: `node --test apps/host/tests/kb-agent-*.test.mjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/host/src/main/kb/agents/service.ts apps/host/src/main/ipc/bridge.ts apps/host/src/main/ipc/plugin-policy.ts packages/plugin-sdk/src/types.ts apps/host/src/preload/plugin.ts
git commit -m "feat(kb): expose agent session preview and ingest ipc"
```

---

## Task 7: KB 插件「AI 会话」页

**Files:**
- Create: `plugins/knowledge-base/src/components/AgentSourcesTab.tsx`
- Modify: `plugins/knowledge-base/src/App.tsx`
- Modify: `plugins/knowledge-base/src/utils/format.ts`
- Modify: `plugins/knowledge-base/src/components/SearchTab.tsx`

**UI 行为：**

- 新 Tab「AI 会话」，显示：
  - Codex：路径、线程数、最近更新时间、`扫描预览` 按钮
  - Claude Code：路径、会话数、`扫描预览`
  - ZCode：`即将支持`（P1）
  - Antigravity：`导入 JSON` 按钮
- 预览列表：标题、agent、项目、消息数、工具数、脱敏次数；勾选后 `写入知识库`。
- 预览详情：摘要 + 清洗稿前 200 行 + 工具活动。
- 默认「普通 + 脱敏」；入库后提示「已写入 N 条，索引将在后台完成」。

- [ ] **Step 1: 加 Tab 与数据类型**

`format.ts` 的 `SOURCE_TYPE_LABELS` 增加 `agent: 'AI 会话'`。

`App.tsx` 的 tab 列表加 `{ id: 'agents', label: 'AI 会话' }`，渲染 `<AgentSourcesTab />`。

- [ ] **Step 2: 实现 AgentSourcesTab**

```tsx
const [sources, setSources] = useState<KbAgentSourceSummary[]>([])
const [previews, setPreviews] = useState<KbAgentSessionPreview[]>([])
const [selected, setSelected] = useState<Set<string>>(new Set())

useEffect(() => { void sdk.kb?.agents.list().then(setSources) }, [])
const scan = async (agent: KbAgentKind) => {
  const list = await sdk.kb!.agents.preview({ agent, limit: 200 })
  setPreviews(list)
  setSelected(new Set(list.map((p) => p.sessionId)))
}
const ingest = async () => {
  await sdk.kb!.agents.ingest({ sessions: previews.filter((p) => selected.has(p.sessionId)) })
  setPreviews([])
}
```

- [ ] **Step 3: 搜索筛选**

`SearchTab` 的来源下拉已由 `SOURCE_TYPE_LABELS` 生成，加 `agent` 后自动出现「AI 会话」；再加一个 Agent 下拉（全部/Codex/Claude Code/ZCode/Antigravity），映射到 `filters.agent`。

- [ ] **Step 4: 构建与手测**

Run: `npm run typecheck --workspace @doujiao/plugin-knowledge-base`
Expected: PASS

Run: `npm run build --workspace @doujiao/plugin-knowledge-base`
Expected: PASS

手测：
1. 打开知识库 → AI 会话 → 扫描 Codex，应出现 367 条线程（只读 `thread_history_1.sqlite`）。
2. 预览一条，确认没有 reasoning 内容、命令输出已截断、密钥已脱敏。
3. 入库一条，搜索「AI 会话」来源能找到；entry 的 `source.agent.agent === 'codex'`。
4. 导入 Antigravity 示例 JSON，能预览并入库。

- [ ] **Step 5: Commit**

```bash
git add plugins/knowledge-base/src/components/AgentSourcesTab.tsx plugins/knowledge-base/src/App.tsx plugins/knowledge-base/src/utils/format.ts plugins/knowledge-base/src/components/SearchTab.tsx
git commit -m "feat(kb): add ai agent session source ui"
```

---

## 验收标准

- [ ] `npm run typecheck -w apps/host` 通过。
- [ ] `node --test apps/host/tests/kb-agent-*.test.mjs` 全绿。
- [ ] Codex 扫描不读 `.zst`、不解压 10GB；只查 `thread_history_1.sqlite`。
- [ ] 会话正文不含 `reasoning` / `thinking` / 系统提示 / 工具 schema。
- [ ] 脱敏测试覆盖 `sk-`、`ghp_`、AK/SK、JWT、私钥、DSN、password。
- [ ] 子线程入库，`parentId` 有值（Codex 无父字段时留空，不阻塞）。
- [ ] Antigravity 导入 JSON 校验失败时给出明确错误，不写入半条 entry。
- [ ] 重复扫描同一会话不产生重复 entry（按 sessionId + contentHash 去重）。
- [ ] 入库后 KB 搜索能按 `sourceType='agent'` 和 `agent` 过滤。

## 风险与后续

- Codex `thread_history_1.sqlite` 是 6.5GB，首次扫描要分页（每批 50 线程），避免阻塞主进程。
- `.zst` 的 10GB 只在 DB 缺线程时兜底解压，单文件上限 200MB，超过跳过并记录。
- ZCode 放在 P1：`~/.zcode/cli/rollout/model-io-*.jsonl` 每次模型调用带完整上下文，必须按 `turnId` 去重。
- Antigravity 本地无正文，P1 只做 JSON 导入；P2 再评估 `localhost:63388` 接口。
- 跨来源去重：Codex 的 `external_agent_session_imports.json` 可能导入过 Claude 会话，按首条用户消息 + 内容哈希去重。
