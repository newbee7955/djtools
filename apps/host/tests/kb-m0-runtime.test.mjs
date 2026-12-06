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
