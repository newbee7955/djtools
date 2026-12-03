import { useEffect, useState } from 'react'
import type { ShelfConfig, ShelfItem } from '@doujiao/plugin-sdk'

export function useShelf() {
  const [items, setItems] = useState<ShelfItem[]>([])
  const [config, setConfig] = useState<ShelfConfig>({
    shortcut: 'Alt+Shift+D',
    copyFiles: true,
    autoDock: true,
    dockSide: 'right'
  })
  const [inputShortcut, setInputShortcut] = useState(config.shortcut)

  useEffect(() => {
    const shelf = window.doujiaoSDK?.shelf
    if (!shelf) return

    // Subscribe before loading so a late snapshot cannot overwrite a newer change.
    let loadItems = true
    let loadConfig = true
    const unbindItems = shelf.onShelfChanged((list) => {
      loadItems = false
      setItems(list)
    })
    const unbindConfig = shelf.onConfigChanged?.((cfg) => {
      loadConfig = false
      setConfig(cfg)
    })
    shelf.getItems().then((list) => {
      if (loadItems) setItems(list)
    }).catch((err) => console.error('加载暂存项失败:', err))
    shelf.getConfig?.().then((cfg) => {
      if (loadConfig) setConfig(cfg)
    }).catch((err) => console.error('加载暂存岛设置失败:', err))

    return () => {
      loadItems = loadConfig = false
      unbindItems()
      unbindConfig?.()
    }
  }, [])

  useEffect(() => {
    setInputShortcut(config.shortcut)
  }, [config.shortcut])

  return { items, config, setConfig, inputShortcut, setInputShortcut }
}
