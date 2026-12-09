import test from 'node:test'
import assert from 'node:assert/strict'
import { parseConfluenceRef, parseJiraRef } from '../src/main/kb/connectors/url-forms.ts'
import { buildConfluenceCql, buildJiraJql } from '../src/main/kb/connectors/queries.ts'

test('parseConfluenceRef handles all common URL forms', () => {
  assert.deepEqual(parseConfluenceRef('123456'), { kind: 'pageId', pageId: '123456' })
  assert.deepEqual(
    parseConfluenceRef('http://confluence.internal/pages/viewpage.action?pageId=123456'),
    { kind: 'pageId', pageId: '123456' }
  )
  assert.deepEqual(
    parseConfluenceRef('http://confluence.internal/spaces/DEV/pages/789/%E6%B5%8B%E8%AF%95%E9%A1%B5%E9%9D%A2'),
    { kind: 'pageId', pageId: '789' }
  )
  assert.deepEqual(parseConfluenceRef('http://confluence.internal/display/DEV/My+Page'), {
    kind: 'title',
    spaceKey: 'DEV',
    title: 'My Page'
  })
  assert.deepEqual(parseConfluenceRef('http://confluence.internal/display/DEV/%E9%83%A8%E7%BD%B2%E6%89%8B%E5%86%8C'), {
    kind: 'title',
    spaceKey: 'DEV',
    title: '部署手册'
  })
  assert.equal(parseConfluenceRef(''), null)
  assert.equal(parseConfluenceRef('not a url at all ;;'), null)
})

test('parseJiraRef handles keys, ids, browse urls and jql links', () => {
  assert.deepEqual(parseJiraRef('PAY-123'), { kind: 'issueKey', issueKey: 'PAY-123' })
  assert.deepEqual(parseJiraRef('pay-123'), { kind: 'issueKey', issueKey: 'PAY-123' })
  assert.deepEqual(parseJiraRef('10001'), { kind: 'issueId', issueId: '10001' })
  assert.deepEqual(parseJiraRef('http://jira.internal/browse/PAY-123'), { kind: 'issueKey', issueKey: 'PAY-123' })
  assert.deepEqual(parseJiraRef('http://jira.internal/issues/?jql=project%3DPAY'), {
    kind: 'jql',
    jql: 'project=PAY'
  })
  assert.equal(parseJiraRef('garbage input here'), null)
})

test('buildConfluenceCql composes space, labels, extra and since with escaping', () => {
  const cql = buildConfluenceCql({
    spaceKeys: ['DEV', 'OPS'],
    labels: ['release'],
    extra: 'title ~ "部署"',
    updatedSince: new Date('2026-12-01T08:30:00')
  })
  assert.match(cql, /^type = page and space in \("DEV","OPS"\)/)
  assert.match(cql, /label in \("release"\)/)
  assert.match(cql, /2026-12-01 08:30/)
  // Quote injection in a space key must be escaped, never break out.
  const evil = buildConfluenceCql({ spaceKeys: ['DEV" or type != page and space = "X'] })
  assert.equal(evil.includes('\\"'), true)
})

test('buildJiraJql composes projects, labels, extra, since and order', () => {
  const jql = buildJiraJql({
    projectKeys: ['PAY', 'APR'],
    updatedSince: new Date('2026-12-01T08:30:00')
  })
  assert.match(jql, /^project in \(PAY,APR\)/)
  assert.match(jql, /updated >= "2026-12-01 08:30"/)
  assert.match(jql, /order by updated asc$/)
  assert.throws(() => buildJiraJql({ projectKeys: ['PAY'], extra: 'status = Open AND (' }), /括号/)
  assert.throws(() => buildConfluenceCql({ spaceKeys: [] }), /空间/)
})
