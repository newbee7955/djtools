import { BrowserWindow, session, app, net } from 'electron'
import { join } from 'path'
import { readFile, unlink } from 'node:fs/promises'

let loginWindow: BrowserWindow | null = null
let cachedTtwid = ''
let ttwidExpireTime = 0

function getAuthFilePath(): string {
  return join(app.getPath('userData'), 'auth_douyin.json')
}

const loginPartition = 'persist:doujiao-login-douyin'
let pendingMigration: Promise<void> | undefined
async function importLegacyLogin(): Promise<void> {
  const file = getAuthFilePath()
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  const cookieJar = session.fromPartition(loginPartition).cookies
  const url = 'https://www.douyin.com/'
  const current = await cookieJar.get({ url })
  if (!current.some((c) => c.name === 'sessionid' || c.name === 'sessionid_ss')) {
    // The old browser kept scope, expiry and flags in its original cookie jar.
    const old = await session.defaultSession.cookies.get({ url })
    const permitted = new Map<string, string>()
    for (const pair of String(JSON.parse(raw).cookie ?? '').split(';')) {
      const at = pair.indexOf('='),
        name = pair.slice(0, at).trim(),
        value = pair.slice(at + 1).trim()
      if (
        at > 0 &&
        /^[A-Za-z0-9_-]{1,128}$/.test(name) &&
        value &&
        value.length <= 4096 &&
        !/[\r\n]/.test(value)
      )
        permitted.set(name, value)
    }
    for (const item of old) {
      if (!permitted.has(item.name)) continue
      await cookieJar.set({
        url,
        name: item.name,
        value: item.value,
        path: item.path || '/',
        secure: true,
        httpOnly: item.httpOnly,
        sameSite: item.sameSite,
        expirationDate: item.expirationDate,
      })
      permitted.delete(item.name)
    }
    for (const [name, value] of permitted)
      await cookieJar.set({ url, name, value, path: '/', httpOnly: true, secure: true, sameSite: 'lax' })
  }
  await cookieJar.flushStore()
  await unlink(file)
}
async function prepareLogin(): Promise<void> {
  if (!pendingMigration)
    pendingMigration = importLegacyLogin().catch(() => {
      pendingMigration = undefined
    })
  await pendingMigration
}
export async function getDouyinCookie(raw = 'https://www.douyin.com/'): Promise<string> {
  const target = new URL(raw)
  if (target.protocol !== 'https:' || target.hostname !== 'www.douyin.com' || target.port) return ''
  await prepareLogin()
  const cookies = await session.fromPartition(loginPartition).cookies.get({ url: target.href })
  return cookies.map((c) => c.name + '=' + c.value).join('; ')
}
function loginDestination(raw: string) {
  try {
    const u = new URL(raw)
    return (
      u.protocol === 'https:' &&
      !u.port &&
      !u.username &&
      !u.password &&
      (u.hostname === 'douyin.com' || u.hostname.endsWith('.douyin.com'))
    )
  } catch {
    return false
  }
}

/**
 * 动态申请并缓存官方 ttwid Cookie (有效期约 30 分钟)
 */
export async function getDynamicTtwid(): Promise<string> {
  const now = Date.now()
  if (cachedTtwid && now < ttwidExpireTime) {
    return cachedTtwid
  }

  try {
    const resp = await net.fetch('https://ttwid.bytedance.com/ttwid/union/register/', {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        aid: 1768,
        union: true,
        needFid: false,
        service: 'www.ixigua.com',
        region: 'cn',
        migrate_info: { ticket: '', source: 'node' },
        cbUrlProtocol: 'https',
      }),
    })

    const setCookie = resp.headers.get('set-cookie') || ''
    const match = setCookie.match(/ttwid=([^;]+)/)
    if (match) {
      cachedTtwid = match[1]
      ttwidExpireTime = now + 30 * 60 * 1000
      console.log('[DouyinAuth] 动态获取官方 ttwid 成功')
      return cachedTtwid
    }
  } catch (err) {
    console.warn('[DouyinAuth] 动态获取 ttwid 失败:', err)
  }

  return cachedTtwid
}

/**
 * 检查当前是否有有效的抖音登录凭证
 */
export async function getDouyinLoginStatus(): Promise<{ loggedIn: boolean }> {
  const cookie = await getDouyinCookie()
  if (!cookie) return { loggedIn: false }
  const hasSession = cookie.includes('sessionid') || cookie.includes('passport_csrf_token')
  return { loggedIn: hasSession }
}

/**
 * 弹出抖音安全隔离登录窗口，监听并捕获登录 Cookie
 */
export function openDouyinLoginWindow(): Promise<{ success: boolean; message?: string }> {
  if (loginWindow && !loginWindow.isDestroyed()) {
    loginWindow.focus()
    return Promise.resolve({ success: false, message: '登录窗口已打开' })
  }

  return new Promise((resolve) => {
    loginWindow = new BrowserWindow({
      width: 1020,
      height: 720,
      title: '登录抖音账号 (宿主受控隔离环境)',
      autoHideMenuBar: true,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        partition: loginPartition,
      },
    })

    // 阻止唤起系统外部应用协议（如 bytedance://、snssdk1128:// 等）
    loginWindow.webContents.on('will-navigate', (event, navUrl) => {
      if (!loginDestination(navUrl)) {
        event.preventDefault()
      }
    })
    loginWindow.webContents.on('will-frame-navigate', (event) => {
      if (!loginDestination(event.url)) {
        event.preventDefault()
      }
    })
    loginWindow.webContents.setWindowOpenHandler(({ url: openUrl }) => {
      if (loginDestination(openUrl)) void loginWindow?.loadURL(openUrl)
      return { action: 'deny' }
    })

    loginWindow.loadURL('https://www.douyin.com/')

    let checkInterval: NodeJS.Timeout | null = null
    let resolved = false

    const cleanup = () => {
      if (checkInterval) {
        clearInterval(checkInterval)
        checkInterval = null
      }
      loginWindow = null
    }

    // 轮询检查登录 Cookie
    checkInterval = setInterval(async () => {
      try {
        const cookies = await session.fromPartition(loginPartition).cookies.get({
          domain: '.douyin.com',
        })

        const hasSession = cookies.some(
          (c) => c.name === 'sessionid' || c.name === 'sessionid_ss' || c.name === 'LOGIN_STATUS',
        )

        if (hasSession) {
          console.log('[DouyinAuth] 检测到抖音登录成功，正在提取安全凭据...')
          await session.fromPartition(loginPartition).cookies.flushStore()
          await unlink(getAuthFilePath()).catch(() => {})
          resolved = true
          const completedWindow = loginWindow
          cleanup()
          if (completedWindow && !completedWindow.isDestroyed()) completedWindow.close()
          resolve({ success: true, message: '登录成功' })
        }
      } catch (err) {
        console.error('[DouyinAuth] 检查 Cookie 异常:', err)
      }
    }, 1500)

    loginWindow.on('closed', () => {
      cleanup()
      if (!resolved) {
        resolve({ success: false, message: '用户取消登录或窗口已关闭' })
      }
    })
  })
}
