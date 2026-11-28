import { defineConfig } from 'vite'
import pkg from './package.json'

// 版本号的唯一来源是 package.json：构建期用 define 注入到 JS，
// 「关于」卡片直接消费，避免在任何视图里再硬编码一份版本字符串。
// 飞牛桌面把应用挂在 iframe 里，可能的路径前缀由服务端决定，
// 所以所有资源引用必须是相对路径（base: './'），不能是 '/assets/...'。
// 产物最终会被 //go:embed 进 Go 二进制，再被 http.FileServer 从根路径提供。
export default defineConfig({
  base: './',
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2020',
    // 单文件产出更小：只有一个 css + 一个 js，省掉一层请求。
    cssCodeSplit: false,
    assetsInlineLimit: 8192,
    rollupOptions: {
      output: {
        entryFileNames: 'assets/app.js',
        chunkFileNames: 'assets/[name].js',
        assetFileNames: 'assets/[name][extname]',
      },
    },
  },
  server: {
    port: 5273,
    // dev 时把 /api 代理到真实后端，避免跨域。
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: true,
      },
    },
  },
})
