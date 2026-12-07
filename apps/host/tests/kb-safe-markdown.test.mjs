import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { transform } from 'esbuild'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const safeMarkdownPath = path.resolve(__dirname, '../../../plugins/knowledge-base/src/utils/safe-markdown.tsx')

async function loadSafeMarkdownModule() {
  const source = readFileSync(safeMarkdownPath, 'utf8')
  const { code } = await transform(source, {
    loader: 'tsx',
    format: 'cjs',
    jsx: 'transform',
    target: 'es2022',
    sourcefile: safeMarkdownPath
  })
  const require = createRequire(import.meta.url)
  const mod = { exports: {} }
  const fn = new Function('require', 'exports', 'module', code)
  fn(require, mod.exports, mod)
  return mod.exports
}

test('SafeMarkdown renders bold, italic, links, and citations without infinite recursion loop', async () => {
  const { SafeMarkdown, isSafeExternalUrl } = await loadSafeMarkdownModule()

  assert.equal(isSafeExternalUrl('https://example.com/docs'), 'https://example.com/docs')
  assert.equal(isSafeExternalUrl('http://localhost:3000/a'), 'http://localhost:3000/a')
  assert.equal(isSafeExternalUrl('javascript:alert(1)'), null)
  assert.equal(isSafeExternalUrl('data:text/html,<script>alert(1)</script>'), null)
  assert.equal(isSafeExternalUrl('file:///C:/Windows/win.ini'), null)
  assert.equal(isSafeExternalUrl('vbscript:msgbox(1)'), null)
  assert.equal(isSafeExternalUrl('   '), null)

  const citations = [
    {
      index: 1,
      path: '开发/test.md',
      title: '测试条目',
      space: '开发',
      category: '',
      heading: '配置',
      status: 'active',
      capturedAt: '2026-12-06T00:00:00Z',
      updatedAt: '2026-12-06T00:00:00Z'
    }
  ]

  const md = [
    '这里有 **粗体和 *斜体* 嵌套**，还有 __下划线粗体__、*普通斜体*、`inline *code*`、[示例链接](https://example.com) 和引用 [1]。',
    '连续多个 **A** 和 **B** 以及 *C* 必须迅速结束。'
  ].join('\n')

  const startedAt = Date.now()
  const html = renderToStaticMarkup(React.createElement(SafeMarkdown, { content: md, citations }))
  const elapsedMs = Date.now() - startedAt

  assert.ok(elapsedMs < 1000, `Expected fast render, took ${elapsedMs}ms`)
  assert.match(html, /<strong>粗体和 <em>斜体<\/em> 嵌套<\/strong>/)
  assert.match(html, /<strong>下划线粗体<\/strong>/)
  assert.match(html, /<em>普通斜体<\/em>/)
  assert.match(html, /<code class="kb-md-inline-code">inline \*code\*<\/code>/)
  assert.match(html, /<button[^>]*class="kb-md-link"[^>]*>示例链接/)
  assert.match(html, /<button[^>]*class="kb-citation-pill"[^>]*>\[1\]<\/button>/)
})

test('SafeMarkdown never emits nested <button> inside link buttons (citations & nested links inside link labels)', async () => {
  const { SafeMarkdown } = await loadSafeMarkdownModule()

  const citations = [
    {
      index: 1,
      path: '开发/test.md',
      title: '测试条目',
      space: '开发',
      category: '',
      status: 'active',
      capturedAt: '2026-12-06T00:00:00Z',
      updatedAt: '2026-12-06T00:00:00Z'
    }
  ]

  // Link containing bold + citation [1] and nested link
  const md = [
    '参考 [**文档说明 [1]**](https://example.com/guide) 以及普通引用 [1]。',
    '嵌套链接：[外层 [内层](https://evil.test)](https://example.com/outer)'
  ].join('\n')
  const html = renderToStaticMarkup(React.createElement(SafeMarkdown, { content: md, citations }))

  // Verify no <button> appears nested inside another <button>
  assert.equal(/<button\b[^>]*>(?:(?!<\/button>).)*<button\b/s.test(html), false)
  // The outer link button renders bold label with literal [1], while the standalone [1] remains a citation button
  assert.match(html, /<button[^>]*class="kb-md-link"[^>]*><strong>文档说明 \[1\]<\/strong>/)
  assert.match(html, /<button[^>]*class="kb-citation-pill"[^>]*>\[1\]<\/button>/)
  // Nested link inside link label renders literally without a nested button
  assert.match(html, /<button[^>]*class="kb-md-link"[^>]*>外层 \[内层\]\(https:\/\/evil\.test\)/)

  // Pathological unclosed tokens must complete linearly without backtracking stalls
  const t0 = Date.now()
  renderToStaticMarkup(
    React.createElement(SafeMarkdown, {
      content: `${'**a '.repeat(500)} ${'[a '.repeat(500)}`
    })
  )
  assert.ok(Date.now() - t0 < 500)
})

test('SafeMarkdown escapes raw HTML/XSS payloads, rejects unsafe link protocols, and bounds deep blockquote nesting', async () => {
  const { SafeMarkdown } = await loadSafeMarkdownModule()

  const malicious = [
    '<script>alert(1)</script> and <img src=x onerror=alert(1)>',
    '',
    '坏链接：[点我](javascript:alert(1)) 和 [文件](file:///etc/passwd)',
    '',
    '> > > > > > > > > > 深层引用内容'
  ].join('\n')

  const startedAt = Date.now()
  const html = renderToStaticMarkup(React.createElement(SafeMarkdown, { content: malicious }))
  const elapsedMs = Date.now() - startedAt

  assert.ok(elapsedMs < 1000, `Expected bounded render, took ${elapsedMs}ms`)
  // Raw HTML is escaped as text, never emitted as live tags
  assert.equal(html.includes('<script>'), false)
  assert.equal(html.includes('<img '), false)
  assert.equal(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), true)
  // Disallowed link schemes do not become clickable link buttons
  assert.equal(html.includes('kb-md-link'), false)
  assert.equal(html.includes('[点我](javascript:alert(1))'), true)
  // Deep blockquotes are capped at depth <= 6 (at most 7 nested <blockquote> wrappers) and fall back to <p>
  const blockquoteCount = (html.match(/<blockquote\b/g) ?? []).length
  assert.ok(blockquoteCount <= 7, `Expected <= 7 nested blockquotes, got ${blockquoteCount}`)
  assert.match(html, /<p class="kb-md-p">.*深层引用内容<\/p>/)
})
