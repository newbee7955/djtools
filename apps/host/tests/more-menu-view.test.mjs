import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'

test('more menu displays a plugin label as text and sends only its selected action', async () => {
  const view = await import('../src/preload/more-menu-render.ts').catch(() => ({}))
  assert.equal(typeof view.renderMenuItems, 'function', 'missing isolated menu renderer')
  const make = tag => ({
    tag, children: [], textContent: '', className: '', dataset: {},
    append(...nodes) { this.children.push(...nodes) },
    replaceChildren(...nodes) { this.children = nodes },
    addEventListener(name, fn) { this['on' + name] = fn }
  })
  const list = make('div'), events = []
  view.renderMenuItems({createElement: make}, list, [{id:'notepad',name:'笔记 <草稿>', icon:'🗒️', enabled:true}], 'notepad', event => events.push(event))
  const item = list.children[0]
  assert.equal(item.children[0].children[1].textContent, '笔记 <草稿>')
  item.onclick()
  assert.deepEqual(events, [{ action:'select', pluginId:'notepad' }])
  assert.equal(item.children[1].children.length, 3)
})

test('popover is a sandboxed window without inline script and with a dedicated preload', async () => {
  const src = await readFile(new URL('../src/main/container/more-menu-popover.ts', import.meta.url), 'utf8')
  assert.match(src, /sandbox:\s*true/)
  assert.match(src, /nodeIntegration:\s*false/)
  assert.match(src, /moreMenu\.cjs/)
  assert.doesNotMatch(src, /<script[\s>]/i)
})
