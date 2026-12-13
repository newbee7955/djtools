import type { KbAgentKind } from '@doujiao/plugin-sdk'

export interface AgentRoot {
  kind: KbAgentKind
  path: string
}

export interface AgentSourceRow {
  kind: KbAgentKind
  id: string
  instance: string
  title: string
  titleSource?: 'title' | 'preview' | 'prompt' | 'fallback'
  project?: string
  projectPaths?: string[]
  parentId?: string
  startedAt?: string
  updatedAt?: string
  hint: string
  unavailable?: string
  archived?: boolean
  /** Internal source locations. Keep these on the host. */
  locator: Record<string, string>
}

export interface AgentEvent {
  id: string
  role: 'user' | 'assistant' | 'tool' | 'document'
  text: string
  at?: string
  status?: 'ok' | 'failed' | 'unknown'
}
