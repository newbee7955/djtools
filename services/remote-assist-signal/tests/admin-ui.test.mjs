import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createAdminServer } from '../src/admin-server.ts'

test('monitor UI displays live counts, searches across names and codes, handles failures and fits phones', {
  skip: !process.env.CHROMIUM_PATH, timeout: 30000
}, async t => {
  const { chromium } = await import('playwright')
  const now = Date.now()
  const one = '123456789', two = '987654321'
  let fail = false
  const server = createAdminServer(async () => ({
    idleTimeoutMs: 90000,
    devices: [
      { code: one, name: '工作室电脑', registeredAt: now - 1000000, lastSeenAt: now - 5000 },
      { code: two, name: '<img src=x>', registeredAt: now - 83000, lastSeenAt: now - 12000 }
    ],
    sessions: [{ from: one, to: two, phase: 'answered', permission: 'view', startedAt: now - 62000 }]
  }), async () => {
    if (fail) throw Error('secret')
    return { total: 1, rows: [{ code: one, protocol: 'UDP', age: 42, received: 1024, sent: 2048, rate: 512 }] }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1320, height: 800 } })
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto('http://127.0.0.1:' + server.address().port)
  await page.getByText('工作室电脑', { exact: true }).waitFor()
  const auto = page.getByRole('checkbox', { name: '每 5 秒刷新' })
  await auto.click()
  assert.equal(await auto.isChecked(), false)
  await auto.press('Space')
  assert.equal(await auto.isChecked(), true)
  assert.equal(await page.locator('tbody img').count(), 0)
  assert.equal(await page.locator('tbody tr').count(), 2)
  const screenshot = async name => {
    if (process.env.MONITOR_SCREENSHOTS) await page.screenshot({ path: process.env.MONITOR_SCREENSHOTS + '/' + name + '.png', fullPage: true })
  }
  await screenshot('devices')
  await page.getByRole('searchbox').fill('123 456')
  assert.equal(await page.locator('tbody tr').count(), 1)
  await page.getByRole('searchbox').fill('')
  await page.getByRole('tab', { name: /协助/ }).click()
  await page.getByText('已交换应答', { exact: true }).waitFor()
  await page.getByRole('tab', { name: /TURN/ }).click()
  await page.getByText('UDP', { exact: true }).waitFor()
  await screenshot('turn')
  await page.setViewportSize({ width: 375, height: 800 })
  for (const tab of await page.getByRole('tab').all()) {
    await tab.click()
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375)
  }
  await screenshot('phone')
  fail = true
  await page.getByRole('button', { name: '立即刷新' }).click()
  await page.getByText('中继数据暂不可用', { exact: true }).waitFor()
  assert.doesNotMatch(await page.locator('body').innerText(), /secret|UDP/)
  assert.deepEqual(errors, [])
})
