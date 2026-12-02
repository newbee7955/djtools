import React from 'react'
import { createRoot } from 'react-dom/client'
import { THEMES } from '/apps/host/src/renderer/src/App.tsx'
import AiToolsPanel from '/ui-panel.tsx'
import '/apps/host/src/renderer/src/index.css'

const id = new URLSearchParams(location.search).get('theme') || 'light'
const theme = THEMES[id]
document.documentElement.dataset.theme = id
document.body.className = theme.mainBg
createRoot(document.getElementById('root')!).render(<main className="max-w-2xl mx-auto p-6"><AiToolsPanel theme={theme} /></main>)
