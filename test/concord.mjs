// pnpm build && pnpm test:concord
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { connectBrowser, sleep, waitFor } from './lib/cdp.mjs'
import { launchChrome } from './lib/chrome.mjs'
import { DIST_DIR } from './lib/harness.mjs'
import { findFreePort } from './lib/ports.mjs'
import { serveDirectory } from './lib/static-server.mjs'
import { createMockServer } from './mock-server.mjs'

if (!existsSync(join(DIST_DIR, 'index.html'))) {
  throw new Error('dist/ 里没有构建产物,先跑 pnpm build')
}

const KEY_PREFIX = 'backendSettings'
const CORE_URL = {
  concord: 'https://github.com/concord-net/concord',
  mihomo: 'https://github.com/metacubex/mihomo',
}
const CASES = [
  {
    core: 'concord',
    present: [
      'backendSwitch',
      'reloadConfigs',
      'updateConfigs',
      'updateGeoDatabase',
      'flushDNSCache',
      'flushFakeIP',
      'tunMode',
      'allowLan',
    ],
    absent: [
      'upgradeCore',
      'restartCore',
      'ports',
      'tunStack',
      'checkCoreUpgrade',
      'autoUpgradeCore',
    ],
  },
  {
    core: 'mihomo',
    present: [
      'backendSwitch',
      'upgradeCore',
      'restartCore',
      'ports',
      'tunStack',
      'checkCoreUpgrade',
      'reloadConfigs',
      'updateConfigs',
      'updateGeoDatabase',
      'flushDNSCache',
      'flushFakeIP',
      'tunMode',
      'allowLan',
    ],
    absent: [],
  },
]

const assets = await serveDirectory(DIST_DIR)
const debuggingPort = await findFreePort()
const chrome = await launchChrome({ port: debuggingPort })
const browser = await connectBrowser(debuggingPort)

const settingKey = (key) => `[data-setting-key="${KEY_PREFIX}.${key}"]`

const runCase = async ({ core, present, absent }) => {
  const mock = await createMockServer({ core, groups: 3, nodes: 2, connections: 0 })
  const page = await browser.newPage()

  try {
    const backend = {
      uuid: core,
      type: 'clash',
      protocol: 'http',
      host: '127.0.0.1',
      port: String(mock.port),
      password: '',
      secondaryPath: '',
      label: 'test',
    }
    const hasCoreLink = (href) =>
      page.evaluate(`Boolean(document.querySelector(${JSON.stringify(`a[href="${href}"]`)}))`)
    const hasSetting = (key) =>
      page.evaluate(`Boolean(document.querySelector(${JSON.stringify(settingKey(key))}))`)

    await page.call('Page.addScriptToEvaluateOnNewDocument', {
      source: `localStorage.clear();
        localStorage.setItem('setup/api-list', ${JSON.stringify(JSON.stringify([backend]))});
        localStorage.setItem('setup/active-uuid', ${JSON.stringify(core)});`,
    })
    await page.goto(`${assets.url}/#/settings?section=backend`)

    assert.notEqual(
      await waitFor(() => hasCoreLink(CORE_URL[core]), { timeout: 30000 }),
      null,
      `${core}: 没有识别到核心（设置页缺少 ${CORE_URL[core]} 链接）`,
    )

    for (const key of present) {
      assert.notEqual(
        await waitFor(() => hasSetting(key), { timeout: 10000 }),
        null,
        `${core}: 缺少应显示的设置项 ${key}`,
      )
    }

    await sleep(300)

    for (const key of absent) {
      assert.equal(await hasSetting(key), false, `${core}: 不应显示的设置项 ${key} 出现了`)
    }

    console.log(`✓ ${core}: 核心识别与能力开关`)
  } finally {
    await page.close()
    await mock.close()
  }
}

try {
  for (const testCase of CASES) {
    await runCase(testCase)
  }
  console.log('CONCORD_CHECK_OK')
} finally {
  browser.close()
  await chrome.close()
  await assets.close()
}
