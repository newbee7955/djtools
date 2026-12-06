# 豆角 AI 知识库 — 阶段一（M0 技术验证 + M1 AI 服务层）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Complete M0 technical verification (`node:sqlite` + FTS5 + `Intl.Segmenter`, `@huggingface/transformers` in Electron `utilityProcess`, DeepSeek vision API parameters) and deliver M1 — the host-side `AiService` layer with encrypted API key storage, OpenAI-compatible chat/vision/embedding client, usage logging, trusted host IPC, and the「AI 服务」settings panel.

**Architecture:** All AI configuration, encrypted credentials, outbound HTTPS requests (via Electron `net.fetch` honoring `ProxyManager`), and usage records live strictly in the host main process (`apps/host/src/main/ai/`). Pure-TS modules (`shared/ai-service.ts`, `main/ai/openai-compat.ts`, `main/ai/ai-service-core.ts`) use dependency injection for storage, encryption, and `fetch`, so every unit test runs directly on Node 24 (`node --test`) without Electron. The Electron wrapper (`main/ai/ai-service.ts`) wires `safeStorage`, `net.fetch`, and `<userData>`, and exposes `host:ai-service:*` IPC gated by `isTrustedHostRequest` to the React settings UI (`AiServicePanel.tsx`).

**Tech Stack:** Electron 45.6.0, Node 24.11.1 LTS (`node:test`, `node:sqlite`, native TS stripping), TypeScript 5.7, React 18, Tailwind CSS 3, Vite 7, `electron-vite` 5.

**Roadmap Context (from `docs/superpowers/specs/2026-12-06-knowledge-base-design.md`):**
Because the full specification spans 7 milestones (M0–M6) and M0 determines runtime dependencies for M4–M6, implementation is split into sequential plans:
1. **Plan 1 (this file):** M0 技术验证 + M1 AI 服务层
2. **Plan 2 (next):** M2 收录基础 + M3 图片与文件收录
3. **Plan 3:** M4 `kb-worker` 索引与混合检索 + `knowledge-base` 搜索界面 + `markdown-editor` 打开意图
4. **Plan 4:** M5 新旧知识关系 + 多轮 RAG 问答 + 时间线视图
5. **Plan 5:** M6 MCP 工具 + 配置备份迁移 + 安全加固与打包

## Global Constraints

- Design spec: `docs/superpowers/specs/2026-12-06-knowledge-base-design.md` (commit `7d42ae3`).
- API Key is encrypted via Electron `safeStorage` (refusing Linux `basic_text` backend) and NEVER sent in plaintext to renderer or plugin processes; UI receives masked string (`sk-****1234`) plus `hasApiKey: boolean`.
- Outbound model requests are issued exclusively from host main process via `net.fetch` (which automatically honors `ProxyManager` on `session.defaultSession`).
- Base URL must use `https:`; `http:` is allowed ONLY for `localhost`, `127.0.0.1`, or `[::1]` (for local services like Ollama / LM Studio). Userinfo, query string, and hash in Base URL are rejected.
- Multimodal image content (`image_url`) is allowed ONLY inside `user` role messages, using `data:<mime>;base64,...` and `detail: 'original'` by default.
- Default model preset: DeepSeek-V4.1-Flash (`https://api.deepseek.com/v1`, model ID `deepseek-flash`, `supportsVision: true`). Image model is optional and falls back to the chat model when `visionProviderId` is `null` and the chat provider has `supportsVision === true`. Embedding defaults to local `bge-base-zh-v1.5` (`embeddingMode: 'local'`), with optional switch to a remote OpenAI-compatible provider.
- Usage logs record ONLY metadata (`timestamp`, `purpose`, `providerId`, `model`, `promptTokens`, `completionTokens`, `totalTokens`, `latencyMs`, `success`, `errorKind`) — NEVER prompts, responses, or API keys.
- All relative imports between pure-TS host/shared modules (`src/main/**`, `src/shared/**`) use explicit `.ts` extensions and `import type` for types so Node 24 native TS stripping works under `node --test`. Renderer files (`src/renderer/**`) use extensionless imports per `tsconfig.web.json`.
- Host settings IPC channels (`host:ai-service:*`) MUST enforce `isTrustedHostRequest(event, window.webContents, expectedUrl)` from `apps/host/src/main/mcp/host-request-guard.ts`.

---

## File Structure

| Action | Path | Responsibility |
| :--- | :--- | :--- |
| Create | `scripts/verify-kb-m0.mjs` | M0 verification probe (Node `node:sqlite` + FTS5 + `Intl.Segmenter`, Electron `utilityProcess` check, optional DeepSeek live probe) |
| Create | `docs/superpowers/plans/2026-12-06-kb-m0-verification.md` | Recorded M0 verification outputs and locked-in runtime decisions for Plans 2–5 |
| Create | `apps/host/tests/kb-m0-runtime.test.mjs` | Automated regression test confirming `node:sqlite` + FTS5 + `Intl.Segmenter('zh')` Chinese retrieval works in this runtime |
| Create | `apps/host/src/shared/ai-service.ts` | Shared types, presets, Base URL validation, API Key masking, provider normalization |
| Create | `apps/host/tests/ai-service-types.test.mjs` | Unit tests for URL validation, key masking, and provider input normalization |
| Create | `apps/host/src/main/ai/openai-compat.ts` | Pure-TS OpenAI-compatible HTTP client (chat, vision `image_url`, JSON mode, SSE streaming, embeddings, connection & vision tests, typed errors) |
| Create | `apps/host/tests/openai-compat.test.mjs` | Integration tests against local `node:http` mock server covering chat, vision, SSE split chunks, embeddings, errors, and timeouts |
| Create | `apps/host/src/main/ai/ai-service-core.ts` | Pure-TS `AiServiceCore`: encrypted config persistence, role resolution, provider CRUD, usage JSONL logging, backup export/import hooks |
| Create | `apps/host/src/main/ai/ai-service.ts` | Electron singleton wrapper wiring `safeStorage`, `net.fetch`, and `<userData>` paths to `AiServiceCore` |
| Create | `apps/host/tests/ai-service.test.mjs` | Unit tests for `AiServiceCore` (encryption, role fallback, usage log privacy, atomic save, backup roundtrip) |
| Create | `apps/host/src/main/ai/ai-settings-ipc-core.ts` | Pure-TS `createAiServiceIpcHandlers` wiring `host:ai-service:*` with `isTrustedHostRequest` guard (zero Electron imports) |
| Create | `apps/host/src/main/ai/ai-settings-ipc.ts` | Electron wrapper registering `host:ai-service:*` via `ipcMain.handle` |
| Create | `apps/host/tests/ai-settings-ipc.test.mjs` | Unit tests verifying host request guard and masked-key IPC contract |
| Modify | `apps/host/src/main/index.ts:15-17,118-123` | Register `registerAiServiceIpc(win)` on window creation |
| Modify | `apps/host/src/preload/index.ts:1-26` | Expose `aiServiceAPI` on `window.hostAPI` |
| Create | `apps/host/src/renderer/src/components/AiServicePanel.tsx` | 「AI 服务」settings panel (provider list, DeepSeek preset, test chat/vision buttons, role selectors, usage table) |
| Modify | `apps/host/src/renderer/src/App.tsx:1-6,2039-2043` | Mount `<AiServicePanel theme={currentTheme} />` in Application Settings |

---

### Task 1: M0 Technical Verification (`node:sqlite` + FTS5 + `Intl.Segmenter`, Electron `utilityProcess`, DeepSeek Probe)

**Files:**
- Create: `apps/host/tests/kb-m0-runtime.test.mjs`
- Create: `scripts/verify-kb-m0.mjs`
- Create: `docs/superpowers/plans/2026-12-06-kb-m0-verification.md`

**Interfaces:**
- Consumes: Node 24 built-in `node:sqlite`, `Intl.Segmenter`, Electron 45 binary (`apps/host/node_modules/.bin/electron` or root `npx electron`)
- Produces: Locked runtime verification findings in `docs/superpowers/plans/2026-12-06-kb-m0-verification.md` and passing `apps/host/tests/kb-m0-runtime.test.mjs`

- [ ] **Step 1: Write the failing M0 runtime test**

Create `apps/host/tests/kb-m0-runtime.test.mjs`:

```javascript
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'

function segmentZh(text) {
  const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })
  const tokens = []
  for (const seg of segmenter.segment(text)) {
    if (seg.isWordLike) tokens.push(seg.segment.toLowerCase())
  }
  return tokens.join(' ')
}

test('M0: node:sqlite supports FTS5 with Intl.Segmenter Chinese BM25 ranking', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`
      CREATE TABLE chunks (id INTEGER PRIMARY KEY, raw_text TEXT NOT NULL, segmented TEXT NOT NULL);
      CREATE VIRTUAL TABLE chunks_fts USING fts5(segmented, content='chunks', content_rowid='id', tokenize='unicode61');
    `)

    const docs = [
      'React 18 并发渲染与 Suspense 最佳实践指南',
      'Windows 11 右键菜单注册表 HKCU 配置说明',
      'DeepSeek 视觉模型图片输入与本地知识库索引设计'
    ]
    const insertChunk = db.prepare('INSERT INTO chunks (raw_text, segmented) VALUES (?, ?)')
    const insertFts = db.prepare('INSERT INTO chunks_fts (rowid, segmented) VALUES (?, ?)')

    for (const doc of docs) {
      const seg = segmentZh(doc)
      const info = insertChunk.run(doc, seg)
      insertFts.run(info.lastInsertRowid, seg)
    }

    const queryTokens = segmentZh('并发渲染 Suspense').split(' ').filter(Boolean).map((t) => `"${t}"`).join(' ')
    const rows = db
      .prepare(`
        SELECT c.id, c.raw_text, bm25(chunks_fts) AS rank
        FROM chunks_fts
        JOIN chunks c ON c.id = chunks_fts.rowid
        WHERE chunks_fts MATCH ?
        ORDER BY rank ASC
      `)
      .all(queryTokens)

    assert.equal(rows.length, 1)
    assert.match(rows[0].raw_text, /React 18/)

    const vec = new Int8Array(768)
    vec[0] = 127
    vec[767] = -128
    db.exec('CREATE TABLE vectors (chunk_id INTEGER PRIMARY KEY, scale REAL NOT NULL, data BLOB NOT NULL)')
    db.prepare('INSERT INTO vectors (chunk_id, scale, data) VALUES (?, ?, ?)').run(1, 0.0156, Buffer.from(vec.buffer))
    const stored = db.prepare('SELECT scale, data FROM vectors WHERE chunk_id = 1').get()
    assert.equal(stored.data.byteLength, 768)
    assert.equal(new Int8Array(stored.data.buffer, stored.data.byteOffset, 768)[0], 127)
    assert.equal(new Int8Array(stored.data.buffer, stored.data.byteOffset, 768)[767], -128)
  } finally {
    db.close()
  }
})
```

- [ ] **Step 2: Run the M0 Node runtime test**

Run: `node --test apps/host/tests/kb-m0-runtime.test.mjs`
Expected: PASS (confirming Node 24's built-in `node:sqlite` has FTS5 + BLOB + `Intl.Segmenter` working cleanly).

- [ ] **Step 3: Create the M0 Electron + utilityProcess + DeepSeek probe script**

Create `scripts/verify-kb-m0.mjs`:

```javascript
import { spawnSync } from 'node:child_process'
import { writeFileSync, rmSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const electronBin = resolve(
  'node_modules/.bin',
  process.platform === 'win32' ? 'electron.cmd' : 'electron'
)

const tempDir = mkdtempSync(join(tmpdir(), 'dj-kb-m0-'))
const mainScript = join(tempDir, 'main.mjs')
const workerScript = join(tempDir, 'worker.mjs')

writeFileSync(
  workerScript,
  `
import { DatabaseSync } from 'node:sqlite'
const db = new DatabaseSync(':memory:')
db.exec("CREATE VIRTUAL TABLE t USING fts5(body, tokenize='unicode61')")
db.prepare('INSERT INTO t(body) VALUES (?)').run('并发 渲染 知识库')
const rows = db.prepare('SELECT body FROM t WHERE t MATCH ?').all('"知识库"')
db.close()
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })
const words = [...segmenter.segment('豆角知识库支持本地向量检索')].filter(s => s.isWordLike).map(s => s.segment)
let ortLoaded = false
try {
  await import('onnxruntime-web')
  ortLoaded = true
} catch {
  ortLoaded = false
}
process.parentPort.postMessage({
  ok: rows.length === 1 && words.includes('知识库'),
  nodeVersion: process.versions.node,
  ftsRows: rows.length,
  words,
  ortLoaded
})
`,
  'utf8'
)

writeFileSync(
  mainScript,
  `
import { app, utilityProcess } from 'electron'
import { join } from 'node:path'

app.whenReady().then(() => {
  const child = utilityProcess.fork(${JSON.stringify(workerScript)})
  const timer = setTimeout(() => {
    console.error('M0_RESULT:' + JSON.stringify({ ok: false, error: 'worker-timeout' }))
    app.exit(1)
  }, 15000)
  child.on('message', (msg) => {
    clearTimeout(timer)
    console.log('M0_RESULT:' + JSON.stringify({ ...msg, electronVersion: process.versions.electron }))
    child.kill()
    app.exit(msg.ok ? 0 : 1)
  })
  child.on('exit', (code) => {
    if (code !== 0) {
      clearTimeout(timer)
      console.error('M0_RESULT:' + JSON.stringify({ ok: false, error: 'worker-exit-' + code }))
      app.exit(1)
    }
  })
})
`,
  'utf8'
)

try {
  const res = spawnSync(electronBin, [mainScript], {
    encoding: 'utf8',
    shell: process.platform === 'win32',
    timeout: 25000
  })
  console.log(res.stdout)
  if (res.stderr) console.error(res.stderr)
  if (res.status !== 0) {
    process.exitCode = res.status ?? 1
  }
} finally {
  rmSync(tempDir, { recursive: true, force: true })
}
```

- [ ] **Step 4: Run the Electron `utilityProcess` probe and record M0 conclusions**

Run: `node scripts/verify-kb-m0.mjs`
Expected: Output contains `M0_RESULT:{"ok":true,"nodeVersion":"24...","ftsRows":1,"words":[...],"ortLoaded":true,"electronVersion":"45.6.0"}` and exits with code 0.
(If `node:sqlite` fails inside Electron `utilityProcess`, record that `better-sqlite3` is required for Plan 3; if it passes, lock in `node:sqlite` — zero native C++ build dependencies!)

Write the exact measured results to `docs/superpowers/plans/2026-12-06-kb-m0-verification.md` covering all 4 M0 items:
1. SQLite driver decision (`node:sqlite` vs `better-sqlite3`, FTS5 verified in both Node 24 and Electron 45 `utilityProcess`)
2. `Intl.Segmenter('zh', { granularity: 'word' })` sample segmentation output & FTS5 BM25 result
3. `onnxruntime-web` / `@huggingface/transformers` utilityProcess loading check (note `@huggingface/transformers` will be installed in Plan 3 when building `kb-worker` embedder)
4. DeepSeek-V4.1-Flash vision API parameters (`baseUrl: https://api.deepseek.com/v1`, `model: deepseek-flash`, `content: [{ type: 'text', ... }, { type: 'image_url', image_url: { url: 'data:image/...;base64,...', detail: 'original' } }]`, `user` role only; user verifies with live API key via M1's「测试图片输入」button).

- [ ] **Step 5: Commit M0 verification artifacts**

```bash
git add apps/host/tests/kb-m0-runtime.test.mjs scripts/verify-kb-m0.mjs docs/superpowers/plans/2026-12-06-kb-m0-verification.md
git commit -m "test(kb): add M0 runtime verification for sqlite FTS5, segmenter, and Electron utilityProcess"
```

---

### Task 2: AI Service Shared Types, Presets, URL Validation & Key Masking

**Files:**
- Create: `apps/host/src/shared/ai-service.ts`
- Test: `apps/host/tests/ai-service-types.test.mjs`

**Interfaces:**
- Consumes: none (pure TypeScript shared contract)
- Produces:
  - Types: `AiProviderProfile`, `AiProviderInput`, `PublicAiProviderProfile`, `AiRoleAssignments`, `AiUsagePurpose`, `AiUsageRecord`, `AiUsageSummary`, `AiServiceStatus`, `AiTestResult`, `AiServiceHostAPI`
  - Constants: `AI_PROVIDER_PRESETS`, `DEFAULT_AI_TIMEOUT_MS` (`60_000`)
  - Functions: `validateAiBaseUrl(rawUrl: string): string`, `maskApiKey(apiKey: string): string`, `normalizeProviderInput(input: AiProviderInput, existing?: AiProviderProfile): { name: string; baseUrl: string; model: string; supportsVision: boolean; timeoutMs: number; apiKey: string; id: string }`

- [ ] **Step 1: Write the failing unit tests**

Create `apps/host/tests/ai-service-types.test.mjs`:

```javascript
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  validateAiBaseUrl,
  maskApiKey,
  normalizeProviderInput,
  AI_PROVIDER_PRESETS
} from '../src/shared/ai-service.ts'

test('validateAiBaseUrl accepts https and localhost http, strips trailing slash', () => {
  assert.equal(validateAiBaseUrl('https://api.deepseek.com/v1/'), 'https://api.deepseek.com/v1')
  assert.equal(validateAiBaseUrl('https://api.openai.com/v1'), 'https://api.openai.com/v1')
  assert.equal(validateAiBaseUrl('http://localhost:11434/v1/'), 'http://localhost:11434/v1')
  assert.equal(validateAiBaseUrl('http://127.0.0.1:1234/v1'), 'http://127.0.0.1:1234/v1')
  assert.equal(validateAiBaseUrl('http://[::1]:11434/v1'), 'http://[::1]:11434/v1')
})

test('validateAiBaseUrl rejects non-https remote hosts, credentials, query, and hash', () => {
  assert.throws(() => validateAiBaseUrl('http://api.deepseek.com/v1'), /HTTPS/)
  assert.throws(() => validateAiBaseUrl('http://192.168.1.5:11434/v1'), /HTTPS/)
  assert.throws(() => validateAiBaseUrl('ftp://api.deepseek.com/v1'), /HTTPS/)
  assert.throws(() => validateAiBaseUrl('https://user:pass@api.deepseek.com/v1'), /凭据|无效/)
  assert.throws(() => validateAiBaseUrl('https://api.deepseek.com/v1?a=1'), /参数|无效/)
  assert.throws(() => validateAiBaseUrl('https://api.deepseek.com/v1#frag'), /锚点|无效/)
  assert.throws(() => validateAiBaseUrl('not-a-url'), /无效/)
})

test('maskApiKey obscures secrets without leaking middle characters', () => {
  assert.equal(maskApiKey(''), '')
  assert.equal(maskApiKey('short'), '****')
  assert.equal(maskApiKey('sk-1234567890abcdef'), 'sk-1****cdef')
  assert.equal(maskApiKey('sk-1234567890abcdef').includes('567890'), false)
})

test('normalizeProviderInput validates fields and preserves existing key when blank on edit', () => {
  const existing = {
    id: 'p1',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-flash',
    supportsVision: true,
    timeoutMs: 60000,
    apiKey: 'sk-existing-secret-9999',
    createdAt: 1000,
    updatedAt: 1000
  }

  const updated = normalizeProviderInput(
    {
      id: 'p1',
      name: 'DeepSeek Flash',
      baseUrl: 'https://api.deepseek.com/v1/',
      model: 'deepseek-flash',
      supportsVision: true,
      timeoutMs: 45000
    },
    existing
  )
  assert.equal(updated.apiKey, 'sk-existing-secret-9999')
  assert.equal(updated.baseUrl, 'https://api.deepseek.com/v1')
  assert.equal(updated.timeoutMs, 45000)

  assert.throws(
    () =>
      normalizeProviderInput({
        name: 'New',
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-flash',
        supportsVision: true
      }),
    /API Key/
  )

  const localOllama = normalizeProviderInput({
    name: 'Ollama',
    baseUrl: 'http://localhost:11434/v1',
    model: 'qwen2.5:7b',
    supportsVision: false
  })
  assert.equal(localOllama.apiKey, '')
})

test('AI_PROVIDER_PRESETS includes DeepSeek-V4.1-Flash with vision enabled', () => {
  const ds = AI_PROVIDER_PRESETS.find((p) => p.id === 'deepseek-flash')
  assert.ok(ds)
  assert.equal(ds.baseUrl, 'https://api.deepseek.com/v1')
  assert.equal(ds.model, 'deepseek-flash')
  assert.equal(ds.supportsVision, true)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test apps/host/tests/ai-service-types.test.mjs`
Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `../src/shared/ai-service.ts`.

- [ ] **Step 3: Implement `apps/host/src/shared/ai-service.ts`**

Create `apps/host/src/shared/ai-service.ts`:

```typescript
export const DEFAULT_AI_TIMEOUT_MS = 60_000
export const MIN_AI_TIMEOUT_MS = 5_000
export const MAX_AI_TIMEOUT_MS = 300_000

export type AiEmbeddingMode = 'local' | 'remote'

export type AiUsagePurpose =
  | 'test-chat'
  | 'test-vision'
  | 'classify'
  | 'vision-ingest'
  | 'relation'
  | 'rewrite'
  | 'ask'
  | 'embedding'

export interface AiProviderProfile {
  id: string
  name: string
  baseUrl: string
  model: string
  apiKey: string
  supportsVision: boolean
  timeoutMs: number
  createdAt: number
  updatedAt: number
}

export type PublicAiProviderProfile = Omit<AiProviderProfile, 'apiKey'> & {
  hasApiKey: boolean
  maskedApiKey: string
}

export interface AiProviderInput {
  id?: string
  name: string
  baseUrl: string
  model: string
  apiKey?: string
  supportsVision: boolean
  timeoutMs?: number
}

export interface AiRoleAssignments {
  chatProviderId: string | null
  visionProviderId: string | null
  embeddingMode: AiEmbeddingMode
  remoteEmbeddingProviderId: string | null
}

export interface AiUsageRecord {
  id: string
  timestamp: number
  purpose: AiUsagePurpose
  providerId: string
  model: string
  promptTokens: number
  completionTokens: number
  totalTokens: number
  latencyMs: number
  success: boolean
  errorKind?: string
}

export interface AiUsageSummary {
  totalCalls: number
  successCalls: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

export interface AiServiceStatus {
  providers: PublicAiProviderProfile[]
  roles: AiRoleAssignments
  effectiveVisionProviderId: string | null
  recentUsage: AiUsageRecord[]
  usageSummary: AiUsageSummary
  encryptionAvailable: boolean
}

export interface AiTestResult {
  ok: boolean
  latencyMs: number
  model?: string
  replyPreview?: string
  error?: string
  errorKind?: string
}

export interface AiProviderPreset {
  id: string
  label: string
  name: string
  baseUrl: string
  model: string
  supportsVision: boolean
}

export const AI_PROVIDER_PRESETS: readonly AiProviderPreset[] = [
  {
    id: 'deepseek-flash',
    label: 'DeepSeek-V4.1-Flash（对话 + 视觉）',
    name: 'DeepSeek-V4.1-Flash',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-flash',
    supportsVision: true
  },
  {
    id: 'openai-gpt4o-mini',
    label: 'OpenAI GPT-4o mini（对话 + 视觉）',
    name: 'OpenAI GPT-4o mini',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    supportsVision: true
  },
  {
    id: 'ollama-local',
    label: 'Ollama 本地服务',
    name: 'Ollama 本地模型',
    baseUrl: 'http://localhost:11434/v1',
    model: 'qwen2.5:7b',
    supportsVision: false
  }
]

export interface AiServiceHostAPI {
  aiServiceStatus: () => Promise<AiServiceStatus>
  aiServiceSaveProvider: (input: AiProviderInput) => Promise<AiServiceStatus>
  aiServiceDeleteProvider: (providerId: string) => Promise<AiServiceStatus>
  aiServiceSetRoles: (roles: Partial<AiRoleAssignments>) => Promise<AiServiceStatus>
  aiServiceTestConnection: (providerId: string) => Promise<AiTestResult>
  aiServiceTestVision: (providerId: string) => Promise<AiTestResult>
  aiServiceClearUsage: () => Promise<AiServiceStatus>
}

export function isLocalhostUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase()
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1'
}

export function validateAiBaseUrl(rawUrl: string): string {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : ''
  if (!trimmed || trimmed.length > 2048) {
    throw new Error('Base URL 无效')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Base URL 格式无效')
  }
  if (parsed.username || parsed.password) {
    throw new Error('Base URL 不允许包含凭据')
  }
  if (parsed.search) {
    throw new Error('Base URL 不允许包含查询参数')
  }
  if (parsed.hash) {
    throw new Error('Base URL 不允许包含锚点')
  }
  if (parsed.protocol === 'https:') {
    // Allowed for all hosts
  } else if (parsed.protocol === 'http:' && isLocalhostUrl(parsed)) {
    // Allowed only for localhost / loopback
  } else {
    throw new Error('Base URL 必须使用 HTTPS（仅 localhost 允许 HTTP）')
  }
  return parsed.href.replace(/\/+$/, '')
}

export function maskApiKey(apiKey: string): string {
  if (!apiKey) return ''
  if (apiKey.length <= 8) return '****'
  return `${apiKey.slice(0, 4)}****${apiKey.slice(-4)}`
}

export function toPublicProvider(profile: AiProviderProfile): PublicAiProviderProfile {
  return {
    id: profile.id,
    name: profile.name,
    baseUrl: profile.baseUrl,
    model: profile.model,
    supportsVision: profile.supportsVision,
    timeoutMs: profile.timeoutMs,
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
    hasApiKey: profile.apiKey.length > 0,
    maskedApiKey: maskApiKey(profile.apiKey)
  }
}

export function normalizeProviderInput(
  input: AiProviderInput,
  existing?: AiProviderProfile,
  idGenerator: () => string = () => `ai-${Date.now().toString(36)}`
): {
  id: string
  name: string
  baseUrl: string
  model: string
  apiKey: string
  supportsVision: boolean
  timeoutMs: number
} {
  if (!input || typeof input !== 'object') {
    throw new Error('模型配置无效')
  }
  const id = existing?.id ?? (typeof input.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(input.id) ? input.id : idGenerator())
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (!name || name.length > 100) {
    throw new Error('配置名称不能为空且不超过 100 字')
  }
  const baseUrl = validateAiBaseUrl(input.baseUrl)
  const model = typeof input.model === 'string' ? input.model.trim() : ''
  if (!model || model.length > 160 || /[\r\n]/.test(model)) {
    throw new Error('模型 ID 无效')
  }
  const parsedUrl = new URL(baseUrl)
  const providedKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : ''
  if (/[\r\n]/.test(providedKey) || providedKey.length > 4096) {
    throw new Error('API Key 格式无效')
  }
  const apiKey = providedKey || existing?.apiKey || ''
  if (!apiKey && !isLocalhostUrl(parsedUrl)) {
    throw new Error('请填写 API Key')
  }
  const rawTimeout = input.timeoutMs ?? existing?.timeoutMs ?? DEFAULT_AI_TIMEOUT_MS
  const timeoutMs = Number.isFinite(rawTimeout)
    ? Math.min(MAX_AI_TIMEOUT_MS, Math.max(MIN_AI_TIMEOUT_MS, Math.round(rawTimeout)))
    : DEFAULT_AI_TIMEOUT_MS

  return {
    id,
    name,
    baseUrl,
    model,
    apiKey,
    supportsVision: Boolean(input.supportsVision),
    timeoutMs
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test apps/host/tests/ai-service-types.test.mjs`
Expected: PASS (4 tests passing).

- [ ] **Step 5: Commit**

```bash
git add apps/host/src/shared/ai-service.ts apps/host/tests/ai-service-types.test.mjs
git commit -m "feat(ai): add shared AI service types, URL validation, and key masking"
```

---

### Task 3: OpenAI-Compatible Client (`apps/host/src/main/ai/openai-compat.ts`)

**Files:**
- Create: `apps/host/src/main/ai/openai-compat.ts`
- Test: `apps/host/tests/openai-compat.test.mjs`

**Interfaces:**
- Consumes: `validateAiBaseUrl` from `../../shared/ai-service.ts`
- Produces:
  - `AiClientError` (`kind`, `status?`, `retryable`)
  - `AiEndpointConfig` (`baseUrl`, `apiKey`, `model`, `timeoutMs`)
  - `AiChatMessage` (text or multimodal content parts `{ type: 'text', text } | { type: 'image_url', image_url: { url, detail? } }`)
  - `AiChatRequest`, `AiTokenUsage`, `AiChatResult`, `AiEmbeddingResult`
  - `chatComplete(config, request, options?)`
  - `chatStream(config, request, onDelta, options?)`
  - `createEmbeddings(config, texts, options?)`
  - `testChatConnection(config, options?)`
  - `testVisionConnection(config, options?)`

- [ ] **Step 1: Write the failing unit tests against a local mock OpenAI HTTP server**

Create `apps/host/tests/openai-compat.test.mjs`:

```javascript
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import {
  chatComplete,
  chatStream,
  createEmbeddings,
  testChatConnection,
  testVisionConnection,
  AiClientError
} from '../src/main/ai/openai-compat.ts'

async function withMockServer(handler, fn) {
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const rawBody = Buffer.concat(chunks).toString('utf8')
    const body = rawBody ? JSON.parse(rawBody) : null
    await handler(req, res, body)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}/v1`
  try {
    await fn(baseUrl)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

test('chatComplete sends JSON mode, Authorization header, and parses usage', async () => {
  let received = null
  await withMockServer(
    (req, res, body) => {
      received = { url: req.url, auth: req.headers.authorization, body }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          model: 'deepseek-flash',
          choices: [{ message: { role: 'assistant', content: '{"ok":true}' } }],
          usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 }
        })
      )
    },
    async (baseUrl) => {
      const result = await chatComplete(
        { baseUrl, apiKey: 'sk-test-key', model: 'deepseek-flash', timeoutMs: 10000 },
        {
          messages: [{ role: 'user', content: 'hello' }],
          responseFormat: 'json_object',
          temperature: 0.2
        }
      )
      assert.equal(received.url, '/v1/chat/completions')
      assert.equal(received.auth, 'Bearer sk-test-key')
      assert.deepEqual(received.body.response_format, { type: 'json_object' })
      assert.equal(result.content, '{"ok":true}')
      assert.deepEqual(result.usage, { promptTokens: 12, completionTokens: 5, totalTokens: 17 })
    }
  )
})

test('chatComplete enforces image_url only inside user messages', async () => {
  await assert.rejects(
    chatComplete(
      { baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'sk-x', model: 'deepseek-flash', timeoutMs: 5000 },
      {
        messages: [
          {
            role: 'system',
            content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }]
          }
        ]
      }
    ),
    (err) => err instanceof AiClientError && err.kind === 'bad_request' && err.retryable === false
  )
})

test('chatStream parses split SSE frames and collects final usage', async () => {
  await withMockServer(
    (_req, res, body) => {
      assert.equal(body.stream, true)
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: {"choices":[{"delta":{"content":"你"}}]}\n\n')
      setTimeout(() => {
        res.write('data: {"choices":[{"delta":{"con')
        setTimeout(() => {
          res.write('tent":"好"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":8,"completion_tokens":2,"total_tokens":10}}\n\ndata: [DONE]\n\n')
          res.end()
        }, 10)
      }, 10)
    },
    async (baseUrl) => {
      const deltas = []
      const result = await chatStream(
        { baseUrl, apiKey: 'sk-stream', model: 'deepseek-flash', timeoutMs: 10000 },
        { messages: [{ role: 'user', content: 'hi' }] },
        (delta) => deltas.push(delta)
      )
      assert.deepEqual(deltas, ['你', '好'])
      assert.equal(result.content, '你好')
      assert.equal(result.usage.totalTokens, 10)
    }
  )
})

test('createEmbeddings returns ordered Float32Array vectors', async () => {
  await withMockServer(
    (_req, res, body) => {
      assert.deepEqual(body.input, ['a', 'b'])
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          data: [
            { index: 1, embedding: [0.3, 0.4] },
            { index: 0, embedding: [0.1, 0.2] }
          ],
          usage: { prompt_tokens: 4, total_tokens: 4 }
        })
      )
    },
    async (baseUrl) => {
      const res = await createEmbeddings(
        { baseUrl, apiKey: 'sk-emb', model: 'text-embedding-3-small', timeoutMs: 10000 },
        ['a', 'b']
      )
      assert.equal(res.vectors.length, 2)
      assert.ok(Math.abs(res.vectors[0][0] - 0.1) < 1e-6)
      assert.ok(Math.abs(res.vectors[1][1] - 0.4) < 1e-6)
      assert.equal(res.usage.promptTokens, 4)
    }
  )
})

test('HTTP errors map to typed AiClientError without leaking API key', async () => {
  await withMockServer(
    (req, res) => {
      const code = req.url.includes('429') ? 429 : 401
      res.writeHead(code, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'bad auth sk-secret-do-not-leak' } }))
    },
    async (baseUrl) => {
      await assert.rejects(
        chatComplete(
          { baseUrl, apiKey: 'sk-secret-do-not-leak', model: 'deepseek-flash', timeoutMs: 5000 },
          { messages: [{ role: 'user', content: 'hi' }] }
        ),
        (err) => {
          assert.ok(err instanceof AiClientError)
          assert.equal(err.kind, 'auth')
          assert.equal(err.retryable, false)
          assert.equal(err.message.includes('sk-secret-do-not-leak'), false)
          return true
        }
      )

      await assert.rejects(
        chatComplete(
          { baseUrl: `${baseUrl}/429`, apiKey: 'sk-secret', model: 'deepseek-flash', timeoutMs: 5000 },
          { messages: [{ role: 'user', content: 'hi' }] }
        ),
        (err) => err instanceof AiClientError && err.kind === 'rate_limit' && err.retryable === true
      )
    }
  )
})

test('testChatConnection and testVisionConnection verify text and image_url requests', async () => {
  const seen = []
  await withMockServer(
    (_req, res, body) => {
      seen.push(body)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          model: body.model,
          choices: [{ message: { role: 'assistant', content: 'OK' } }],
          usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 }
        })
      )
    },
    async (baseUrl) => {
      const cfg = { baseUrl, apiKey: 'sk-test', model: 'deepseek-flash', timeoutMs: 10000 }
      const chatRes = await testChatConnection(cfg)
      assert.equal(chatRes.ok, true)
      assert.equal(chatRes.replyPreview, 'OK')

      const visionRes = await testVisionConnection(cfg)
      assert.equal(visionRes.ok, true)
      const imagePart = seen[1].messages[0].content.find((p) => p.type === 'image_url')
      assert.ok(imagePart)
      assert.match(imagePart.image_url.url, /^data:image\/png;base64,/)
      assert.equal(imagePart.image_url.detail, 'original')
    }
  )
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test apps/host/tests/openai-compat.test.mjs`
Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `../src/main/ai/openai-compat.ts`.

- [ ] **Step 3: Implement `apps/host/src/main/ai/openai-compat.ts`**

Create `apps/host/src/main/ai/openai-compat.ts`:

```typescript
import { validateAiBaseUrl, type AiTestResult } from '../../shared/ai-service.ts'

export type AiErrorKind =
  | 'auth'
  | 'rate_limit'
  | 'server'
  | 'timeout'
  | 'network'
  | 'bad_request'
  | 'invalid_response'

export class AiClientError extends Error {
  public readonly kind: AiErrorKind
  public readonly status?: number
  public readonly retryable: boolean

  constructor(kind: AiErrorKind, message: string, options?: { status?: number; retryable?: boolean }) {
    super(message)
    this.name = 'AiClientError'
    this.kind = kind
    this.status = options?.status
    this.retryable = options?.retryable ?? (kind === 'rate_limit' || kind === 'server' || kind === 'timeout' || kind === 'network')
  }
}

export interface AiEndpointConfig {
  baseUrl: string
  apiKey: string
  model: string
  timeoutMs: number
}

export type AiMessageContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: 'original' | 'low' | 'auto' } }

export interface AiChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string | AiMessageContentPart[]
}

export interface AiChatRequest {
  messages: AiChatMessage[]
  temperature?: number
  maxTokens?: number
  responseFormat?: 'text' | 'json_object'
}

export interface AiTokenUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

export interface AiChatResult {
  content: string
  model: string
  usage: AiTokenUsage
}

export interface AiEmbeddingResult {
  vectors: Float32Array[]
  model: string
  usage: AiTokenUsage
}

export interface AiRequestOptions {
  signal?: AbortSignal
  fetchImpl?: typeof fetch
}

// Valid 1x1 red PNG for testing multimodal image_url support
const TEST_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

function scrubSecret(text: string, secret: string): string {
  if (!secret) return text
  return text.split(secret).join('[REDACTED]')
}

function assertValidMessages(messages: AiChatMessage[]): void {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new AiClientError('bad_request', '消息列表不能为空', { retryable: false })
  }
  for (const msg of messages) {
    if (Array.isArray(msg.content)) {
      const hasImage = msg.content.some((part) => part.type === 'image_url')
      if (hasImage && msg.role !== 'user') {
        throw new AiClientError('bad_request', '图片内容只能放在 user 消息中', { retryable: false })
      }
    }
  }
}

function buildHeaders(apiKey: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json'
  }
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`
  }
  return headers
}

function parseUsage(raw: any): AiTokenUsage {
  const promptTokens = Number(raw?.prompt_tokens ?? 0) || 0
  const completionTokens = Number(raw?.completion_tokens ?? 0) || 0
  const totalTokens = Number(raw?.total_tokens ?? promptTokens + completionTokens) || 0
  return { promptTokens, completionTokens, totalTokens }
}

function combineSignals(timeoutMs: number, external?: AbortSignal): { signal: AbortSignal; cleanup: () => void; isTimeout: () => boolean } {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error('timeout'))
  }, timeoutMs)

  const onExternalAbort = () => controller.abort(external?.reason)
  if (external) {
    if (external.aborted) {
      clearTimeout(timer)
      controller.abort(external.reason)
    } else {
      external.addEventListener('abort', onExternalAbort, { once: true })
    }
  }

  return {
    signal: controller.signal,
    isTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer)
      external?.removeEventListener('abort', onExternalAbort)
    }
  }
}

async function mapHttpError(res: Response, apiKey: string): Promise<AiClientError> {
  let detail = `HTTP ${res.status}`
  try {
    const text = await res.text()
    try {
      const parsed = JSON.parse(text)
      const msg = parsed?.error?.message || parsed?.message
      if (typeof msg === 'string' && msg.trim()) {
        detail = `${detail}: ${msg.trim().slice(0, 300)}`
      }
    } catch {
      if (text.trim()) detail = `${detail}: ${text.trim().slice(0, 300)}`
    }
  } catch {
    // Ignore body read failure
  }
  const safeDetail = scrubSecret(detail, apiKey)
  if (res.status === 401 || res.status === 403) {
    return new AiClientError('auth', `鉴权失败，请检查 API Key（${safeDetail}）`, { status: res.status, retryable: false })
  }
  if (res.status === 429) {
    return new AiClientError('rate_limit', `请求过于频繁或触发限流（${safeDetail}）`, { status: res.status, retryable: true })
  }
  if (res.status >= 500) {
    return new AiClientError('server', `模型服务暂不可用（${safeDetail}）`, { status: res.status, retryable: true })
  }
  return new AiClientError('bad_request', `请求参数被拒绝（${safeDetail}）`, { status: res.status, retryable: false })
}

async function sendRequest(
  config: AiEndpointConfig,
  path: string,
  body: Record<string, unknown>,
  options?: AiRequestOptions
): Promise<Response> {
  const baseUrl = validateAiBaseUrl(config.baseUrl)
  const fetchFn = options?.fetchImpl ?? globalThis.fetch
  const { signal, cleanup, isTimeout } = combineSignals(config.timeoutMs, options?.signal)
  try {
    const res = await fetchFn(`${baseUrl}${path}`, {
      method: 'POST',
      headers: buildHeaders(config.apiKey),
      body: JSON.stringify(body),
      signal
    })
    if (!res.ok) {
      throw await mapHttpError(res, config.apiKey)
    }
    return res
  } catch (err: any) {
    if (err instanceof AiClientError) throw err
    if (isTimeout()) {
      throw new AiClientError('timeout', `请求超时（>${Math.round(config.timeoutMs / 1000)}秒）`, { retryable: true })
    }
    if (options?.signal?.aborted) {
      throw new AiClientError('network', '请求已取消', { retryable: false })
    }
    const msg = scrubSecret(String(err?.message || '网络请求失败'), config.apiKey)
    throw new AiClientError('network', `网络连接失败：${msg}`, { retryable: true })
  } finally {
    cleanup()
  }
}

export async function chatComplete(
  config: AiEndpointConfig,
  request: AiChatRequest,
  options?: AiRequestOptions
): Promise<AiChatResult> {
  assertValidMessages(request.messages)
  const payload: Record<string, unknown> = {
    model: config.model,
    messages: request.messages,
    stream: false
  }
  if (typeof request.temperature === 'number') payload.temperature = request.temperature
  if (typeof request.maxTokens === 'number') payload.max_tokens = request.maxTokens
  if (request.responseFormat === 'json_object') {
    payload.response_format = { type: 'json_object' }
  }

  const res = await sendRequest(config, '/chat/completions', payload, options)
  let json: any
  try {
    json = await res.json()
  } catch {
    throw new AiClientError('invalid_response', '模型返回的 JSON 无法解析', { retryable: false })
  }
  const content = json?.choices?.[0]?.message?.content
  if (typeof content !== 'string') {
    throw new AiClientError('invalid_response', '模型返回缺少消息内容', { retryable: false })
  }
  return {
    content,
    model: typeof json?.model === 'string' ? json.model : config.model,
    usage: parseUsage(json?.usage)
  }
}

export async function chatStream(
  config: AiEndpointConfig,
  request: AiChatRequest,
  onDelta: (delta: string) => void,
  options?: AiRequestOptions
): Promise<AiChatResult> {
  assertValidMessages(request.messages)
  const payload: Record<string, unknown> = {
    model: config.model,
    messages: request.messages,
    stream: true,
    stream_options: { include_usage: true }
  }
  if (typeof request.temperature === 'number') payload.temperature = request.temperature
  if (typeof request.maxTokens === 'number') payload.max_tokens = request.maxTokens
  if (request.responseFormat === 'json_object') {
    payload.response_format = { type: 'json_object' }
  }

  const res = await sendRequest(config, '/chat/completions', payload, options)
  if (!res.body) {
    throw new AiClientError('invalid_response', '模型未返回流式响应体', { retryable: false })
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let fullContent = ''
  let model = config.model
  let usage: AiTokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 }

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ''

      for (const rawLine of lines) {
        const line = rawLine.trim()
        if (!line.startsWith('data:')) continue
        const data = line.slice(5).trim()
        if (!data || data === '[DONE]') continue
        let chunk: any
        try {
          chunk = JSON.parse(data)
        } catch {
          throw new AiClientError('invalid_response', '流式响应包含非法 JSON', { retryable: false })
        }
        if (typeof chunk?.model === 'string') model = chunk.model
        if (chunk?.usage) usage = parseUsage(chunk.usage)
        const delta = chunk?.choices?.[0]?.delta?.content
        if (typeof delta === 'string' && delta.length > 0) {
          fullContent += delta
          onDelta(delta)
        }
      }
    }
  } finally {
    reader.releaseLock()
  }

  return { content: fullContent, model, usage }
}

export async function createEmbeddings(
  config: AiEndpointConfig,
  texts: string[],
  options?: AiRequestOptions
): Promise<AiEmbeddingResult> {
  if (!Array.isArray(texts) || texts.length === 0) {
    return { vectors: [], model: config.model, usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } }
  }
  const res = await sendRequest(
    config,
    '/embeddings',
    {
      model: config.model,
      input: texts
    },
    options
  )
  let json: any
  try {
    json = await res.json()
  } catch {
    throw new AiClientError('invalid_response', 'Embedding 响应无法解析', { retryable: false })
  }
  if (!Array.isArray(json?.data) || json.data.length !== texts.length) {
    throw new AiClientError('invalid_response', 'Embedding 向量数量与输入不匹配', { retryable: false })
  }
  const sorted = [...json.data].sort((a, b) => Number(a.index) - Number(b.index))
  const vectors = sorted.map((item) => {
    if (!Array.isArray(item?.embedding) || item.embedding.length === 0) {
      throw new AiClientError('invalid_response', 'Embedding 向量格式无效', { retryable: false })
    }
    return Float32Array.from(item.embedding)
  })
  return {
    vectors,
    model: typeof json?.model === 'string' ? json.model : config.model,
    usage: parseUsage(json?.usage)
  }
}

export async function testChatConnection(
  config: AiEndpointConfig,
  options?: AiRequestOptions
): Promise<AiTestResult> {
  const start = Date.now()
  try {
    const res = await chatComplete(
      config,
      {
        messages: [{ role: 'user', content: '请只回复 OK' }],
        maxTokens: 16,
        temperature: 0
      },
      options
    )
    return {
      ok: true,
      latencyMs: Date.now() - start,
      model: res.model,
      replyPreview: res.content.trim().slice(0, 60)
    }
  } catch (err: any) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      error: err?.message || '连接测试失败',
      errorKind: err instanceof AiClientError ? err.kind : 'network'
    }
  }
}

export async function testVisionConnection(
  config: AiEndpointConfig,
  options?: AiRequestOptions
): Promise<AiTestResult> {
  const start = Date.now()
  try {
    const res = await chatComplete(
      config,
      {
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: '这是一张纯色测试图片，请用一句话说出它的颜色。' },
              {
                type: 'image_url',
                image_url: {
                  url: TEST_PNG_DATA_URL,
                  detail: 'original'
                }
              }
            ]
          }
        ],
        maxTokens: 32,
        temperature: 0
      },
      options
    )
    return {
      ok: true,
      latencyMs: Date.now() - start,
      model: res.model,
      replyPreview: res.content.trim().slice(0, 80)
    }
  } catch (err: any) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      error: err?.message || '图片输入测试失败',
      errorKind: err instanceof AiClientError ? err.kind : 'network'
    }
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test apps/host/tests/openai-compat.test.mjs`
Expected: PASS (6 tests passing).

- [ ] **Step 5: Commit**

```bash
git add apps/host/src/main/ai/openai-compat.ts apps/host/tests/openai-compat.test.mjs
git commit -m "feat(ai): implement OpenAI-compatible client with vision, SSE streaming, and embeddings"
```

---

### Task 4: Host `AiServiceCore` & Electron `AiService` Singleton

**Files:**
- Create: `apps/host/src/main/ai/ai-service-core.ts`
- Create: `apps/host/src/main/ai/ai-service.ts`
- Test: `apps/host/tests/ai-service.test.mjs`

**Interfaces:**
- Consumes: `../../shared/ai-service.ts`, `./openai-compat.ts`
- Produces:
  - `AiServiceCore` (pure-TS class with injected `configPath`, `usageLogPath`, `encrypt`, `decrypt`, `isEncryptionAvailable`, `fetchImpl`)
  - `AiService.getInstance()` (Electron singleton using `safeStorage`, `net.fetch`, `<userData>/ai-service-config.json`, `<userData>/ai-usage.jsonl`)
  - Key methods on `AiServiceCore`:
    - `init(): Promise<void>`
    - `getStatus(): Promise<AiServiceStatus>`
    - `saveProvider(input: AiProviderInput): Promise<AiServiceStatus>`
    - `deleteProvider(providerId: string): Promise<AiServiceStatus>`
    - `setRoleAssignments(roles: Partial<AiRoleAssignments>): Promise<AiServiceStatus>`
    - `resolveChatProvider(): AiProviderProfile | null`
    - `resolveVisionProvider(): AiProviderProfile | null`
    - `resolveRemoteEmbeddingProvider(): AiProviderProfile | null`
    - `chat(purpose: AiUsagePurpose, request: AiChatRequest, options?: { providerId?: string; signal?: AbortSignal }): Promise<AiChatResult>`
    - `chatStream(purpose: AiUsagePurpose, request: AiChatRequest, onDelta: (delta: string) => void, options?: { providerId?: string; signal?: AbortSignal }): Promise<AiChatResult>`
    - `embed(texts: string[], options?: { signal?: AbortSignal }): Promise<AiEmbeddingResult>`
    - `testConnection(providerId: string): Promise<AiTestResult>`
    - `testVision(providerId: string): Promise<AiTestResult>`
    - `clearUsage(): Promise<AiServiceStatus>`
    - `exportForBackup(): { providers: AiProviderProfile[]; roles: AiRoleAssignments }`
    - `importFromBackup(data: { providers: AiProviderProfile[]; roles: AiRoleAssignments }, mode: 'merge' | 'overwrite'): Promise<void>`

- [ ] **Step 1: Write the failing unit tests**

Create `apps/host/tests/ai-service.test.mjs`:

```javascript
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AiServiceCore } from '../src/main/ai/ai-service-core.ts'

function createHarness(fetchImpl) {
  const dir = mkdtempSync(join(tmpdir(), 'dj-ai-service-'))
  const configPath = join(dir, 'ai-service-config.json')
  const usageLogPath = join(dir, 'ai-usage.jsonl')
  const service = new AiServiceCore({
    configPath,
    usageLogPath,
    isEncryptionAvailable: () => true,
    encrypt: (plain) => `ENC:${Buffer.from(plain, 'utf8').toString('base64')}`,
    decrypt: (cipher) => {
      if (!cipher.startsWith('ENC:')) throw new Error('corrupt')
      return Buffer.from(cipher.slice(4), 'base64').toString('utf8')
    },
    fetchImpl
  })
  return {
    dir,
    configPath,
    usageLogPath,
    service,
    cleanup: () => rmSync(dir, { recursive: true, force: true })
  }
}

test('AiServiceCore encrypts API keys on disk and masks them in status', async () => {
  const h = createHarness()
  try {
    await h.service.init()
    const status = await h.service.saveProvider({
      name: 'DeepSeek-V4.1-Flash',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-flash',
      apiKey: 'sk-super-secret-1234',
      supportsVision: true
    })

    assert.equal(status.providers.length, 1)
    assert.equal(status.providers[0].hasApiKey, true)
    assert.equal(status.providers[0].maskedApiKey, 'sk-s****1234')
    assert.equal(JSON.stringify(status).includes('sk-super-secret-1234'), false)

    // Auto-assigned as chat provider because it is the first provider; vision falls back to chat
    assert.equal(status.roles.chatProviderId, status.providers[0].id)
    assert.equal(status.roles.visionProviderId, null)
    assert.equal(status.effectiveVisionProviderId, status.providers[0].id)

    // Disk file never stores raw API key
    const rawDisk = readFileSync(h.configPath, 'utf8')
    assert.equal(rawDisk.includes('sk-super-secret-1234'), false)
    assert.equal(rawDisk.includes('ENC:'), true)

    // Reloading into a fresh instance restores decrypted key internally
    const reloaded = new AiServiceCore({
      configPath: h.configPath,
      usageLogPath: h.usageLogPath,
      isEncryptionAvailable: () => true,
      encrypt: (p) => `ENC:${Buffer.from(p, 'utf8').toString('base64')}`,
      decrypt: (c) => Buffer.from(c.slice(4), 'base64').toString('utf8')
    })
    await reloaded.init()
    assert.equal(reloaded.resolveChatProvider()?.apiKey, 'sk-super-secret-1234')
    assert.equal(reloaded.resolveVisionProvider()?.id, status.providers[0].id)
  } finally {
    h.cleanup()
  }
})

test('resolveVisionProvider returns null if chat model has supportsVision=false and no vision override', async () => {
  const h = createHarness()
  try {
    await h.service.init()
    await h.service.saveProvider({
      name: 'TextOnly',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      apiKey: 'sk-textonly-9999',
      supportsVision: false
    })
    assert.equal(h.service.resolveVisionProvider(), null)
    const status = await h.service.getStatus()
    assert.equal(status.effectiveVisionProviderId, null)
  } finally {
    h.cleanup()
  }
})

test('chat records token usage metadata without logging prompt or response text', async () => {
  const mockFetch = async () =>
    new Response(
      JSON.stringify({
        model: 'deepseek-flash',
        choices: [{ message: { role: 'assistant', content: 'SECRET_ANSWER_BODY' } }],
        usage: { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125 }
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )
  const h = createHarness(mockFetch)
  try {
    await h.service.init()
    await h.service.saveProvider({
      name: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-flash',
      apiKey: 'sk-1234567890',
      supportsVision: true
    })
    const res = await h.service.chat('classify', {
      messages: [{ role: 'user', content: 'SECRET_PROMPT_BODY' }]
    })
    assert.equal(res.content, 'SECRET_ANSWER_BODY')

    const status = await h.service.getStatus()
    assert.equal(status.recentUsage.length, 1)
    assert.equal(status.recentUsage[0].purpose, 'classify')
    assert.equal(status.recentUsage[0].totalTokens, 125)
    assert.equal(status.usageSummary.totalTokens, 125)

    const logText = readFileSync(h.usageLogPath, 'utf8')
    assert.equal(logText.includes('SECRET_PROMPT_BODY'), false)
    assert.equal(logText.includes('SECRET_ANSWER_BODY'), false)
    assert.equal(logText.includes('sk-1234567890'), false)
  } finally {
    h.cleanup()
  }
})

test('exportForBackup and importFromBackup re-encrypts keys cleanly on new machine', async () => {
  const src = createHarness()
  const dst = createHarness()
  try {
    await src.service.init()
    await src.service.saveProvider({
      name: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-flash',
      apiKey: 'sk-migrate-key-8888',
      supportsVision: true
    })
    const exported = src.service.exportForBackup()
    assert.equal(exported.providers[0].apiKey, 'sk-migrate-key-8888')

    await dst.service.init()
    await dst.service.importFromBackup(exported, 'overwrite')
    assert.equal(dst.service.resolveChatProvider()?.apiKey, 'sk-migrate-key-8888')
    const dstDisk = readFileSync(dst.configPath, 'utf8')
    assert.equal(dstDisk.includes('sk-migrate-key-8888'), false)
  } finally {
    src.cleanup()
    dst.cleanup()
  }
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test apps/host/tests/ai-service.test.mjs`
Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `../src/main/ai/ai-service-core.ts`.

- [ ] **Step 3: Implement `apps/host/src/main/ai/ai-service-core.ts` and `apps/host/src/main/ai/ai-service.ts`**

Create `apps/host/src/main/ai/ai-service-core.ts`:

```typescript
import { appendFile, mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  normalizeProviderInput,
  toPublicProvider,
  type AiProviderInput,
  type AiProviderProfile,
  type AiRoleAssignments,
  type AiServiceStatus,
  type AiTestResult,
  type AiUsagePurpose,
  type AiUsageRecord,
  type AiUsageSummary
} from '../../shared/ai-service.ts'
import {
  AiClientError,
  chatComplete,
  chatStream,
  createEmbeddings,
  testChatConnection,
  testVisionConnection,
  type AiChatRequest,
  type AiChatResult,
  type AiEmbeddingResult
} from './openai-compat.ts'

interface PersistedProvider {
  id: string
  name: string
  baseUrl: string
  model: string
  encryptedApiKey: string
  supportsVision: boolean
  timeoutMs: number
  createdAt: number
  updatedAt: number
}

interface PersistedConfig {
  version: 1
  providers: PersistedProvider[]
  roles: AiRoleAssignments
}

export interface AiServiceDeps {
  configPath: string
  usageLogPath: string
  isEncryptionAvailable: () => boolean
  encrypt: (plain: string) => string
  decrypt: (cipher: string) => string
  fetchImpl?: typeof fetch
}

const DEFAULT_ROLES: AiRoleAssignments = {
  chatProviderId: null,
  visionProviderId: null,
  embeddingMode: 'local',
  remoteEmbeddingProviderId: null
}

const MAX_RECENT_USAGE = 200

export class AiServiceCore {
  private readonly deps: AiServiceDeps
  private providers: AiProviderProfile[] = []
  private roles: AiRoleAssignments = { ...DEFAULT_ROLES }
  private usageRecords: AiUsageRecord[] = []
  private initialized = false
  private writeQueue: Promise<unknown> = Promise.resolve()

  constructor(deps: AiServiceDeps) {
    this.deps = deps
  }

  public async init(): Promise<void> {
    if (this.initialized) return
    await this.loadConfig()
    await this.loadUsage()
    this.initialized = true
  }

  private async loadConfig(): Promise<void> {
    try {
      const raw = await readFile(this.deps.configPath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<PersistedConfig>
      if (parsed?.version !== 1 || !Array.isArray(parsed.providers)) return
      const loaded: AiProviderProfile[] = []
      for (const item of parsed.providers) {
        try {
          const apiKey = item.encryptedApiKey ? this.deps.decrypt(item.encryptedApiKey) : ''
          const normalized = normalizeProviderInput({
            id: item.id,
            name: item.name,
            baseUrl: item.baseUrl,
            model: item.model,
            apiKey,
            supportsVision: Boolean(item.supportsVision),
            timeoutMs: item.timeoutMs
          })
          loaded.push({
            ...normalized,
            createdAt: Number(item.createdAt) || Date.now(),
            updatedAt: Number(item.updatedAt) || Date.now()
          })
        } catch {
          // Skip unreadable entry rather than breaking all providers
        }
      }
      this.providers = loaded
      this.roles = {
        ...DEFAULT_ROLES,
        ...(parsed.roles ?? {})
      }
      this.sanitizeRoles()
    } catch (err: any) {
      if (err?.code !== 'ENOENT') {
        this.providers = []
        this.roles = { ...DEFAULT_ROLES }
      }
    }
  }

  private async loadUsage(): Promise<void> {
    try {
      const raw = await readFile(this.deps.usageLogPath, 'utf8')
      const lines = raw.split(/\r?\n/).filter(Boolean)
      const records: AiUsageRecord[] = []
      for (const line of lines.slice(-MAX_RECENT_USAGE)) {
        try {
          records.push(JSON.parse(line) as AiUsageRecord)
        } catch {
          // Ignore malformed line
        }
      }
      this.usageRecords = records
    } catch {
      this.usageRecords = []
    }
  }

  private sanitizeRoles(): void {
    const ids = new Set(this.providers.map((p) => p.id))
    if (this.roles.chatProviderId && !ids.has(this.roles.chatProviderId)) {
      this.roles.chatProviderId = this.providers[0]?.id ?? null
    }
    if (!this.roles.chatProviderId && this.providers.length > 0) {
      this.roles.chatProviderId = this.providers[0].id
    }
    if (this.roles.visionProviderId && !ids.has(this.roles.visionProviderId)) {
      this.roles.visionProviderId = null
    }
    if (this.roles.remoteEmbeddingProviderId && !ids.has(this.roles.remoteEmbeddingProviderId)) {
      this.roles.remoteEmbeddingProviderId = null
    }
    if (this.roles.embeddingMode !== 'local' && this.roles.embeddingMode !== 'remote') {
      this.roles.embeddingMode = 'local'
    }
  }

  private async persistConfig(): Promise<void> {
    const persisted: PersistedConfig = {
      version: 1,
      providers: this.providers.map((p) => ({
        id: p.id,
        name: p.name,
        baseUrl: p.baseUrl,
        model: p.model,
        encryptedApiKey: p.apiKey ? this.deps.encrypt(p.apiKey) : '',
        supportsVision: p.supportsVision,
        timeoutMs: p.timeoutMs,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt
      })),
      roles: { ...this.roles }
    }
    await mkdir(dirname(this.deps.configPath), { recursive: true })
    const tempPath = `${this.deps.configPath}.${randomUUID()}.tmp`
    const handle = await open(tempPath, 'wx', 0o600)
    try {
      await handle.writeFile(JSON.stringify(persisted, null, 2), 'utf8')
      await handle.sync()
      await handle.close()
      await rename(tempPath, this.deps.configPath)
    } finally {
      await handle.close().catch(() => {})
      await unlink(tempPath).catch(() => {})
    }
  }

  private serializeWrite<T>(task: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(task, task)
    this.writeQueue = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  private computeUsageSummary(): AiUsageSummary {
    const summary: AiUsageSummary = {
      totalCalls: this.usageRecords.length,
      successCalls: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0
    }
    for (const r of this.usageRecords) {
      if (r.success) summary.successCalls += 1
      summary.promptTokens += r.promptTokens
      summary.completionTokens += r.completionTokens
      summary.totalTokens += r.totalTokens
    }
    return summary
  }

  private async recordUsage(record: AiUsageRecord): Promise<void> {
    this.usageRecords.push(record)
    if (this.usageRecords.length > MAX_RECENT_USAGE) {
      this.usageRecords = this.usageRecords.slice(-MAX_RECENT_USAGE)
    }
    try {
      await mkdir(dirname(this.deps.usageLogPath), { recursive: true })
      await appendFile(this.deps.usageLogPath, `${JSON.stringify(record)}\n`, 'utf8')
    } catch {
      // Usage logging failure must not fail AI requests
    }
  }

  public resolveChatProvider(): AiProviderProfile | null {
    if (!this.roles.chatProviderId) return null
    return this.providers.find((p) => p.id === this.roles.chatProviderId) ?? null
  }

  public resolveVisionProvider(): AiProviderProfile | null {
    if (this.roles.visionProviderId) {
      const explicit = this.providers.find((p) => p.id === this.roles.visionProviderId)
      return explicit && explicit.supportsVision ? explicit : null
    }
    const chat = this.resolveChatProvider()
    return chat && chat.supportsVision ? chat : null
  }

  public resolveRemoteEmbeddingProvider(): AiProviderProfile | null {
    if (this.roles.embeddingMode !== 'remote' || !this.roles.remoteEmbeddingProviderId) return null
    return this.providers.find((p) => p.id === this.roles.remoteEmbeddingProviderId) ?? null
  }

  public async getStatus(): Promise<AiServiceStatus> {
    return {
      providers: this.providers.map(toPublicProvider),
      roles: { ...this.roles },
      effectiveVisionProviderId: this.resolveVisionProvider()?.id ?? null,
      recentUsage: [...this.usageRecords].reverse(),
      usageSummary: this.computeUsageSummary(),
      encryptionAvailable: this.deps.isEncryptionAvailable()
    }
  }

  public async saveProvider(input: AiProviderInput): Promise<AiServiceStatus> {
    return this.serializeWrite(async () => {
      if (!this.deps.isEncryptionAvailable()) {
        throw new Error('系统安全加密存储不可用，无法保存 API Key')
      }
      const existing = input.id ? this.providers.find((p) => p.id === input.id) : undefined
      const normalized = normalizeProviderInput(input, existing, () => `ai-${randomUUID().slice(0, 8)}`)
      const now = Date.now()
      const profile: AiProviderProfile = {
        ...normalized,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now
      }
      if (existing) {
        this.providers = this.providers.map((p) => (p.id === profile.id ? profile : p))
      } else {
        this.providers = [...this.providers, profile]
        if (!this.roles.chatProviderId) {
          this.roles.chatProviderId = profile.id
        }
      }
      this.sanitizeRoles()
      await this.persistConfig()
      return this.getStatus()
    })
  }

  public async deleteProvider(providerId: string): Promise<AiServiceStatus> {
    return this.serializeWrite(async () => {
      this.providers = this.providers.filter((p) => p.id !== providerId)
      this.sanitizeRoles()
      await this.persistConfig()
      return this.getStatus()
    })
  }

  public async setRoleAssignments(roles: Partial<AiRoleAssignments>): Promise<AiServiceStatus> {
    return this.serializeWrite(async () => {
      this.roles = {
        ...this.roles,
        ...roles
      }
      this.sanitizeRoles()
      await this.persistConfig()
      return this.getStatus()
    })
  }

  public async clearUsage(): Promise<AiServiceStatus> {
    return this.serializeWrite(async () => {
      this.usageRecords = []
      await mkdir(dirname(this.deps.usageLogPath), { recursive: true })
      await writeFile(this.deps.usageLogPath, '', 'utf8')
      return this.getStatus()
    })
  }

  private getProviderOrThrow(providerId?: string, purpose?: AiUsagePurpose): AiProviderProfile {
    const provider = providerId
      ? this.providers.find((p) => p.id === providerId) ?? null
      : purpose === 'vision-ingest'
        ? this.resolveVisionProvider()
        : this.resolveChatProvider()
    if (!provider) {
      throw new AiClientError('bad_request', '请先在应用设置 → AI 服务中配置模型', { retryable: false })
    }
    return provider
  }

  public async chat(
    purpose: AiUsagePurpose,
    request: AiChatRequest,
    options?: { providerId?: string; signal?: AbortSignal }
  ): Promise<AiChatResult> {
    const provider = this.getProviderOrThrow(options?.providerId, purpose)
    const start = Date.now()
    try {
      const result = await chatComplete(provider, request, {
        signal: options?.signal,
        fetchImpl: this.deps.fetchImpl
      })
      await this.recordUsage({
        id: randomUUID(),
        timestamp: Date.now(),
        purpose,
        providerId: provider.id,
        model: result.model,
        promptTokens: result.usage.promptTokens,
        completionTokens: result.usage.completionTokens,
        totalTokens: result.usage.totalTokens,
        latencyMs: Date.now() - start,
        success: true
      })
      return result
    } catch (err: any) {
      await this.recordUsage({
        id: randomUUID(),
        timestamp: Date.now(),
        purpose,
        providerId: provider.id,
        model: provider.model,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        latencyMs: Date.now() - start,
        success: false,
        errorKind: err instanceof AiClientError ? err.kind : 'network'
      })
      throw err
    }
  }

  public async chatStream(
    purpose: AiUsagePurpose,
    request: AiChatRequest,
    onDelta: (delta: string) => void,
    options?: { providerId?: string; signal?: AbortSignal }
  ): Promise<AiChatResult> {
    const provider = this.getProviderOrThrow(options?.providerId, purpose)
    const start = Date.now()
    try {
      const result = await chatStream(provider, request, onDelta, {
        signal: options?.signal,
        fetchImpl: this.deps.fetchImpl
      })
      await this.recordUsage({
        id: randomUUID(),
        timestamp: Date.now(),
        purpose,
        providerId: provider.id,
        model: result.model,
        promptTokens: result.usage.promptTokens,
        completionTokens: result.usage.completionTokens,
        totalTokens: result.usage.totalTokens,
        latencyMs: Date.now() - start,
        success: true
      })
      return result
    } catch (err: any) {
      await this.recordUsage({
        id: randomUUID(),
        timestamp: Date.now(),
        purpose,
        providerId: provider.id,
        model: provider.model,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        latencyMs: Date.now() - start,
        success: false,
        errorKind: err instanceof AiClientError ? err.kind : 'network'
      })
      throw err
    }
  }

  public async embed(texts: string[], options?: { signal?: AbortSignal }): Promise<AiEmbeddingResult> {
    const provider = this.resolveRemoteEmbeddingProvider()
    if (!provider) {
      throw new AiClientError('bad_request', '未配置云端 Embedding 模型', { retryable: false })
    }
    const start = Date.now()
    try {
      const result = await createEmbeddings(provider, texts, {
        signal: options?.signal,
        fetchImpl: this.deps.fetchImpl
      })
      await this.recordUsage({
        id: randomUUID(),
        timestamp: Date.now(),
        purpose: 'embedding',
        providerId: provider.id,
        model: result.model,
        promptTokens: result.usage.promptTokens,
        completionTokens: 0,
        totalTokens: result.usage.totalTokens,
        latencyMs: Date.now() - start,
        success: true
      })
      return result
    } catch (err: any) {
      await this.recordUsage({
        id: randomUUID(),
        timestamp: Date.now(),
        purpose: 'embedding',
        providerId: provider.id,
        model: provider.model,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        latencyMs: Date.now() - start,
        success: false,
        errorKind: err instanceof AiClientError ? err.kind : 'network'
      })
      throw err
    }
  }

  public async testConnection(providerId: string): Promise<AiTestResult> {
    const provider = this.providers.find((p) => p.id === providerId)
    if (!provider) return { ok: false, latencyMs: 0, error: '未找到该模型配置', errorKind: 'bad_request' }
    const result = await testChatConnection(provider, { fetchImpl: this.deps.fetchImpl })
    await this.recordUsage({
      id: randomUUID(),
      timestamp: Date.now(),
      purpose: 'test-chat',
      providerId: provider.id,
      model: result.model ?? provider.model,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      latencyMs: result.latencyMs,
      success: result.ok,
      errorKind: result.errorKind
    })
    return result
  }

  public async testVision(providerId: string): Promise<AiTestResult> {
    const provider = this.providers.find((p) => p.id === providerId)
    if (!provider) return { ok: false, latencyMs: 0, error: '未找到该模型配置', errorKind: 'bad_request' }
    const result = await testVisionConnection(provider, { fetchImpl: this.deps.fetchImpl })
    await this.recordUsage({
      id: randomUUID(),
      timestamp: Date.now(),
      purpose: 'test-vision',
      providerId: provider.id,
      model: result.model ?? provider.model,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      latencyMs: result.latencyMs,
      success: result.ok,
      errorKind: result.errorKind
    })
    return result
  }

  public exportForBackup(): { providers: AiProviderProfile[]; roles: AiRoleAssignments } {
    return {
      providers: this.providers.map((p) => ({ ...p })),
      roles: { ...this.roles }
    }
  }

  public async importFromBackup(
    data: { providers: AiProviderProfile[]; roles: AiRoleAssignments },
    mode: 'merge' | 'overwrite'
  ): Promise<void> {
    return this.serializeWrite(async () => {
      if (!this.deps.isEncryptionAvailable()) {
        throw new Error('系统安全加密存储不可用，无法导入 AI 配置')
      }
      const incoming = (data.providers ?? []).map((p) => {
        const normalized = normalizeProviderInput(p)
        return {
          ...normalized,
          createdAt: Number(p.createdAt) || Date.now(),
          updatedAt: Number(p.updatedAt) || Date.now()
        }
      })
      if (mode === 'overwrite') {
        this.providers = incoming
        this.roles = { ...DEFAULT_ROLES, ...(data.roles ?? {}) }
      } else {
        const byId = new Map(this.providers.map((p) => [p.id, p]))
        for (const item of incoming) {
          byId.set(item.id, item)
        }
        this.providers = [...byId.values()]
        if (!this.roles.chatProviderId && data.roles?.chatProviderId) {
          this.roles.chatProviderId = data.roles.chatProviderId
        }
      }
      this.sanitizeRoles()
      await this.persistConfig()
    })
  }
}
```

Create `apps/host/src/main/ai/ai-service.ts`:

```typescript
import { app, net, safeStorage } from 'electron'
import { join } from 'node:path'
import { AiServiceCore } from './ai-service-core.ts'

function isEncryptionAvailable(): boolean {
  if (!safeStorage.isEncryptionAvailable()) return false
  if (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text') {
    return false
  }
  return true
}

export class AiService {
  private static instance: AiServiceCore | null = null
  private static initPromise: Promise<void> | null = null

  public static getInstance(): AiServiceCore {
    if (!AiService.instance) {
      const userData = app.getPath('userData')
      AiService.instance = new AiServiceCore({
        configPath: join(userData, 'ai-service-config.json'),
        usageLogPath: join(userData, 'ai-usage.jsonl'),
        isEncryptionAvailable,
        encrypt: (plain) => {
          if (!isEncryptionAvailable()) throw new Error('安全凭据存储不可用')
          return safeStorage.encryptString(plain).toString('base64')
        },
        decrypt: (cipher) => {
          if (!isEncryptionAvailable()) throw new Error('安全凭据存储不可用')
          if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cipher)) throw new Error('密文格式无效')
          return safeStorage.decryptString(Buffer.from(cipher, 'base64'))
        },
        fetchImpl: (input, init) => net.fetch(input as any, init as any)
      })
    }
    return AiService.instance
  }

  public static async ready(): Promise<AiServiceCore> {
    const core = AiService.getInstance()
    if (!AiService.initPromise) {
      AiService.initPromise = core.init()
    }
    await AiService.initPromise
    return core
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test apps/host/tests/ai-service.test.mjs`
Expected: PASS (4 tests passing).

- [ ] **Step 5: Commit**

```bash
git add apps/host/src/main/ai/ai-service-core.ts apps/host/src/main/ai/ai-service.ts apps/host/tests/ai-service.test.mjs
git commit -m "feat(ai): implement AiServiceCore encrypted storage, role resolution, and usage logging"
```

---

### Task 5: Trusted Host IPC, Preload Bridge, and「AI 服务」Settings Panel

**Files:**
- Create: `apps/host/src/main/ai/ai-settings-ipc-core.ts`
- Create: `apps/host/src/main/ai/ai-settings-ipc.ts`
- Test: `apps/host/tests/ai-settings-ipc.test.mjs`
- Modify: `apps/host/src/main/index.ts:15-17,118-123`
- Modify: `apps/host/src/preload/index.ts:1-26`
- Create: `apps/host/src/renderer/src/components/AiServicePanel.tsx`
- Modify: `apps/host/src/renderer/src/App.tsx:1-6,2039-2043`

**Interfaces:**
- Consumes: `AiService` from `./ai-service.ts`, `isTrustedHostRequest` from `../mcp/host-request-guard.ts`, `AiServiceHostAPI` from `../../shared/ai-service.ts`
- Produces:
  - `createAiServiceIpcHandlers(deps)` in `ai-settings-ipc-core.ts`
  - `registerAiServiceIpc(mainWindow: BrowserWindow): void` in `ai-settings-ipc.ts`
  - `window.hostAPI.aiServiceStatus / aiServiceSaveProvider / aiServiceDeleteProvider / aiServiceSetRoles / aiServiceTestConnection / aiServiceTestVision / aiServiceClearUsage`
  - React component `<AiServicePanel theme={currentTheme} />`

- [ ] **Step 1: Write the failing IPC guard test**

Create `apps/host/tests/ai-settings-ipc.test.mjs`:

```javascript
import test from 'node:test'
import assert from 'node:assert/strict'
import { createAiServiceIpcHandlers } from '../src/main/ai/ai-settings-ipc-core.ts'

test('AI settings IPC handlers deny untrusted senders and forward trusted calls', async () => {
  const registered = new Map()
  const mainFrame = { url: 'file:///app/renderer/index.html' }
  const trustedSender = { id: 1, mainFrame }
  let savedInput = null

  createAiServiceIpcHandlers({
    register: (channel, handler) => registered.set(channel, handler),
    getWindow: () => ({ isDestroyed: () => false, webContents: trustedSender }),
    expectedUrl: 'file:///app/renderer/index.html',
    getService: async () => ({
      getStatus: async () => ({ providers: [], roles: { chatProviderId: null, visionProviderId: null, embeddingMode: 'local', remoteEmbeddingProviderId: null }, effectiveVisionProviderId: null, recentUsage: [], usageSummary: { totalCalls: 0, successCalls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 }, encryptionAvailable: true }),
      saveProvider: async (input) => {
        savedInput = input
        return { providers: [{ id: 'p1', hasApiKey: true, maskedApiKey: 'sk-1****9999' }] }
      },
      deleteProvider: async () => ({ providers: [] }),
      setRoleAssignments: async () => ({ providers: [] }),
      testConnection: async () => ({ ok: true, latencyMs: 12 }),
      testVision: async () => ({ ok: true, latencyMs: 25 }),
      clearUsage: async () => ({ providers: [] })
    })
  })

  assert.equal(registered.has('host:ai-service:status'), true)
  assert.equal(registered.has('host:ai-service:save-provider'), true)
  assert.equal(registered.has('host:ai-service:test-vision'), true)

  // Plugin / untrusted sender must be rejected
  await assert.rejects(
    registered.get('host:ai-service:status')({ sender: { id: 99, mainFrame }, senderFrame: mainFrame }),
    /Host request denied/
  )

  // Trusted host main frame succeeds
  const res = await registered.get('host:ai-service:save-provider')(
    { sender: trustedSender, senderFrame: mainFrame },
    { name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', apiKey: 'sk-123456789999', supportsVision: true }
  )
  assert.equal(savedInput.model, 'deepseek-flash')
  assert.equal(res.providers[0].maskedApiKey, 'sk-1****9999')
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test apps/host/tests/ai-settings-ipc.test.mjs`
Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `../src/main/ai/ai-settings-ipc-core.ts`.

- [ ] **Step 3: Create `apps/host/src/main/ai/ai-settings-ipc-core.ts` and `apps/host/src/main/ai/ai-settings-ipc.ts`**

Create `apps/host/src/main/ai/ai-settings-ipc-core.ts`:

```typescript
import { isTrustedHostRequest } from '../mcp/host-request-guard.ts'
import type { AiProviderInput, AiRoleAssignments } from '../../shared/ai-service.ts'

export type HandlerRegistry = (channel: string, listener: (event: any, ...args: any[]) => Promise<unknown>) => void

export interface AiIpcWiringDeps {
  register: HandlerRegistry
  getWindow: () => { isDestroyed: () => boolean; webContents: any } | undefined
  expectedUrl: string
  getService: () => Promise<any>
}

export function createAiServiceIpcHandlers(deps: AiIpcWiringDeps): void {
  const handle = (suffix: string, action: (service: any, ...args: any[]) => Promise<unknown>) => {
    deps.register(`host:ai-service:${suffix}`, async (event: any, ...args: any[]) => {
      const win = deps.getWindow()
      if (!win || win.isDestroyed() || !isTrustedHostRequest(event, win.webContents, deps.expectedUrl)) {
        throw new Error('Host request denied')
      }
      const service = await deps.getService()
      return action(service, ...args)
    })
  }

  handle('status', (s) => s.getStatus())
  handle('save-provider', (s, input: AiProviderInput) => s.saveProvider(input))
  handle('delete-provider', (s, providerId: string) => s.deleteProvider(providerId))
  handle('set-roles', (s, roles: Partial<AiRoleAssignments>) => s.setRoleAssignments(roles))
  handle('test-connection', (s, providerId: string) => s.testConnection(providerId))
  handle('test-vision', (s, providerId: string) => s.testVision(providerId))
  handle('clear-usage', (s) => s.clearUsage())
}
```

Create `apps/host/src/main/ai/ai-settings-ipc.ts`:

```typescript
import { ipcMain, type BrowserWindow } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { is } from '@electron-toolkit/utils'
import { AiService } from './ai-service.ts'
import { createAiServiceIpcHandlers } from './ai-settings-ipc-core.ts'

let currentWindow: BrowserWindow | undefined
let registered = false

export function registerAiServiceIpc(mainWindow: BrowserWindow): void {
  currentWindow = mainWindow
  if (registered) return
  registered = true
  const expectedUrl =
    is.dev && process.env.ELECTRON_RENDERER_URL
      ? new URL(process.env.ELECTRON_RENDERER_URL).href
      : pathToFileURL(join(__dirname, '../renderer/index.html')).href

  createAiServiceIpcHandlers({
    register: (channel, listener) => ipcMain.handle(channel, listener),
    getWindow: () => currentWindow,
    expectedUrl,
    getService: () => AiService.ready()
  })
}
```

- [ ] **Step 4: Run `ai-settings-ipc.test.mjs` to verify it passes**

Run: `node --test apps/host/tests/ai-settings-ipc.test.mjs`
Expected: PASS.

- [ ] **Step 5: Wire `registerAiServiceIpc` in `apps/host/src/main/index.ts` and `aiServiceAPI` in `apps/host/src/preload/index.ts`**

In `apps/host/src/main/index.ts`:
- Import `registerAiServiceIpc` alongside `registerAiToolsIpc`:
```typescript
import { registerAiServiceIpc } from './ai/ai-settings-ipc'
```
- Call `registerAiServiceIpc(win)` immediately after `registerAiToolsIpc(win)` inside `createWindow`.

In `apps/host/src/preload/index.ts`:
- Import `type { AiServiceHostAPI } from '../shared/ai-service'`
- Define and spread `aiServiceAPI` into `hostAPI`:
```typescript
const aiServiceAPI: AiServiceHostAPI = {
  aiServiceStatus: () => ipcRenderer.invoke('host:ai-service:status'),
  aiServiceSaveProvider: (input) => ipcRenderer.invoke('host:ai-service:save-provider', input),
  aiServiceDeleteProvider: (providerId) => ipcRenderer.invoke('host:ai-service:delete-provider', providerId),
  aiServiceSetRoles: (roles) => ipcRenderer.invoke('host:ai-service:set-roles', roles),
  aiServiceTestConnection: (providerId) => ipcRenderer.invoke('host:ai-service:test-connection', providerId),
  aiServiceTestVision: (providerId) => ipcRenderer.invoke('host:ai-service:test-vision', providerId),
  aiServiceClearUsage: () => ipcRenderer.invoke('host:ai-service:clear-usage')
}
```

- [ ] **Step 6: Create `apps/host/src/renderer/src/components/AiServicePanel.tsx` and mount in `App.tsx`**

Create `apps/host/src/renderer/src/components/AiServicePanel.tsx`:

```tsx
import React, { useEffect, useState } from 'react'
import type { ThemeConfig } from '../App'
import {
  AI_PROVIDER_PRESETS,
  DEFAULT_AI_TIMEOUT_MS,
  type AiProviderInput,
  type AiServiceStatus,
  type AiTestResult,
  type PublicAiProviderProfile
} from '../../../shared/ai-service'

const PURPOSE_LABELS: Record<string, string> = {
  'test-chat': '连接测试',
  'test-vision': '图片测试',
  classify: '归类总结',
  'vision-ingest': '图片收录',
  relation: '关系判断',
  rewrite: '问题改写',
  ask: '知识库问答',
  embedding: '向量计算'
}

export default function AiServicePanel({ theme }: { theme: ThemeConfig }): JSX.Element {
  const [status, setStatus] = useState<AiServiceStatus | null>(null)
  const [editing, setEditing] = useState<AiProviderInput | null>(null)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [testResults, setTestResults] = useState<Record<string, AiTestResult>>({})
  const api = window.hostAPI!

  const refresh = async (): Promise<void> => {
    try {
      const next = await api.aiServiceStatus()
      setStatus(next)
    } catch (err: any) {
      setError(err?.message || '无法加载 AI 服务配置')
    }
  }

  useEffect(() => {
    void refresh()
  }, [])

  const startCreate = (presetId?: string): void => {
    const preset = AI_PROVIDER_PRESETS.find((p) => p.id === presetId)
    setError('')
    setNotice('')
    setEditing({
      name: preset?.name ?? '',
      baseUrl: preset?.baseUrl ?? 'https://api.deepseek.com/v1',
      model: preset?.model ?? 'deepseek-flash',
      apiKey: '',
      supportsVision: preset?.supportsVision ?? true,
      timeoutMs: DEFAULT_AI_TIMEOUT_MS
    })
  }

  const startEdit = (provider: PublicAiProviderProfile): void => {
    setError('')
    setNotice('')
    setEditing({
      id: provider.id,
      name: provider.name,
      baseUrl: provider.baseUrl,
      model: provider.model,
      apiKey: '',
      supportsVision: provider.supportsVision,
      timeoutMs: provider.timeoutMs
    })
  }

  const handleSave = async (): Promise<void> => {
    if (!editing) return
    setBusy('save')
    setError('')
    setNotice('')
    try {
      const next = await api.aiServiceSaveProvider(editing)
      setStatus(next)
      setEditing(null)
      setNotice('AI 模型配置已安全加密保存')
    } catch (err: any) {
      setError(err?.message || '保存失败')
    } finally {
      setBusy('')
    }
  }

  const handleDelete = async (id: string): Promise<void> => {
    setBusy(`delete:${id}`)
    setError('')
    try {
      const next = await api.aiServiceDeleteProvider(id)
      setStatus(next)
    } catch (err: any) {
      setError(err?.message || '删除失败')
    } finally {
      setBusy('')
    }
  }

  const handleRoleChange = async (patch: Partial<AiServiceStatus['roles']>): Promise<void> => {
    setBusy('roles')
    setError('')
    try {
      const next = await api.aiServiceSetRoles(patch)
      setStatus(next)
    } catch (err: any) {
      setError(err?.message || '更新角色分配失败')
    } finally {
      setBusy('')
    }
  }

  const runTest = async (id: string, kind: 'chat' | 'vision'): Promise<void> => {
    setBusy(`${kind}:${id}`)
    setError('')
    try {
      const res = kind === 'chat' ? await api.aiServiceTestConnection(id) : await api.aiServiceTestVision(id)
      setTestResults((prev) => ({ ...prev, [`${kind}:${id}`]: res }))
      await refresh()
    } catch (err: any) {
      setError(err?.message || '测试调用失败')
    } finally {
      setBusy('')
    }
  }

  const handleClearUsage = async (): Promise<void> => {
    setBusy('clear-usage')
    try {
      const next = await api.aiServiceClearUsage()
      setStatus(next)
    } finally {
      setBusy('')
    }
  }

  const visionProviders = (status?.providers ?? []).filter((p) => p.supportsVision)

  return (
    <div className={`p-5 rounded-xl border space-y-5 ${theme.cardBg} ${theme.border}`}>
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className={`text-sm font-medium ${theme.textPrimary}`}>AI 服务（大模型与向量配置）</div>
          <div className={`text-xs ${theme.textMuted} mt-0.5`}>
            统一管理 OpenAI 兼容接口（如 DeepSeek-V4.1-Flash、OpenAI、Ollama）。API Key 由系统加密保存在本机，不暴露给插件。
          </div>
        </div>
        <button
          type="button"
          onClick={() => startCreate('deepseek-flash')}
          className="px-3 py-1.5 text-xs rounded-lg bg-emerald-500 text-white hover:bg-emerald-600 transition-colors shrink-0"
        >
          + 添加模型
        </button>
      </div>

      {status && !status.encryptionAvailable && (
        <div className="text-xs px-3 py-2 rounded-lg bg-amber-500/10 text-amber-500 border border-amber-500/30">
          当前操作系统安全加密存储不可用，无法保存 API Key。
        </div>
      )}

      {error && (
        <div className="text-xs px-3 py-2 rounded-lg bg-rose-500/10 text-rose-500 border border-rose-500/30">
          {error}
        </div>
      )}
      {notice && (
        <div className="text-xs px-3 py-2 rounded-lg bg-emerald-500/10 text-emerald-500 border border-emerald-500/30">
          {notice}
        </div>
      )}

      {/* 模型配置表单 */}
      {editing && (
        <div className={`p-4 rounded-lg border space-y-3 ${theme.border}`}>
          <div className="flex items-center justify-between">
            <div className={`text-xs font-medium ${theme.textPrimary}`}>
              {editing.id ? '编辑模型配置' : '新增模型配置'}
            </div>
            {!editing.id && (
              <div className="flex flex-wrap gap-1.5">
                {AI_PROVIDER_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() =>
                      setEditing((prev) =>
                        prev
                          ? {
                              ...prev,
                              name: preset.name,
                              baseUrl: preset.baseUrl,
                              model: preset.model,
                              supportsVision: preset.supportsVision
                            }
                          : prev
                      )
                    }
                    className={`text-[11px] px-2 py-0.5 rounded border ${theme.border} ${theme.textMuted} hover:text-emerald-500`}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1">
              <span className={`text-xs ${theme.textMuted}`}>名称</span>
              <input
                value={editing.name}
                onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                placeholder="例如 DeepSeek-V4.1-Flash"
                className={`w-full px-2.5 py-1.5 text-xs rounded border bg-transparent ${theme.border} ${theme.textPrimary}`}
              />
            </label>
            <label className="space-y-1">
              <span className={`text-xs ${theme.textMuted}`}>模型 ID</span>
              <input
                value={editing.model}
                onChange={(e) => setEditing({ ...editing, model: e.target.value })}
                placeholder="deepseek-flash"
                className={`w-full px-2.5 py-1.5 text-xs rounded border bg-transparent font-mono ${theme.border} ${theme.textPrimary}`}
              />
            </label>
            <label className="col-span-2 space-y-1">
              <span className={`text-xs ${theme.textMuted}`}>Base URL（须 HTTPS，仅 localhost 允许 HTTP）</span>
              <input
                value={editing.baseUrl}
                onChange={(e) => setEditing({ ...editing, baseUrl: e.target.value })}
                placeholder="https://api.deepseek.com/v1"
                className={`w-full px-2.5 py-1.5 text-xs rounded border bg-transparent font-mono ${theme.border} ${theme.textPrimary}`}
              />
            </label>
            <label className="space-y-1">
              <span className={`text-xs ${theme.textMuted}`}>
                API Key{editing.id ? '（留空保持原有密钥）' : ''}
              </span>
              <input
                type="password"
                value={editing.apiKey ?? ''}
                onChange={(e) => setEditing({ ...editing, apiKey: e.target.value })}
                placeholder={editing.id ? '••••••••（留空不修改）' : 'sk-...'}
                className={`w-full px-2.5 py-1.5 text-xs rounded border bg-transparent font-mono ${theme.border} ${theme.textPrimary}`}
              />
            </label>
            <label className="space-y-1">
              <span className={`text-xs ${theme.textMuted}`}>超时（毫秒）</span>
              <input
                type="number"
                min={5000}
                max={300000}
                step={1000}
                value={editing.timeoutMs ?? DEFAULT_AI_TIMEOUT_MS}
                onChange={(e) => setEditing({ ...editing, timeoutMs: Number(e.target.value) })}
                className={`w-full px-2.5 py-1.5 text-xs rounded border bg-transparent font-mono ${theme.border} ${theme.textPrimary}`}
              />
            </label>
          </div>

          <label className="flex items-center gap-2 text-xs">
            <input
              type="checkbox"
              checked={editing.supportsVision}
              onChange={(e) => setEditing({ ...editing, supportsVision: e.target.checked })}
            />
            <span className={theme.textPrimary}>支持图片输入（视觉理解，截图与图片将直接发给此模型）</span>
          </label>

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setEditing(null)}
              className={`px-3 py-1.5 text-xs rounded border ${theme.border} ${theme.textMuted}`}
            >
              取消
            </button>
            <button
              type="button"
              disabled={busy === 'save'}
              onClick={() => void handleSave()}
              className="px-3 py-1.5 text-xs rounded bg-emerald-500 text-white hover:bg-emerald-600 disabled:opacity-50"
            >
              {busy === 'save' ? '保存中…' : '保存'}
            </button>
          </div>
        </div>
      )}

      {/* 已配置模型列表 */}
      <div className="space-y-2">
        {(status?.providers ?? []).length === 0 ? (
          <div className={`text-xs py-4 text-center rounded-lg border border-dashed ${theme.border} ${theme.textMuted}`}>
            暂未配置 AI 模型。点击右上角「+ 添加模型」可一键载入 DeepSeek-V4.1-Flash 预设。
          </div>
        ) : (
          (status?.providers ?? []).map((p) => {
            const chatTest = testResults[`chat:${p.id}`]
            const visionTest = testResults[`vision:${p.id}`]
            return (
              <div key={p.id} className={`p-3 rounded-lg border space-y-2 ${theme.border}`}>
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className={`text-xs font-medium flex items-center gap-2 ${theme.textPrimary}`}>
                      <span className="truncate">{p.name}</span>
                      <span className="font-mono text-[11px] px-1.5 py-0.5 rounded bg-slate-500/10">{p.model}</span>
                      {p.supportsVision && (
                        <span className="text-[11px] px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-500">支持图片</span>
                      )}
                    </div>
                    <div className={`text-[11px] font-mono truncate ${theme.textMuted}`}>
                      {p.baseUrl} · Key: {p.hasApiKey ? p.maskedApiKey : '无（本地服务）'}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      disabled={!!busy}
                      onClick={() => void runTest(p.id, 'chat')}
                      className={`px-2 py-1 text-[11px] rounded border ${theme.border} ${theme.textPrimary}`}
                    >
                      {busy === `chat:${p.id}` ? '测试中…' : '测试连接'}
                    </button>
                    {p.supportsVision && (
                      <button
                        type="button"
                        disabled={!!busy}
                        onClick={() => void runTest(p.id, 'vision')}
                        className={`px-2 py-1 text-[11px] rounded border ${theme.border} ${theme.textPrimary}`}
                      >
                        {busy === `vision:${p.id}` ? '测试中…' : '测试图片输入'}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => startEdit(p)}
                      className={`px-2 py-1 text-[11px] rounded border ${theme.border} ${theme.textMuted}`}
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDelete(p.id)}
                      className="px-2 py-1 text-[11px] rounded border border-rose-500/30 text-rose-500"
                    >
                      删除
                    </button>
                  </div>
                </div>
                {chatTest && (
                  <div className={`text-[11px] ${chatTest.ok ? 'text-emerald-500' : 'text-rose-500'}`}>
                    连接测试：{chatTest.ok ? `成功（${chatTest.latencyMs}ms，回复：${chatTest.replyPreview}）` : chatTest.error}
                  </div>
                )}
                {visionTest && (
                  <div className={`text-[11px] ${visionTest.ok ? 'text-emerald-500' : 'text-rose-500'}`}>
                    图片输入测试：{visionTest.ok ? `成功（${visionTest.latencyMs}ms，回复：${visionTest.replyPreview}）` : visionTest.error}
                  </div>
                )}
              </div>
            )
          })
        )}
      </div>

      {/* 用途分配 */}
      {status && (
        <div className={`pt-4 border-t grid grid-cols-1 md:grid-cols-3 gap-3 ${theme.border}`}>
          <label className="space-y-1">
            <span className={`text-xs ${theme.textMuted}`}>对话模型（归类 / 总结 / 问答）</span>
            <select
              value={status.roles.chatProviderId ?? ''}
              onChange={(e) => void handleRoleChange({ chatProviderId: e.target.value || null })}
              className={`w-full px-2 py-1.5 text-xs rounded border bg-transparent ${theme.border} ${theme.textPrimary}`}
            >
              <option value="">未选择</option>
              {status.providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.model})
                </option>
              ))}
            </select>
          </label>

          <label className="space-y-1">
            <span className={`text-xs ${theme.textMuted}`}>图片模型（留空沿用对话模型）</span>
            <select
              value={status.roles.visionProviderId ?? ''}
              onChange={(e) => void handleRoleChange({ visionProviderId: e.target.value || null })}
              className={`w-full px-2 py-1.5 text-xs rounded border bg-transparent ${theme.border} ${theme.textPrimary}`}
            >
              <option value="">跟随对话模型</option>
              {visionProviders.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.model})
                </option>
              ))}
            </select>
          </label>

          <label className="space-y-1">
            <span className={`text-xs ${theme.textMuted}`}>向量（Embedding）模式</span>
            <select
              value={status.roles.embeddingMode}
              onChange={(e) =>
                void handleRoleChange({ embeddingMode: e.target.value as 'local' | 'remote' })
              }
              className={`w-full px-2 py-1.5 text-xs rounded border bg-transparent ${theme.border} ${theme.textPrimary}`}
            >
              <option value="local">本地 bge-base-zh-v1.5（推荐，离线免费）</option>
              <option value="remote">云端 OpenAI 兼容 /embeddings</option>
            </select>
          </label>

          {status.roles.embeddingMode === 'remote' && (
            <label className="md:col-span-3 space-y-1">
              <span className={`text-xs ${theme.textMuted}`}>云端 Embedding 模型配置（切换后需重建知识库索引）</span>
              <select
                value={status.roles.remoteEmbeddingProviderId ?? ''}
                onChange={(e) => void handleRoleChange({ remoteEmbeddingProviderId: e.target.value || null })}
                className={`w-full px-2 py-1.5 text-xs rounded border bg-transparent ${theme.border} ${theme.textPrimary}`}
              >
                <option value="">请选择支持 /embeddings 的配置</option>
                {status.providers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.model})
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      )}

      {/* 用量统计与日志 */}
      {status && (
        <div className={`pt-4 border-t space-y-2 ${theme.border}`}>
          <div className="flex items-center justify-between">
            <div className={`text-xs ${theme.textMuted}`}>
              近期调用：{status.usageSummary.totalCalls} 次（成功 {status.usageSummary.successCalls}），累计 Token：
              <span className={`font-mono ml-1 ${theme.textPrimary}`}>
                {status.usageSummary.totalTokens.toLocaleString()}
              </span>
            </div>
            {status.recentUsage.length > 0 && (
              <button
                type="button"
                onClick={() => void handleClearUsage()}
                className={`text-[11px] ${theme.textMuted} hover:text-rose-500`}
              >
                清空记录
              </button>
            )}
          </div>
          {status.recentUsage.length > 0 && (
            <div className="max-h-36 overflow-y-auto space-y-1">
              {status.recentUsage.slice(0, 10).map((r) => (
                <div
                  key={r.id}
                  className={`text-[11px] flex items-center justify-between px-2 py-1 rounded border ${theme.border}`}
                >
                  <span className={theme.textPrimary}>
                    {PURPOSE_LABELS[r.purpose] ?? r.purpose} · <span className="font-mono">{r.model}</span>
                  </span>
                  <span className={r.success ? theme.textMuted : 'text-rose-500'}>
                    {r.success ? `${r.totalTokens} tok · ${r.latencyMs}ms` : `失败(${r.errorKind ?? 'error'}) · ${r.latencyMs}ms`}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
```

In `apps/host/src/renderer/src/App.tsx`:
- Add `import AiServicePanel from './components/AiServicePanel'` next to `AiToolsPanel` import (line 4).
- Render `<AiServicePanel theme={currentTheme} />` right above `<AiToolsPanel theme={currentTheme} />` (around line 2041).

- [ ] **Step 7: Run all AI service tests, typecheck, and host build**

Run:
```powershell
node --test apps/host/tests/kb-m0-runtime.test.mjs apps/host/tests/ai-service-types.test.mjs apps/host/tests/openai-compat.test.mjs apps/host/tests/ai-service.test.mjs apps/host/tests/ai-settings-ipc.test.mjs
npm run typecheck -w apps/host
npm run build -w apps/host
```
Expected: All tests PASS, `typecheck` exits 0 with zero errors, `electron-vite build` exits 0 cleanly.

- [ ] **Step 8: Commit**

```bash
git add apps/host/src/main/ai/ai-settings-ipc-core.ts apps/host/src/main/ai/ai-settings-ipc.ts apps/host/tests/ai-settings-ipc.test.mjs apps/host/src/main/index.ts apps/host/src/preload/index.ts apps/host/src/renderer/src/components/AiServicePanel.tsx apps/host/src/renderer/src/App.tsx
git commit -m "feat(ai): wire trusted AI service IPC, preload API, and host settings panel"
```
