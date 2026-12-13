import { resolve } from 'path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  main: {
    resolve: {
      alias: {
        '@main': resolve('src/main'),
        '@shared': resolve('src/shared')
      }
    },
    build: {
      rollupOptions: {
        input: {
          index: resolve('src/main/index.ts'),
          kbWorker: resolve('src/main/kb/worker/kb-worker.ts'),
          kbAgentWorker: resolve('src/main/kb/agents/agent-worker.ts'),
          assistantOfficeWorker: resolve('src/main/assistant/worker/office-worker.ts')
        },
        external: ['electron-store', 'electron-log']
      }
    }
  },
  preload: {
    resolve: {
      alias: {
        '@preload': resolve('src/preload'),
        '@shared': resolve('src/shared')
      }
    },
    build: {
      rollupOptions: {
        input: {
          index: resolve('src/preload/index.ts'),
          plugin: resolve('src/preload/plugin.ts'),
          moreMenu: resolve('src/preload/more-menu.ts'),
          remoteAccount: resolve('src/preload/remote-account.ts'),
          remoteConsent: resolve('src/preload/remote-consent.ts'),
          screenshot: resolve('src/preload/screenshot.ts'),
          recordingOverlay: resolve('src/preload/recording-overlay.ts'),
          remoteAssistSession: resolve('src/preload/remote-assist-session.ts'),
          kbCard: resolve('src/preload/kb-card.ts')
        },
        output: {
          format: 'cjs',
          entryFileNames: '[name].cjs'
        }
      }
    }
  },
  renderer: {
    root: 'src/renderer',
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer/src'),
        '@shared': resolve('src/shared')
      }
    },
    plugins: [react()],
    build: {
      rollupOptions: {
        input: {
          index: resolve('src/renderer/index.html'),
          remoteAssist: resolve('src/renderer/remote-assist/index.html')
        }
      }
    }
  }
})
