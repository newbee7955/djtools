import test from 'node:test'
import assert from 'node:assert/strict'
import {
  confluenceStorageToMarkdown,
  extractStorageImages
} from '../src/main/kb/connectors/confluence/storage-to-md.ts'
import { KbConfluenceClient } from '../src/main/kb/connectors/confluence/client.ts'
import { KbConnectorHttpClient } from '../src/main/kb/connectors/connector-http.ts'

const STORAGE = `<h1>部署步骤</h1>
<p>先执行 <strong>构建</strong>，再执行 <code>npm run build</code>。详见 <ac:link><ri:page ri:content-title="发布规范" ri:space-key="DEV"><ac:plain-text-link-body><![CDATA[发布规范]]></ac:plain-text-link-body></ri:page></ac:link> 与 <a href="https://example.com/docs">外部文档</a>。</p>
<ac:structured-macro ac:name="code" ac:schema-version="1"><ac:parameter ac:name="language">bash</ac:parameter><ac:plain-text-body><![CDATA[pnpm install
pnpm build]]></ac:plain-text-body></ac:structured-macro>
<ac:structured-macro ac:name="info"><ac:rich-text-body><p>数据库迁移后需要重启服务。</p></ac:rich-text-body></ac:structured-macro>
<table><tbody><tr><th>环境</th><th>地址</th></tr><tr><td>测试</td><td>10.0.0.1</td></tr></tbody></table>
<ul><li>第一项</li><li>第二项<ul><li>嵌套项</li></ul></li></ul>
<p><ac:image ac:width="800"><ri:attachment ri:filename="arch.png" /></ac:image></p>
<ac:structured-macro ac:name="drawio"><ac:rich-text-body><p>流程图</p></ac:rich-text-body></ac:structured-macro>
<p>负责人 <ac:user ac:userkey="zhangsan"><ri:user ri:username="zhangsan" /></ac:user> 跟进 &amp; 复盘&nbsp;完成。</p>`

test('storage converter covers headings, code macro, info macro, table, lists, links, images', () => {
  const { markdown, images } = confluenceStorageToMarkdown(STORAGE, {
    baseUrl: 'http://confluence.internal',
    imageUrlFor: (filename) => (filename === 'arch.png' ? '../assets/arch.png' : undefined)
  })
  assert.match(markdown, /^# 部署步骤/m)
  assert.match(markdown, /\*\*构建\*\*/)
  assert.match(markdown, /`npm run build`/)
  assert.match(markdown, /\[发布规范\]\(http:\/\/confluence\.internal\/display\/DEV\/.*\)/)
  assert.match(markdown, /\[外部文档\]\(https:\/\/example\.com\/docs\)/)
  assert.match(markdown, /```bash\npnpm install\npnpm build\n```/)
  assert.match(markdown, /> .*数据库迁移后需要重启服务/)
  assert.match(markdown, /\| 环境 \| 地址 \|/)
  assert.match(markdown, /\| 测试 \| 10\.0\.0\.1 \|/)
  assert.match(markdown, /^- 第一项$/m)
  assert.match(markdown, /^ {2}- 嵌套项$/m)
  assert.match(markdown, /!\[arch\.png\]\(\.\.\/assets\/arch\.png\)/)
  assert.ok(images.includes('arch.png'))
  assert.match(markdown, /不支持的宏：drawio/)
  assert.match(markdown, /@zhangsan/)
  assert.match(markdown, /跟进 & 复盘 完成/)
})

test('extractStorageImages lists attachment filenames in order without duplicates', () => {
  assert.deepEqual(extractStorageImages(STORAGE), ['arch.png'])
  assert.deepEqual(extractStorageImages('<p>no images</p>'), [])
})

test('confluence client maps pages, spaces and attachment downloads', async () => {
  const requested = []
  const fetchImpl = async (url) => {
    requested.push(String(url))
    const u = new URL(String(url))
    const json = (obj) => ({
      status: 200,
      headers: { get: () => null },
      text: async () => JSON.stringify(obj),
      arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(obj)).buffer
    })
    if (u.pathname.endsWith('/rest/api/user/current')) {
      return json({ displayName: '张三', username: 'zhangsan' })
    }
    if (u.pathname.endsWith('/rest/api/space')) {
      return json({ results: [{ key: 'DEV', name: '研发空间' }] })
    }
    if (u.pathname.endsWith('/rest/api/content/search')) {
      return json({
        results: [
          {
            id: '42',
            title: '增量页',
            space: { key: 'DEV', name: '研发空间' },
            version: { number: 3 },
            history: { lastUpdated: { when: '2026-12-01T02:00:00.000Z' } }
          }
        ],
        size: 1
      })
    }
    if (u.pathname.includes('/child/attachment')) {
      return json({ results: [{ _links: { download: '/download/attachments/42/arch.png' } }] })
    }
    if (u.pathname.endsWith('/rest/api/content/42')) {
      return json({
        id: '42',
        title: '部署手册',
        space: { key: 'DEV', name: '研发空间' },
        version: { number: 7 },
        history: { lastUpdated: { when: '2026-12-02T02:00:00.000Z' } },
        ancestors: [{ title: '总览' }],
        body: { storage: { value: '<p>正文</p>' } }
      })
    }
    if (u.pathname.endsWith('/rest/api/content')) {
      return json({
        results: [
          {
            id: '42',
            title: '部署手册',
            space: { key: 'DEV', name: '研发空间' },
            version: { number: 7 },
            ancestors: [{ title: '总览' }]
          }
        ],
        size: 1
      })
    }
    throw new Error('unexpected url ' + u.pathname)
  }
  const http = new KbConnectorHttpClient({
    baseUrl: 'http://confluence.internal',
    provider: 'confluence',
    authHeader: 'Bearer t',
    fetchImpl,
    requestIntervalMs: 0,
    sleep: async () => {}
  })
  const client = new KbConfluenceClient(http, 'http://confluence.internal')

  assert.deepEqual(await client.testConnection(), { user: '张三' })
  assert.deepEqual(await client.listSpaces(), [{ key: 'DEV', name: '研发空间' }])

  const page = await client.getPage('42')
  assert.equal(page.externalId, '42')
  assert.equal(page.title, '部署手册')
  assert.equal(page.version, '7')
  assert.equal(page.spaceKey, 'DEV')
  assert.deepEqual(page.ancestors, ['总览'])
  assert.equal(page.storage, '<p>正文</p>')
  assert.match(page.url, /pageId=42/)

  const candidates = await client.searchByCql('type = page and space = "DEV"', { start: 0, limit: 50 })
  assert.equal(candidates.results[0].externalId, '42')
  assert.equal(candidates.results[0].version, '3')

  assert.equal(await client.resolveAttachmentDownload('42', 'arch.png'), '/download/attachments/42/arch.png')
  assert.ok(requested.every((u) => u.includes('method') === false))
})
