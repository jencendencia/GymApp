import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import electron from 'vite-plugin-electron'
import renderer from 'vite-plugin-electron-renderer'
import path from 'path'

export default defineConfig({
  plugins: [
    react(),
    electron([
      {
        entry: 'electron/main.ts',
        vite: {
          build: {
            outDir: 'dist-electron',
            rollupOptions: {
              // Keep native modules out of the bundle. serialport's loader looks
              // for its prebuilt binary next to its own folder; bundled into
              // dist-electron it finds nothing and fails with "No native build
              // was found". Its @serialport/* helpers must stay out too.
              external: ['better-sqlite3', 'koffi', 'serialport', /^@serialport\//, 'node-gyp-build'],
            },
          },
        },
      },
      {
        entry: 'electron/preload.ts',
        onstart(options) {
          options.reload()
        },
        vite: {
          build: {
            outDir: 'dist-electron',
          },
        },
      },
      {
        // Native fingerprint service worker thread — bundled separately so the
        // main process can spawn it with new Worker() and keep the blocking
        // dpfpdd_capture out of the main thread.
        entry: 'electron/fingerprint.worker.ts',
        vite: {
          build: {
            outDir: 'dist-electron',
            rollupOptions: {
              external: ['koffi'],
            },
          },
        },
      },
    ]),
    renderer(),
  ],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
})
