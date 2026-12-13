import { isTrustedHostRequest } from '../mcp/host-request-guard.ts'
import type { AiProviderInput, AiRoleAssignments } from '../../shared/ai-service.ts'

export type HandlerRegistry = (channel: string, listener: (event: any, ...args: any[]) => Promise<unknown>) => void

export interface AiIpcWiringDeps {
  register: HandlerRegistry
  getWindow: () => { isDestroyed: () => boolean; webContents: any } | undefined
  expectedUrl: string
  getService: () => Promise<any>
}

export function createAiServiceIpcHandlers(deps: AiIpcWiringDeps): void {
  const handle = (suffix: string, action: (service: any, ...args: any[]) => Promise<unknown>) => {
    deps.register(`host:ai-service:${suffix}`, async (event: any, ...args: any[]) => {
      const win = deps.getWindow()
      if (!event || !win || win.isDestroyed() || !isTrustedHostRequest(event, win.webContents, deps.expectedUrl)) {
        throw new Error('Host request denied')
      }
      const service = await deps.getService()
      return action(service, ...args)
    })
  }

  handle('status', (s) => s.getStatus())
  handle('save-provider', (s, input: AiProviderInput) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('模型配置无效')
    }
    return s.saveProvider(input)
  })
  handle('delete-provider', (s, providerId: string) => s.deleteProvider(typeof providerId === 'string' ? providerId : ''))
  handle('set-roles', (s, roles: Partial<AiRoleAssignments>) => {
    if (!roles || typeof roles !== 'object' || Array.isArray(roles)) {
      throw new Error('角色配置无效')
    }
    return s.setRoleAssignments(roles)
  })
  handle('test-connection', (s, providerId: string) => s.testConnection(typeof providerId === 'string' ? providerId : ''))
  handle('test-vision', (s, providerId: string) => s.testVision(typeof providerId === 'string' ? providerId : ''))
  handle('probe-ollama', (s, baseUrl?: string) => s.probeOllama(typeof baseUrl === 'string' ? baseUrl : undefined))
  handle(
    'test-embedding',
    (
      s,
      input: { mode?: 'ollama' | 'remote'; baseUrl?: string; model?: string; providerId?: string }
    ) => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new Error('Embedding 测试参数无效')
      }
      const mode = input.mode === 'remote' ? 'remote' : 'ollama'
      return s.testEmbedding({
        mode,
        baseUrl: typeof input.baseUrl === 'string' ? input.baseUrl : undefined,
        model: typeof input.model === 'string' ? input.model : undefined,
        providerId: typeof input.providerId === 'string' ? input.providerId : undefined
      })
    }
  )
  handle('list-models', (s, input: { providerId?: string; draft?: AiProviderInput }) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('模型列表参数无效')
    return s.listModels({
      providerId: typeof input.providerId === 'string' ? input.providerId : undefined,
      draft: input.draft && typeof input.draft === 'object' ? input.draft : undefined
    })
  })
  handle('clear-usage', (s) => s.clearUsage())
}
