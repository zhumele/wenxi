#!/usr/bin/env node
/**
 * 本地联调服务器：把 dist/ 当静态站提供，并把 /api/* 反代到真实后端。
 *
 * 用途仅限开发/自测。生产环境里前端由 //go:embed 进二进制，由
 * http.FileServer 从同一端口提供，本来就没有跨源问题——这个脚本是为了在
 * 不往 native/gopeed/cmd/wenxi-server/web/ 里拷文件（那是 T6 的写作用域）
 * 的前提下，验证「同源 + 真实后端」的完整链路。
 *
 * 用法：
 *   node tools/serve.mjs [--port 5273] [--api http://127.0.0.1:8787] [--dir dist]
 */

import { createServer, request as httpRequest } from 'node:http'
import { createReadStream, statSync } from 'node:fs'
import { extname, join, normalize, resolve } from 'node:path'

function parseArgs(argv) {
  const out = { port: 5273, api: 'http://127.0.0.1:8787', dir: 'dist' }
  for (let i = 2; i < argv.length; i += 2) {
    const key = argv[i]
    const value = argv[i + 1]
    if (key === '--port') out.port = Number(value)
    else if (key === '--api') out.api = value
    else if (key === '--dir') out.dir = value
  }
  return out
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
}

const args = parseArgs(process.argv)
const root = resolve(args.dir)
const apiTarget = new URL(args.api)

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost')

  // ---- /api/* 反代 ----
  if (url.pathname.startsWith('/api/')) {
    const proxyReq = httpRequest(
      {
        hostname: apiTarget.hostname,
        port: apiTarget.port,
        path: url.pathname + url.search,
        method: req.method,
        headers: { ...req.headers, host: apiTarget.host },
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers)
        proxyRes.pipe(res)
      },
    )
    proxyReq.on('error', (err) => {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end(`后端不可达（${args.api}）：${err.message}`)
    })
    req.pipe(proxyReq)
    return
  }

  // ---- 静态文件 ----
  let rel = url.pathname === '/' ? '/index.html' : url.pathname
  // 目录穿越防护：normalize 之后必须仍在 root 之内。
  const target = normalize(join(root, rel))
  if (!target.startsWith(root)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('403 Forbidden')
    return
  }

  let st
  try {
    st = statSync(target)
  } catch {
    // 未知路径回落 index.html —— 与 embed + FileServer 的单页行为一致。
    rel = '/index.html'
    st = statSync(join(root, rel))
  }
  if (st.isDirectory()) {
    rel = join(rel, 'index.html')
    st = statSync(join(root, rel))
  }

  const file = join(root, rel)
  res.writeHead(200, {
    'Content-Type': MIME[extname(file)] ?? 'application/octet-stream',
    'Content-Length': String(statSync(file).size),
    'Cache-Control': 'no-cache',
  })
  createReadStream(file).pipe(res)
})

server.listen(args.port, '127.0.0.1', () => {
  console.log(`[serve] 静态目录 ${root}`)
  console.log(`[serve] 监听 http://127.0.0.1:${args.port}`)
  console.log(`[serve] /api/* → ${args.api}`)
})

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    server.close(() => process.exit(0))
  })
}
