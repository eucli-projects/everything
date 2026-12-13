import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { devServerPort } from './scripts/lib/launch-config.mjs'

// 开发期只读桥接：仅在 Vite 开发服务器上暴露隔离侧车的 endpoint；
// 环境变量缺失时完全不注册，正式构建与普通 dev 行为不受影响。
const DEV_ENDPOINT_PATH = '/__everything_dev_endpoint'

function everythingDevEndpointBridge(): Plugin {
  return {
    name: 'everything-dev-endpoint-bridge',
    apply: 'serve',
    configureServer(server) {
      const url = process.env.EVERYTHING_DEV_BACKEND_URL
      const token = process.env.EVERYTHING_DEV_BACKEND_TOKEN
      if (!url || !token) return
      server.middlewares.use(DEV_ENDPOINT_PATH, (req, res) => {
        if (req.method !== 'GET') {
          res.statusCode = 405
          res.end('Method Not Allowed')
          return
        }
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.setHeader('Cache-Control', 'no-store')
        res.end(JSON.stringify({ url, token, dataDir: process.env.EVERYTHING_DEV_DATA_DIR || '' }))
      })
    },
  }
}

export default defineConfig({
  clearScreen: false,
  cacheDir: process.env.EVERYTHING_VITE_CACHE,
  plugins: [react(), everythingDevEndpointBridge()],
  server: {
    host: '127.0.0.1',
    // 端口取自启动配置（launch/launch.local.json 的 devServerPort），缺省 1437；
    // 隔离验收时由 eucli-inst 以 --port 覆盖。
    port: devServerPort(),
    strictPort: true,
    watch: {
      ignored: [
        '**/src-tauri/**',
        '**/backend-go/**',
        '**/dist/**',
        '**/dist-app/**',
        '**/.tmp/**',
      ],
    },
  },
  envPrefix: ['VITE_', 'TAURI_'],
  build: {
    target: process.env.TAURI_PLATFORM === 'windows' ? 'chrome105' : 'safari13',
    minify: !process.env.TAURI_DEBUG ? 'esbuild' : false,
    sourcemap: !!process.env.TAURI_DEBUG,
  },
})
