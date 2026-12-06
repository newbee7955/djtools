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
