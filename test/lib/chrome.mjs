// 启动一次性的 headless Chrome:用临时 user-data-dir,跑完就删,不碰用户自己的浏览器配置。
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { sleep } from './cdp.mjs'

const CANDIDATES = [
  process.env.CHROME_BIN,
  'google-chrome-stable',
  'google-chrome',
  'chromium',
  'chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
].filter(Boolean)

const resolveOnPath = (command) => {
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, command)
    if (existsSync(candidate)) return candidate
  }
  return null
}

const resolveChrome = () => {
  for (const candidate of CANDIDATES) {
    if (candidate.includes('/') || candidate.includes('\\')) {
      if (existsSync(candidate)) return candidate
      continue
    }
    const resolved = resolveOnPath(candidate)
    if (resolved) return resolved
  }

  throw new Error(
    `没找到 Chrome。装一个 Chrome / Chromium,或用 CHROME_BIN 指定可执行文件路径。已尝试:\n  ${CANDIDATES.join('\n  ')}`,
  )
}

export const launchChrome = async ({ port = 9222, headless = true, args = [] } = {}) => {
  const binary = resolveChrome()
  const userDataDir = await mkdtemp(join(tmpdir(), 'zashboard-perf-'))
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0
  const needsNoSandbox = process.env.CI || isRoot
  let stderr = ''
  let spawnError
  const child = spawn(
    binary,
    [
      headless ? '--headless=new' : '',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-extensions',
      needsNoSandbox ? '--no-sandbox' : '',
      '--disable-dev-shm-usage',
      // 后台标签页会被降频,基准数据会失真
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      ...args,
      'about:blank',
    ].filter(Boolean),
    { stdio: ['ignore', 'ignore', 'pipe'] },
  )
  child.on('error', (error) => {
    spawnError = error
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    stderr = `${stderr}${chunk}`.slice(-4000)
  })

  const exited = () => child.exitCode !== null || child.signalCode !== null
  let reason = `Chrome 起来了但 ${port} 端口的调试接口没响应`
  const deadline = Date.now() + 30000

  while (Date.now() < deadline) {
    if (spawnError) {
      reason = `Chrome 启动失败: ${spawnError.message}`
      break
    }
    if (exited()) {
      reason = `Chrome 提前退出 (exit ${child.exitCode ?? child.signalCode})`
      break
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
        signal: AbortSignal.timeout(1000),
      })
      if (response.ok) {
        return {
          async close() {
            // 等进程真的退出再删 user-data-dir,否则 Chrome 还在写文件,rmdir 会 ENOTEMPTY;
            // 但进程可能已经自己没了,所以既要判断退出状态,也要留个超时兜底,不能干等。
            if (!exited()) {
              const exitedProcess = new Promise((resolve) => child.once('exit', resolve))

              child.kill()
              await Promise.race([exitedProcess, sleep(3000)])
            }

            await rm(userDataDir, { recursive: true, force: true }).catch(() => {})
          },
        }
      }
    } catch {}

    await sleep(100)
  }

  child.kill()
  if (!spawnError && !exited()) {
    await Promise.race([new Promise((resolve) => child.once('exit', resolve)), sleep(3000)])
  }
  await rm(userDataDir, { recursive: true, force: true }).catch(() => {})
  throw new Error(`${reason}${stderr.trim() ? `\nChrome stderr:\n${stderr.trim()}` : ''}`)
}
