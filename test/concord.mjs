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
      'customCoreUpdateCheckUrl',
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
      'customCoreUpdateCheckUrl',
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

const GLOBAL_VISIBILITY_CASES = [
  {
    name: 'global mode shows GLOBAL',
    mode: 'global',
    groups: 3,
    visible: true,
  },
  {
    name: 'global mode shows GLOBAL in a non-all folder',
    mode: 'global',
    groups: 25,
    folderActiveId: 'builtin-strategy',
    visible: true,
  },
  {
    name: 'rule mode hides GLOBAL',
    mode: 'rule',
    groups: 3,
    visible: false,
  },
  {
    name: 'explicit user hide wins in global mode',
    mode: 'global',
    groups: 3,
    hiddenGroups: { GLOBAL: true },
    visible: false,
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

const runGlobalVisibilityCase = async ({
  name,
  mode,
  groups,
  folderActiveId,
  hiddenGroups,
  visible,
}) => {
  const mock = await createMockServer({ core: 'concord', mode, groups, nodes: 2, connections: 0 })
  const page = await browser.newPage()

  try {
    const backend = {
      uuid: 'concord-global-visibility',
      type: 'clash',
      protocol: 'http',
      host: '127.0.0.1',
      port: String(mock.port),
      password: '',
      secondaryPath: '',
      label: 'test',
    }
    const storedSettings = {
      'setup/api-list': JSON.stringify([backend]),
      'setup/active-uuid': backend.uuid,
    }

    if (folderActiveId) {
      storedSettings['config/proxy-folders'] = JSON.stringify({
        folders: [
          {
            id: folderActiveId,
            name: 'folder_builtin_strategy',
            order: 0,
            rules: [{ type: 'auto', value: 'hasGroup' }],
            manualIncludes: [],
          },
        ],
        activeId: folderActiveId,
        seeded: true,
      })
    }

    if (hiddenGroups) {
      storedSettings['config/hidden-group-map'] = JSON.stringify(hiddenGroups)
    }

    await page.call('Page.addScriptToEvaluateOnNewDocument', {
      source: `localStorage.clear();
        ${Object.entries(storedSettings)
          .map(
            ([key, value]) =>
              `localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(value)});`,
          )
          .join('\n        ')}`,
    })
    await page.goto(`${assets.url}/#/proxies`)

    const hasGlobalGroup = () =>
      page.evaluate(`Boolean(document.querySelector('[data-group-name="GLOBAL"]'))`)
    const hasProxyCard = () =>
      page.evaluate(`Boolean(document.querySelector('[data-proxy-page-item]'))`)

    if (visible) {
      assert.notEqual(
        await waitFor(hasGlobalGroup, { timeout: 30000 }),
        null,
        `concord: ${name}: GLOBAL 没有显示`,
      )
    } else {
      assert.notEqual(
        await waitFor(hasProxyCard, { timeout: 30000 }),
        null,
        `concord: ${name}: 代理页没有加载`,
      )
      await sleep(300)
      assert.equal(await hasGlobalGroup(), false, `concord: ${name}: GLOBAL 不应显示`)
    }

    if (folderActiveId) {
      assert.notEqual(
        await waitFor(
          () =>
            page.evaluate(
              `Boolean(document.querySelector('.overflow-y-scroll .sticky.overlay-glass'))`,
            ),
          { timeout: 10000 },
        ),
        null,
        `concord: ${name}: 文件夹模式没有自动启用`,
      )
    }

    console.log(`✓ concord: ${name}`)
  } finally {
    await page.close()
    await mock.close()
  }
}

const runCustomCoreUpdateCase = async () => {
  const mock = await createMockServer({
    core: 'mihomo',
    groups: 2,
    nodes: 2,
    connections: 0,
    coreUpdateAssets: [{ name: 'mihomo-v1.20.0' }],
  })
  const page = await browser.newPage()

  try {
    const backend = {
      uuid: 'mihomo-custom-update',
      type: 'clash',
      protocol: 'http',
      host: '127.0.0.1',
      port: String(mock.port),
      password: '',
      secondaryPath: '',
      label: 'test',
    }
    const customUrl = `${mock.url}/__mock/core-update?case=outdated`
    const storedSettings = {
      'setup/api-list': JSON.stringify([backend]),
      'setup/active-uuid': backend.uuid,
      'config/check-upgrade-core': 'true',
      'config/custom-core-update-check-url': customUrl,
    }
    const inputSelector = `${settingKey('customCoreUpdateCheckUrl')} input`

    await page.call('Page.addScriptToEvaluateOnNewDocument', {
      source: `localStorage.clear();
        ${Object.entries(storedSettings)
          .map(
            ([key, value]) =>
              `localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(value)});`,
          )
          .join('\n        ')}`,
    })
    await page.goto(`${assets.url}/#/settings?section=backend`)

    const hasIndicator = () =>
      page.evaluate(
        `Boolean(document.querySelector('[data-setting-key="backendSettings.backendSwitch"] .indicator-item'))`,
      )
    const hasSetting = (key) =>
      page.evaluate(`Boolean(document.querySelector(${JSON.stringify(settingKey(key))}))`)

    assert.notEqual(
      await waitFor(() => hasSetting('customCoreUpdateCheckUrl'), { timeout: 30000 }),
      null,
      'mihomo: 缺少自定义核心更新检查地址设置',
    )
    assert.notEqual(
      await waitFor(
        () =>
          page.evaluate(
            `document.querySelector(${JSON.stringify(inputSelector)})?.value === ${JSON.stringify(customUrl)}`,
          ),
        { timeout: 10000 },
      ),
      null,
      'mihomo: 自定义核心更新检查地址没有回填',
    )
    assert.notEqual(
      await waitFor(hasIndicator, { timeout: 30000 }),
      null,
      'mihomo: 自定义更新检查地址的提醒没有显示',
    )
    assert.ok(mock.control.coreUpdateRequests >= 1, 'mihomo: 没有请求自定义核心更新检查地址')

    const requestCount = mock.control.coreUpdateRequests
    mock.control.coreUpdateAssets = [{ name: 'mihomo-v1.19.0' }]
    const nextUrl = `${mock.url}/__mock/core-update?case=current`

    await page.evaluate(`(() => {
      const input = document.querySelector(${JSON.stringify(inputSelector)})
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, ${JSON.stringify(nextUrl)})
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)

    assert.notEqual(
      await waitFor(() => mock.control.coreUpdateRequests > requestCount, { timeout: 10000 }),
      null,
      'mihomo: 修改自定义地址后没有重新检查',
    )
    assert.notEqual(
      await waitFor(async () => !(await hasIndicator()), { timeout: 10000 }),
      null,
      'mihomo: 已是最新版本时提醒没有消失',
    )

    console.log('✓ mihomo: 自定义核心更新检查地址')
  } finally {
    await page.close()
    await mock.close()
  }
}

try {
  for (const testCase of CASES) {
    await runCase(testCase)
  }
  for (const testCase of GLOBAL_VISIBILITY_CASES) {
    await runGlobalVisibilityCase(testCase)
  }
  await runCustomCoreUpdateCase()
  console.log('CONCORD_CHECK_OK')
} finally {
  browser.close()
  await chrome.close()
  await assets.close()
}
