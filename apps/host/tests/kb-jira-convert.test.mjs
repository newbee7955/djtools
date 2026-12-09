import test from 'node:test'
import assert from 'node:assert/strict'
import { jiraWikiToMarkdown, adfToMarkdown } from '../src/main/kb/connectors/jira/wiki-to-md.ts'
import { KbJiraClient } from '../src/main/kb/connectors/jira/client.ts'
import { KbConnectorHttpClient } from '../src/main/kb/connectors/connector-http.ts'

const WIKI = `h2. 现象描述
登录接口偶发 *500*，错误码见 {{ERR_TIMEOUT}}，详见 [接口文档|http://docs.internal/login] 与 PAY-99。

* 第一步：先看日志
# 有序一
# 有序二

普通一行带 *emphasis* 强调
{code:java}
String url = "x|y";
System.out.println(url);
{code}
{quote}
引用块内容
{quote}
{panel:title=注意}
面板正文
{panel}
|| 环境 || 地址 ||
| 测试 | 10.0.0.1 |
-删除线文本-
+下划线文本+
{color:red}红色忽视{color}
图片 !arch.png|width=800! 与外链 https://example.com/a-b-c
----`

test('wiki converter covers headings, formats, code, quote, panel, table, lists, links', () => {
  const md = jiraWikiToMarkdown(WIKI, {
    baseUrl: 'http://jira.internal',
    imageUrlFor: (name) => (name === 'arch.png' ? '../assets/arch.png' : undefined)
  })
  assert.match(md, /^## 现象描述/m)
  assert.match(md, /\*\*500\*\*/)
  assert.match(md, /`ERR_TIMEOUT`/)
  assert.match(md, /\[接口文档\]\(http:\/\/docs\.internal\/login\)/)
  assert.match(md, /\[PAY-99\]\(http:\/\/jira\.internal\/browse\/PAY-99\)/)
  assert.match(md, /```java\nString url = "x\|y";\nSystem\.out\.println\(url\);\n```/)
  assert.match(md, /> 引用块内容/)
  assert.match(md, /> \*\*注意\*\*：面板正文/)
  assert.match(md, /\| 环境 \| 地址 \|/)
  assert.match(md, /\| 测试 \| 10\.0\.0\.1 \|/)
  assert.match(md, /^- 第一步/m)
  assert.match(md, /^1\. 有序一$/m)
  assert.match(md, /^2\. 有序二$/m)
  assert.match(md, /~~删除线文本~~/)
  assert.match(md, /<u>下划线文本<\/u>/)
  assert.match(md, /红色忽视/)
  assert.match(md, /!\[arch\.png\]\(\.\.\/assets\/arch\.png\)/)
  assert.match(md, /^---$/m)
  // Dates / hyphenated urls must not be mangled by strike rules.
  assert.match(md, /https:\/\/example\.com\/a-b-c/)
})

test('wiki converter keeps dates intact', () => {
  const md = jiraWikiToMarkdown('发布日期 2026-12-01，版本 v1-2-3。')
  assert.match(md, /2026-12-01/)
  assert.match(md, /v1-2-3/)
})

test('adf converter renders basic doc structure', () => {
  const doc = {
    version: 1,
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '标题' }] },
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: '加粗', marks: [{ type: 'strong' }] },
          { type: 'text', text: '链接', marks: [{ type: 'link', attrs: { href: 'https://x.example' } }] },
          { type: 'text', text: '代码', marks: [{ type: 'code' }] }
        ]
      },
      { type: 'codeBlock', attrs: { language: 'ts' }, content: [{ type: 'text', text: 'let a = 1' }] }
    ]
  }
  const md = adfToMarkdown(doc)
  assert.match(md, /^## 标题/m)
  assert.match(md, /\*\*加粗\*\*/)
  assert.match(md, /\[链接\]\(https:\/\/x\.example\)/)
  assert.match(md, /`代码`/)
  assert.match(md, /```ts\nlet a = 1\n```/)
  assert.equal(adfToMarkdown(null), '')
  assert.equal(adfToMarkdown('plain string'), 'plain string')
})

test('jira client maps projects, search, issue and comment pages', async () => {
  const fetchImpl = async (url) => {
    const u = new URL(String(url))
    const json = (obj) => ({
      status: 200,
      headers: { get: () => null },
      text: async () => JSON.stringify(obj),
      arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(obj)).buffer
    })
    if (u.pathname.endsWith('/rest/api/2/myself')) return json({ displayName: '李四', name: 'lisi' })
    if (u.pathname.endsWith('/rest/api/2/project')) return json([{ key: 'PAY', name: '支付平台' }])
    if (u.pathname.endsWith('/rest/api/2/search')) {
      assert.match(decodeURIComponent(u.search), /project in \(PAY\)/)
      return json({
        total: 1,
        issues: [
          {
            id: '10001',
            key: 'PAY-123',
            fields: {
              summary: '登录偶发 500',
              issuetype: { name: 'Bug' },
              status: { name: '处理中' },
              priority: { name: 'High' },
              assignee: { displayName: '张三' },
              reporter: { displayName: '李四' },
              labels: ['auth'],
              created: '2026-11-30T10:00:00.000+08:00',
              updated: '2026-12-01T10:00:00.000+08:00',
              description: '描述正文',
              attachment: [{ id: '9', filename: 'log.txt', content: 'http://jira.internal/secure/attachment/9/log.txt' }]
            }
          }
        ]
      })
    }
    if (u.pathname.includes('/comment')) {
      return json({
        startAt: 0,
        maxResults: 50,
        total: 1,
        comments: [{ id: 'c1', author: { displayName: '张三' }, created: '2026-12-01T11:00:00.000+08:00', body: '已定位' }]
      })
    }
    if (u.pathname.includes('/rest/api/2/issue/')) {
      return json({ id: '10001', key: 'PAY-123', fields: { summary: '登录偶发 500', description: '描述正文' } })
    }
    throw new Error('unexpected ' + u.pathname)
  }
  const http = new KbConnectorHttpClient({
    baseUrl: 'http://jira.internal',
    provider: 'jira',
    authHeader: 'Bearer t',
    fetchImpl,
    requestIntervalMs: 0,
    sleep: async () => {}
  })
  const client = new KbJiraClient(http, 'http://jira.internal')

  assert.deepEqual(await client.testConnection(), { user: '李四' })
  assert.deepEqual(await client.listProjects(), [{ key: 'PAY', name: '支付平台' }])

  const search = await client.search('project in (PAY)', { startAt: 0, maxResults: 50 })
  assert.equal(search.total, 1)
  assert.equal(search.issues[0].externalId, '10001')
  assert.equal(search.issues[0].issueKey, 'PAY-123')
  assert.equal(search.issues[0].status, '处理中')
  assert.equal(search.issues[0].description, '描述正文')
  assert.equal(search.issues[0].attachments[0].filename, 'log.txt')

  const comments = await client.listComments('10001', { startAt: 0 })
  assert.equal(comments.total, 1)
  assert.equal(comments.comments[0].author, '张三')
  assert.equal(comments.comments[0].body, '已定位')
})
