/*
 * 用一个真实核心跑 zashboard 的浏览器冒烟。
 *
 *   pnpm build
 *   node test/core-check.mjs --kind concord --bin /path/to/concord
 *   node test/core-check.mjs --kind mihomo --bin /path/to/mihomo
 *
 * 脚本自己启动核心、临时静态服务和 headless Chrome,退出时全部清理。
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { connectBrowser, sleep, waitFor } from './lib/cdp.mjs'
import { launchChrome } from './lib/chrome.mjs'
import { DIST_DIR } from './lib/harness.mjs'
import { findFreePort } from './lib/ports.mjs'
import { serveDirectory } from './lib/static-server.mjs'

const { values } = parseArgs({
  options: {
    kind: { type: 'string' },
    bin: { type: 'string' },
  },
})

const KINDS = ['concord', 'mihomo']
const kind = values.kind
const bin = values.bin && resolve(values.bin)
const SECRET = 'zashboard-core-check'
const KEY_PREFIX = 'backendSettings'
const CORE_URL = {
  concord: 'https://github.com/concord-net/concord',
  mihomo: 'https://github.com/metacubex/mihomo',
}
const CONCORD_PRESENT = [
  'backendSwitch',
  'reloadConfigs',
  'updateConfigs',
  'updateGeoDatabase',
  'flushDNSCache',
  'flushFakeIP',
  'tunMode',
  'allowLan',
]
const CONCORD_ABSENT = [
  'upgradeCore',
  'restartCore',
  'ports',
  'tunStack',
  'checkCoreUpgrade',
  'autoUpgradeCore',
  'customCoreUpdateCheckUrl',
]

if (!KINDS.includes(kind)) throw new Error('--kind 必须是 concord 或 mihomo')
if (!bin) throw new Error('缺少 --bin')
if (!existsSync(bin)) throw new Error(`核心二进制不存在: ${bin}`)
if (!existsSync(join(DIST_DIR, 'index.html'))) {
  throw new Error('dist/ 里没有构建产物,先跑 pnpm build')
}

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? `  ${detail}` : ''}`)
  if (!ok) throw new Error(`${name}${detail ? `: ${detail}` : ''}`)
}

const home = await mkdtemp(join(tmpdir(), 'zashboard-core-check-'))
const controllerPort = await findFreePort()
const base = `http://127.0.0.1:${controllerPort}`
const auth = { Authorization: `Bearer ${SECRET}` }
const template = await readFile(join(import.meta.dirname, 'fixtures', 'core-check.yaml'), 'utf8')
const profilePath = join(home, 'config.yaml')
await writeFile(
  profilePath,
  template.replaceAll('__PORT__', String(controllerPort)).replaceAll('__SECRET__', SECRET),
)

let stdout = ''
let stderr = ''
const logs = () => `${stdout}\n${stderr}`.trim().split('\n').filter(Boolean).slice(-40).join('\n')
const capture = (target) => (chunk) => {
  if (target === 'stdout') stdout = `${stdout}${chunk}`.slice(-16000)
  else stderr = `${stderr}${chunk}`.slice(-16000)
}

const args =
  kind === 'concord' ? ['run', '-c', profilePath, '-d', home] : ['-f', profilePath, '-d', home]
const core = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
let coreError
core.on('error', (error) => {
  coreError = error
})
core.stdout.on('data', capture('stdout'))
core.stderr.on('data', capture('stderr'))
const exited = () => core.exitCode !== null || core.signalCode !== null

const stopCore = async () => {
  if (exited() || core.pid === undefined) return

  core.kill('SIGTERM')
  if ((await waitFor(exited, { timeout: 5000 })) === null) {
    core.kill('SIGKILL')
    await waitFor(exited, { timeout: 2000 })
  }
}

const apiFetch = (path, init = {}) =>
  fetch(`${base}${path}`, {
    ...init,
    headers: { ...auth, ...(init.headers || {}) },
    signal: AbortSignal.timeout(5000),
  })

const apiJson = async (path, init) => {
  const res = await apiFetch(path, init)

  if (!res.ok) throw new Error(`${init?.method || 'GET'} ${path} → HTTP ${res.status}`)

  return res.json()
}

let browser
let chrome
let assets
let page
let exitCode = 0

try {
  const version = await (async () => {
    const startedAt = Date.now()

    while (Date.now() - startedAt < 60000) {
      if (coreError) throw new Error(`核心启动失败: ${coreError.message}`)
      if (exited()) {
        throw new Error(`核心提前退出 (exit ${core.exitCode ?? core.signalCode})\n${logs()}`)
      }

      try {
        const res = await fetch(`${base}/version`, {
          headers: auth,
          signal: AbortSignal.timeout(1000),
        })

        if (res.ok) return res.json()
      } catch {}

      await sleep(200)
    }

    throw new Error(`核心在 60 秒内没有响应 /version\n${logs()}`)
  })()

  console.log(`核心: ${kind} ${bin}`)
  console.log(`版本: ${version.version}`)

  console.log('\nAPI')
  check('/version 返回版本', typeof version.version === 'string' && version.version.length > 0)
  check('/configs 可读取', typeof (await apiJson('/configs')).mode === 'string')

  const proxies = await apiJson('/proxies')
  check(
    '/proxies 带出 Selector 与 URLTest',
    Boolean(proxies.proxies?.Selector && proxies.proxies?.URLTest),
  )
  check(
    '/providers/proxies 返回 providers',
    typeof (await apiJson('/providers/proxies')).providers === 'object',
  )
  check(
    '/providers/rules 返回 providers',
    typeof (await apiJson('/providers/rules')).providers === 'object',
  )
  checkArray('规则列表包含 fixture 规则', (await apiJson('/rules')).rules, (rule) =>
    JSON.stringify(rule).includes('example.com'),
  )
  check('/connections 可读取', typeof (await apiJson('/connections')).connections === 'object')
  const deletedConnections = await apiFetch('/connections', { method: 'DELETE' })
  check(
    '/connections 可删除',
    deletedConnections.ok && deletedConnections.status >= 200 && deletedConnections.status < 300,
    `HTTP ${deletedConnections.status}`,
  )

  await apiFetch('/proxies/Selector', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Core B' }),
  }).then((res) => {
    if (!res.ok) throw new Error(`PUT /proxies/Selector → HTTP ${res.status}`)
  })
  check('切换 Selector 生效', (await apiJson('/proxies')).proxies?.Selector?.now === 'Core B')

  assets = await serveDirectory(DIST_DIR)
  const debuggingPort = await findFreePort()
  chrome = await launchChrome({ port: debuggingPort })
  browser = await connectBrowser(debuggingPort)
  page = await browser.newPage()

  const backend = {
    uuid: 'core-check',
    type: 'clash',
    protocol: 'http',
    host: '127.0.0.1',
    port: String(controllerPort),
    password: SECRET,
    secondaryPath: '',
    label: kind,
  }

  await page.call('Page.addScriptToEvaluateOnNewDocument', {
    source: `localStorage.clear();
      localStorage.setItem('setup/api-list', ${JSON.stringify(JSON.stringify([backend]))});
      localStorage.setItem('setup/active-uuid', 'core-check');`,
  })
  await page.goto(`${assets.url}/#/proxies`)

  const groupCards = await waitFor(
    async () => (await page.evaluate(`document.querySelectorAll('[data-group-name]').length`)) >= 2,
    { timeout: 30000 },
  )
  check('代理页渲染真实核心的代理组卡片', groupCards !== null)

  await page.goto(`${assets.url}/#/rules`)
  const rulesVisible = await waitFor(
    () => page.evaluate(`document.body.innerText.includes('example.com')`),
    { timeout: 15000 },
  )
  check('规则页显示真实核心的规则', rulesVisible !== null)

  await page.goto(`${assets.url}/#/settings?section=backend`)
  const coreLink = await waitFor(
    () =>
      page.evaluate(
        `Boolean(document.querySelector(${JSON.stringify(`a[href="${CORE_URL[kind]}"]`)}))`,
      ),
    { timeout: 30000 },
  )
  check('设置页显示对应核心的链接', coreLink !== null)

  const hasSetting = (key) =>
    page.evaluate(
      `Boolean(document.querySelector(${JSON.stringify(`[data-setting-key="${KEY_PREFIX}.${key}"]`)}))`,
    )

  if (kind === 'concord') {
    for (const key of CONCORD_PRESENT) {
      check(
        `可用的设置项 ${key}`,
        (await waitFor(() => hasSetting(key), { timeout: 10000 })) !== null,
      )
    }

    await sleep(300)

    for (const key of CONCORD_ABSENT) {
      check(`不支持的设置项 ${key} 已隐藏`, (await hasSetting(key)) === false)
    }
  } else {
    check(
      'mihomo 的核心操作仍可用',
      (await waitFor(() => hasSetting('upgradeCore'), { timeout: 10000 })) !== null,
    )
    check(
      'mihomo 的自定义核心更新检查地址可见',
      (await waitFor(() => hasSetting('customCoreUpdateCheckUrl'), { timeout: 10000 })) !== null,
    )
  }

  console.log('\n全部通过')
} catch (error) {
  exitCode = 1
  console.error(`\n核心检查失败: ${error.message}`)

  if (stderr.trim() || stdout.trim()) {
    console.error(`\n核心日志尾部:\n${logs()}`)
  }
} finally {
  try {
    await page?.close()
    browser?.close()
    await chrome?.close()
    await assets?.close()
  } catch {}

  await stopCore().catch(() => {})
  await rm(home, { recursive: true, force: true }).catch(() => {})
}

if (exitCode === 0) {
  console.log(`\n${results.filter((result) => result.ok).length}/${results.length} 项通过`)
}

process.exitCode = exitCode

function checkArray(name, value, predicate) {
  check(name, Array.isArray(value) && value.some(predicate))
}
