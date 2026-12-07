import type { PluginIntent } from '@doujiao/plugin-sdk'

export interface IntentTarget {
  isLoaded(): boolean
  isDestroyed(): boolean
  sendIntent(intent: PluginIntent): void
}

/**
 * Pure-TS queue for delivering cross-plugin intents to plugin frames.
 * Buffers the latest intent while the frame is still loading and flushes it once on `did-finish-load`.
 */
export class PluginIntentQueue {
  private readonly pending = new Map<string, PluginIntent>()

  public dispatch(
    pluginId: string,
    intent: PluginIntent,
    target?: IntentTarget
  ): 'delivered' | 'queued' | 'dropped' {
    if (!target || target.isDestroyed()) {
      this.pending.delete(pluginId)
      return 'dropped'
    }
    if (target.isLoaded()) {
      this.pending.delete(pluginId)
      target.sendIntent(intent)
      return 'delivered'
    }
    this.pending.set(pluginId, intent)
    return 'queued'
  }

  public flush(pluginId: string, target?: IntentTarget): boolean {
    const intent = this.pending.get(pluginId)
    if (!intent) return false
    if (!target || target.isDestroyed()) {
      this.pending.delete(pluginId)
      return false
    }
    if (!target.isLoaded()) {
      return false
    }
    this.pending.delete(pluginId)
    target.sendIntent(intent)
    return true
  }

  public hasPending(pluginId: string): boolean {
    return this.pending.has(pluginId)
  }

  public clear(pluginId?: string): void {
    if (pluginId === undefined) {
      this.pending.clear()
    } else {
      this.pending.delete(pluginId)
    }
  }
}
