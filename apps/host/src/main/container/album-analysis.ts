import type { WebContents } from 'electron'

const activeDocuments = new WeakMap<WebContents, () => void>()

export function setAlbumAnalysisActive(contents: WebContents, active: boolean): void {
  const previous = activeDocuments.get(contents)
  if (!active) {
    previous?.()
    return
  }
  if (previous) return

  // Detaching a view keeps the same document. A committed main-frame navigation
  // (including reload) or renderer exit ends the work owned by that document.
  const reset = () => {
    activeDocuments.delete(contents)
    contents.removeListener('did-navigate', reset)
    contents.removeListener('render-process-gone', reset)
    contents.removeListener('destroyed', reset)
    if (!contents.isDestroyed()) contents.setBackgroundThrottling(true)
  }
  contents.setBackgroundThrottling(false)
  activeDocuments.set(contents, reset)
  contents.on('did-navigate', reset)
  contents.on('render-process-gone', reset)
  contents.on('destroyed', reset)
}
