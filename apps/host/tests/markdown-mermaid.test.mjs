import assert from 'node:assert/strict'
import test from 'node:test'

const mod = await import('../../../plugins/markdown-editor/src/lib/markdown.ts')
const { renderMarkdown } = mod

test('Mermaid 代码块输出图占位节点并保留可解码源码', () => {
  const source = 'mindmap\n  root((主题))\n    分支A\n      要点1'
  const html = renderMarkdown(['```mermaid', source, '```'].join('\n'))
  assert.match(html, /class="mermaid md-mermaid"/)
  const match = html.match(/data-mermaid-src="([^"]+)"/)
  assert.ok(match, '应携带 data-mermaid-src')
  assert.equal(decodeURIComponent(match[1]), source)
})

test('普通代码块保持原有代码展示且不生成 Mermaid 节点', () => {
  const html = renderMarkdown(['```ts', 'const a = 1', '```'].join('\n'))
  assert.doesNotMatch(html, /md-mermaid/)
  assert.match(html, /const a = 1/)
})

test('未闭合的 Mermaid 代码块不被误判为图', () => {
  const html = renderMarkdown(['```mermaid', 'graph TD; A-->B'].join('\n'))
  assert.doesNotMatch(html, /md-mermaid/)
  assert.match(html, /graph TD/)
})
