import {
  DEFAULT_LOCAL_EMBEDDING_MODEL_ID,
  DEFAULT_OLLAMA_BASE_URL,
  type AiProviderProfile,
  type AiRoleAssignments
} from '../../shared/ai-service.ts'
import type { KbBackupPayload } from '../kb/kb-config.ts'

export type { KbBackupPayload }

export interface AiServiceBackupPayload {
  providers: AiProviderProfile[]
  roles: AiRoleAssignments
}

export interface KbAiBackupSelection {
  knowledgeBase?: boolean
  aiProviders?: boolean
}

export interface KbAiExportDeps {
  exportKnowledgeBase?: () => Promise<KbBackupPayload>
  exportAiProviders?: () => Promise<AiServiceBackupPayload>
}

export interface KbAiExportResult {
  knowledgeBase?: KbBackupPayload
  aiProviders?: AiServiceBackupPayload
  summaryPatch: {
    hasKnowledgeBase: boolean
    aiProviderCount: number
  }
}

export interface KbAiImportPayload {
  knowledgeBase?: unknown
  aiProviders?: unknown
}

export interface KbAiImportOptions {
  mode: 'merge' | 'overwrite'
  modules: KbAiBackupSelection
}

export interface KbAiImportDeps {
  importKnowledgeBase?: (payload: KbBackupPayload, mode: 'merge' | 'overwrite') => Promise<unknown>
  importAiProviders?: (payload: AiServiceBackupPayload, mode: 'merge' | 'overwrite') => Promise<unknown>
}

export interface KbAiImportResult {
  importedModules: string[]
  details: {
    knowledgeBaseApplied?: boolean
    aiProviderCount?: number
  }
}

const DEFAULT_AI_ROLES: AiRoleAssignments = {
  chatProviderId: null,
  visionProviderId: null,
  embeddingMode: 'local',
  localEmbeddingModelId: DEFAULT_LOCAL_EMBEDDING_MODEL_ID,
  ollamaEmbeddingBaseUrl: DEFAULT_OLLAMA_BASE_URL,
  ollamaEmbeddingModel: '',
  remoteEmbeddingProviderId: null
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function isValidKbBackupPayload(value: unknown): value is KbBackupPayload {
  return isPlainRecord(value)
}

export function isValidAiBackupPayload(value: unknown): value is AiServiceBackupPayload {
  if (!isPlainRecord(value)) return false
  if (!Array.isArray(value.providers)) return false
  if (value.roles !== undefined && !isPlainRecord(value.roles)) return false
  return true
}

export async function exportKbAndAiModules(
  selection: KbAiBackupSelection,
  deps: KbAiExportDeps
): Promise<KbAiExportResult> {
  const result: KbAiExportResult = {
    summaryPatch: {
      hasKnowledgeBase: false,
      aiProviderCount: 0
    }
  }

  if (selection.knowledgeBase !== false && deps.exportKnowledgeBase) {
    const kbData = await deps.exportKnowledgeBase()
    if (isValidKbBackupPayload(kbData)) {
      result.knowledgeBase = kbData
      result.summaryPatch.hasKnowledgeBase = true
    }
  }

  if (selection.aiProviders !== false && deps.exportAiProviders) {
    const aiData = await deps.exportAiProviders()
    if (isValidAiBackupPayload(aiData)) {
      result.aiProviders = aiData
      result.summaryPatch.aiProviderCount = aiData.providers.length
    }
  }

  return result
}

export async function importKbAndAiModules(
  payload: KbAiImportPayload,
  options: KbAiImportOptions,
  deps: KbAiImportDeps
): Promise<KbAiImportResult> {
  const importedModules: string[] = []
  const details: KbAiImportResult['details'] = {}

  // Apply aiProviders before knowledgeBase so a restarted kb-worker immediately sees the restored embeddingMode/roles.
  if (
    options.modules.aiProviders !== false &&
    isValidAiBackupPayload(payload.aiProviders) &&
    deps.importAiProviders
  ) {
    const normalizedPayload: AiServiceBackupPayload = {
      providers: payload.aiProviders.providers,
      roles: {
        ...DEFAULT_AI_ROLES,
        ...(isPlainRecord(payload.aiProviders.roles) ? (payload.aiProviders.roles as Partial<AiRoleAssignments>) : {})
      }
    }
    await deps.importAiProviders(normalizedPayload, options.mode)
    details.aiProviderCount = normalizedPayload.providers.length
    importedModules.push('aiProviders')
  }

  if (
    options.modules.knowledgeBase !== false &&
    isValidKbBackupPayload(payload.knowledgeBase) &&
    deps.importKnowledgeBase
  ) {
    await deps.importKnowledgeBase(payload.knowledgeBase, options.mode)
    details.knowledgeBaseApplied = true
    importedModules.push('knowledgeBase')
  }

  return {
    importedModules,
    details
  }
}
