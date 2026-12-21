import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { httpServer } from './http'
import { Service } from './service'
import { Store } from './store'
import { dataHome, messageOf, privateDirectory } from './system'
import type { ViteDevServer } from 'vite'

const dev = process.argv.includes('--dev')
const apiOnly = process.argv.includes('--api-only')
const portArg = process.argv.indexOf('--port')
const port = Number(portArg < 0 ? process.env.REVIEWFLOW_PORT || 5173 : process.argv[portArg + 1])
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('端口应为 1024–65535。')
if (!dev && !apiOnly && !existsSync('dist/index.html')) throw new Error('请先执行 npm run build。')

const lockPath = join(privateDirectory(dataHome), 'service.lock')
if (existsSync(lockPath)) {
  const pid = Number(readFileSync(lockPath, 'utf8'))
  let running = true
  try { process.kill(pid, 0) } catch (error) { running = (error as NodeJS.ErrnoException).code !== 'ESRCH' }
  if (running) throw new Error(`同一数据目录已有服务运行（PID ${pid}）。`)
  unlinkSync(lockPath)
}
const lock = openSync(lockPath, 'wx', 0o600)
writeFileSync(lock, String(process.pid))
closeSync(lock)
process.once('exit', () => {
  if (existsSync(lockPath) && readFileSync(lockPath, 'utf8') === String(process.pid)) unlinkSync(lockPath)
})

// Restoring the workspace database on a different host must not restore its machine identity.
const machineHome = join(process.env.LOCALAPPDATA || process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'ReviewFlow')
const store = new Store(dataHome, machineHome)
const service = new Service(store)
let vite: ViteDevServer | undefined
const server = httpServer(service, dev ? () => vite!.middlewares : undefined, apiOnly)
if (dev) {
  const { createServer } = await import('vite')
  vite = await createServer({ server: { middlewareMode: true, hmr: { server }, cors: false }, appType: 'spa' })
  vite.watcher.on('error', error => console.warn('文件监听暂不可用：', messageOf(error)))
}
server.once('error', error => { console.error(messageOf(error)); process.exit(1) })
server.listen(port, '127.0.0.1', () => {
  console.log(`ReviewFlow · http://127.0.0.1:${port} · 数据目录 ${store.home}`)
  service.start().catch(error => { console.error(messageOf(error)); process.exit(1) })
})

async function stop() {
  server.close()
  await service.stop()
  await vite?.close()
  store.close()
  process.exit(0)
}
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
