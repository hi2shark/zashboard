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

const installBrowserErrorCapture = (page) =>
  page.call('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      window.__concordBrowserErrors = { console: [], page: [], unhandledRejection: [] };
      const serialize = (value) => {
        if (value instanceof Error) return value.stack || value.message;
        if (typeof value === 'string') return value;
        try { return JSON.stringify(value); } catch { return String(value); }
      };
      for (const method of ['error', 'warn']) {
        const original = console[method].bind(console);
        console[method] = (...args) => {
          window.__concordBrowserErrors.console.push({ method, message: args.map(serialize).join(' ') });
          original(...args);
        };
      }
      addEventListener('error', (event) => {
        if (event.message) window.__concordBrowserErrors.page.push(event.message);
      });
      addEventListener('unhandledrejection', (event) => {
        window.__concordBrowserErrors.unhandledRejection.push(serialize(event.reason));
      });
    })()`,
  })

const resetBrowserErrorCapture = (page) =>
  page.evaluate(`window.__concordBrowserErrors = { console: [], page: [], unhandledRejection: [] }`)

const readBrowserErrors = (page) =>
  page.evaluateJson('JSON.stringify(window.__concordBrowserErrors)')

const assertNoBrowserErrors = (errors, label) => {
  assert.deepEqual(errors.unhandledRejection, [], `${label}: 不应出现未处理的 Promise 拒绝`)
  assert.deepEqual(errors.page, [], `${label}: 不应出现页面运行错误`)
  assert.deepEqual(
    errors.console.filter((entry) => /duplicate|already exists|vue warn/i.test(entry.message)),
    [],
    `${label}: 不应出现重复 key / Vue 警告`,
  )
}

const openConnectionsTable = async (mock, { columns = ['close', 'host', 'connectTime'] } = {}) => {
  const page = await browser.newPage({ width: 1600, height: 1000 })
  const backend = {
    uuid: 'concord-connections',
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
    'config/connection-display-style': 'table',
    'config/connection-table-columns': JSON.stringify(columns),
    'config/table-grouping': '[]',
    'config/table-expanded': '{}',
    'config/table-column-pinning': '{}',
    'config/quick-filter-enabled': 'false',
  }

  try {
    await installBrowserErrorCapture(page)
    await page.call('Page.addScriptToEvaluateOnNewDocument', {
      source: `localStorage.clear();
      ${Object.entries(storedSettings)
        .map(
          ([key, value]) =>
            `localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(value)});`,
        )
        .join('\n      ')}`,
    })
    await page.goto(`${assets.url}/#/connections`)

    assert.notEqual(
      await waitFor(
        () =>
          page.evaluate(
            `location.hash === '#/connections' && Boolean(document.querySelector('.base-container table')) &&
              document.querySelector('[role="tab"][data-value="activeConnections"]')?.getAttribute('aria-selected') === 'true'`,
          ),
        { timeout: 30000 },
      ),
      null,
      'concord: 连接页 TABLE 视图没有打开',
    )

    return page
  } catch (error) {
    await page.close()
    throw error
  }
}

const readConnectionRows = (page) =>
  page.evaluateJson(`JSON.stringify([...document.querySelectorAll('.base-container table tbody tr')]
    .filter((row) => row.cells.length > 1)
    .map((row) => ({
      host: row.cells[1]?.innerText.trim() || '',
      text: row.innerText,
      cells: [...row.cells].map((cell) => cell.innerText.trim()),
      hasClose: Boolean(row.querySelector('td:first-child button svg')),
      closeButtons: row.querySelectorAll('td:first-child button').length,
      dimmed: row.classList.contains('opacity-60'),
      dragging: row.classList.contains('cursor-grabbing'),
    })))`)

const waitForConnectionRows = (page, count) =>
  waitFor(async () => (await readConnectionRows(page)).length === count, { timeout: 10000 })

const syncConnectionSnapshot = async (mock, page, count) => {
  mock.sendConnectionsSnapshot()
  assert.notEqual(
    await waitForConnectionRows(page, count),
    null,
    `concord: WS 快照后应有 ${count} 条连接`,
  )
}

const boxOf = (page, expression) =>
  page.evaluateJson(`(() => {
    const element = ${expression};
    if (!element || element.disabled) return 'null';
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height) return 'null';
    return JSON.stringify({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, width: rect.width, height: rect.height });
  })()`)

const connectionRowCloseBox = (page, host) =>
  boxOf(
    page,
    `[...document.querySelectorAll('.base-container table tbody tr')]
      .find((row) => row.cells.length > 1 && row.cells[1]?.innerText.trim() === ${JSON.stringify(host)})
      ?.querySelector('td:first-child button')`,
  )

/*
 * Close-All 没有 aria-label,也不能靠图标 path 或翻译文案定位。
 * ConnectionCtrl 的表格按钮组是顶部控件里最后一组直接子按钮,最后一个就是 Close-All。
 */
const closeAllBox = (page) =>
  boxOf(
    page,
    `(() => {
      const controls = document.querySelector('[role="tablist"]')?.parentElement;
      if (!controls) return null;
      const directButtons = [...controls.children].flatMap((child) =>
        child.matches('button') ? [child] : [...child.querySelectorAll(':scope > button')],
      );
      const button = directButtons.at(-1);
      if (!button || button.disabled || button.hasAttribute('aria-label') ||
          button.hasAttribute('aria-labelledby') || button.innerText.trim() || !button.querySelector('svg')) return null;
      return button;
    })()`,
  )

const clickBox = async (page, box, label) => {
  assert.ok(box, `找不到 ${label}`)
  await page.click(box.x, box.y)
}

const clickTab = async (page, value) => {
  await clickBox(
    page,
    await boxOf(page, `document.querySelector('[role="tab"][data-value="${value}"]')`),
    `${value} tab`,
  )
  assert.notEqual(
    await waitFor(
      () =>
        page.evaluate(
          `document.querySelector('[role="tab"][data-value="${value}"]')?.getAttribute('aria-selected') === 'true'`,
        ),
      { timeout: 5000 },
    ),
    null,
    `concord: 没有切换到 ${value}`,
  )
}

const clickCloseAll = async (page) => {
  const box = await closeAllBox(page)
  await clickBox(page, box, 'ConnectionCtrl 右上角 Close-All')
  return box
}

const waitForDeleteRequest = (mock, predicate) =>
  waitFor(() => mock.control.connectionDeleteRequests.some(predicate), { timeout: 10000 })

const setConnectionFilter = async (page, value) => {
  await page.evaluate(`(() => {
    const input = document.querySelector('input[placeholder*="earch"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`)
}

const assertBulkDeleteOnly = (requests, label) => {
  assert.equal(requests.length, 1, `${label}: Close-All 应只发送一次批量 DELETE`)
  assert.deepEqual(
    {
      method: requests[0].method,
      path: requests[0].path,
      id: requests[0].id,
      status: requests[0].status,
    },
    { method: 'DELETE', path: '/connections', id: null, status: 204 },
    `${label}: Close-All 应发送 DELETE /connections,不能按 id 逐个删除`,
  )
}

const runSingleConnectionDeleteCase = async () => {
  const mock = await createMockServer({ core: 'concord', groups: 2, nodes: 2, connections: 0 })
  const page = await openConnectionsTable(mock)

  try {
    mock.createConnections(2)
    await syncConnectionSnapshot(mock, page, 2)
    mock.control.connectionTickEnabled = false
    mock.control.connectionDeleteRequests = []
    await resetBrowserErrorCapture(page)

    await clickBox(page, await connectionRowCloseBox(page, 'connection-1.example:443'), '第一行 ×')
    assert.notEqual(
      await waitForDeleteRequest(mock, (request) => request.id === '1'),
      null,
      'concord: 行 × 没有发送 DELETE /connections/1',
    )
    assert.deepEqual(
      mock.control.connectionDeleteRequests.map(({ method, path, id, status }) => ({
        method,
        path,
        id,
        status,
      })),
      [{ method: 'DELETE', path: '/connections/1', id: '1', status: 204 }],
    )
    assert.deepEqual(
      mock.activeConnections.map((connection) => connection.id),
      ['2'],
    )
    await syncConnectionSnapshot(mock, page, 1)
    assert.deepEqual(
      (await readConnectionRows(page)).map((row) => row.host),
      ['connection-2.example:443'],
      'concord: 删除后该行应消失,另一行应保留',
    )
    assertNoBrowserErrors(await readBrowserErrors(page), '单行删除')

    console.log('✓ concord: 行 × 按 id 删除连接')
  } finally {
    await page.close()
    await mock.close()
  }
}

const runCloseAllDeleteCase = async () => {
  const mock = await createMockServer({ core: 'concord', groups: 2, nodes: 2, connections: 0 })
  const page = await openConnectionsTable(mock)

  try {
    mock.createConnections(3)
    await syncConnectionSnapshot(mock, page, 3)
    mock.control.connectionTickEnabled = false
    mock.control.connectionDeleteRequests = []
    await resetBrowserErrorCapture(page)

    await clickCloseAll(page)
    assert.notEqual(
      await waitForDeleteRequest(mock, (request) => request.path === '/connections'),
      null,
      'concord: Close-All 没有发送批量 DELETE',
    )
    assertBulkDeleteOnly(mock.control.connectionDeleteRequests, 'Close-All')
    assert.equal(mock.activeConnections.length, 0, 'concord: 批量 DELETE 应清空活跃连接')
    await syncConnectionSnapshot(mock, page, 0)
    assertNoBrowserErrors(await readBrowserErrors(page), '批量删除')

    console.log('✓ concord: Close-All 发送一次批量 DELETE 并清空连接')
  } finally {
    await page.close()
    await mock.close()
  }
}

const runRestartIDReuseCase = async (replacementCount) => {
  const label = replacementCount === 3 ? '完整复用' : '部分复用'
  const mock = await createMockServer({ core: 'concord', groups: 2, nodes: 2, connections: 0 })
  const page = await openConnectionsTable(mock)

  try {
    mock.createConnections(3)
    await syncConnectionSnapshot(mock, page, 3)
    mock.control.connectionTickEnabled = false
    const originalStarts = mock.activeConnections.map((connection) => connection.start)
    mock.control.connectionDeleteRequests = []
    await resetBrowserErrorCapture(page)

    await clickCloseAll(page)
    assert.notEqual(
      await waitForDeleteRequest(mock, (request) => request.path === '/connections'),
      null,
      `concord: ${label}: 关闭旧连接失败`,
    )
    assertBulkDeleteOnly(mock.control.connectionDeleteRequests, `${label}: 关闭旧连接`)
    await syncConnectionSnapshot(mock, page, 0)

    mock.createConnections(replacementCount, { startId: 1 })
    const replacementStarts = mock.activeConnections.map((connection) => connection.start)
    assert.equal(new Set(replacementStarts).size, replacementCount, `${label}: 新连接 start 应唯一`)
    assert.ok(
      replacementStarts.every((start) => start > originalStarts.at(-1)),
      `${label}: 同 id 新生命周期应有更晚的 start`,
    )
    await syncConnectionSnapshot(mock, page, replacementCount)

    const activeRows = await readConnectionRows(page)
    assert.equal(activeRows.length, replacementCount)
    assert.ok(
      activeRows.every((row) => row.hasClose && !row.dimmed),
      `${label}: ACTIVE 每行都应有 ×`,
    )

    await clickTab(page, 'allConnections')
    // ALL 保留 3 条旧关闭历史,再追加复用 id 的新活跃连接;等两张表完成合并,
    // 不能把切 tab 后短暂仍显示 ACTIVE 的帧当成最终结果。
    assert.notEqual(
      await waitForConnectionRows(page, replacementCount + 3),
      null,
      `${label}: ALL 应同时显示旧关闭历史和新活跃连接`,
    )
    const allRows = await readConnectionRows(page)
    const allActiveRows = allRows.filter((row) => row.hasClose)
    assert.equal(allActiveRows.length, replacementCount, `${label}: ALL 应保留所有新活跃连接`)
    assert.ok(
      allActiveRows.every((row) => !row.dimmed),
      `${label}: ALL 中的新活跃连接不能被旧关闭记录 dimmed`,
    )
    assertNoBrowserErrors(await readBrowserErrors(page), `${label}: ALL`)

    await clickTab(page, 'activeConnections')
    mock.control.connectionDeleteRequests = []
    await clickCloseAll(page)
    assert.notEqual(
      await waitForDeleteRequest(mock, (request) => request.path === '/connections'),
      null,
      `${label}: 复用 id 后 Close-All 不应跳过连接`,
    )
    assertBulkDeleteOnly(mock.control.connectionDeleteRequests, `${label}: 复用 id 后 Close-All`)
    assert.equal(mock.activeConnections.length, 0)
    await syncConnectionSnapshot(mock, page, 0)
    assertNoBrowserErrors(await readBrowserErrors(page), `${label}: 复用 id 后 Close-All`)

    console.log(`✓ concord: 顺序重启 id ${label}(1…${replacementCount}),ALL 无旧行/dim/重复 key`)
  } finally {
    await page.close()
    await mock.close()
  }
}

const runSameTickRestartIDReuseCase = async () => {
  const label = '同快照重启复用 id'
  const mock = await createMockServer({ core: 'concord', groups: 2, nodes: 2, connections: 0 })
  const page = await openConnectionsTable(mock, { columns: ['close', 'host', 'dlSpeed'] })

  try {
    const originalConnections = mock.createConnections(3).map((connection, index) => {
      connection.download = 1_000_000 * (index + 1)
      connection.upload = 100_000 * (index + 1)
      return connection
    })
    await syncConnectionSnapshot(mock, page, 3)
    mock.control.connectionTickEnabled = false
    mock.control.connectionDeleteRequests = []
    await resetBrowserErrorCapture(page)

    const replacementConnections = mock.setActiveConnections(
      originalConnections.map((connection, index) => ({
        ...connection,
        metadata: {
          ...connection.metadata,
          host: `restarted-${connection.id}.example`,
        },
        download: index * 100,
        upload: index * 10,
      })),
    )
    assert.ok(
      replacementConnections.every(
        (connection, index) => connection.start > originalConnections[index].start,
      ),
      `${label}: 新连接应具有更晚的 start`,
    )

    // 不发送 connections: [];旧连接只能由这一帧里的同 id 替换逻辑进入 closedBatch。
    mock.sendConnectionsSnapshot()
    assert.notEqual(
      await waitFor(
        async () =>
          JSON.stringify((await readConnectionRows(page)).map((row) => row.host).sort()) ===
          JSON.stringify([
            'restarted-1.example:443',
            'restarted-2.example:443',
            'restarted-3.example:443',
          ]),
        { timeout: 10000 },
      ),
      null,
      `${label}: ACTIVE 没有更新为新 host`,
    )
    const activeRows = await readConnectionRows(page)
    assert.equal(activeRows.length, 3, `${label}: ACTIVE 应只显示 3 条新连接`)
    assert.deepEqual(
      activeRows.map((row) => row.host).sort(),
      ['restarted-1.example:443', 'restarted-2.example:443', 'restarted-3.example:443'],
      `${label}: ACTIVE 应显示新 host`,
    )
    assert.ok(
      activeRows.every((row) => row.hasClose && !row.dimmed),
      `${label}: ACTIVE 新连接应有 × 且不能 dimmed`,
    )
    assert.ok(
      activeRows.every((row) => row.cells[2] && !row.cells[2].includes('-')),
      `${label}: 计数器重置后 dlSpeed 不应为负数`,
    )

    await clickTab(page, 'allConnections')
    assert.notEqual(
      await waitForConnectionRows(page, 6),
      null,
      `${label}: ALL 应显示 3 条旧关闭连接和 3 条新活跃连接`,
    )
    const allRows = await readConnectionRows(page)
    const closedRows = allRows.filter((row) => !row.hasClose)
    const newActiveRows = allRows.filter((row) => row.hasClose)
    assert.equal(closedRows.length, 3, `${label}: ALL 应保留 3 条旧关闭连接`)
    assert.equal(newActiveRows.length, 3, `${label}: ALL 应显示 3 条新活跃连接`)
    assert.deepEqual(
      closedRows.map((row) => row.host).sort(),
      ['connection-1.example:443', 'connection-2.example:443', 'connection-3.example:443'],
      `${label}: ALL 应保留旧 host`,
    )
    assert.deepEqual(
      newActiveRows.map((row) => row.host).sort(),
      ['restarted-1.example:443', 'restarted-2.example:443', 'restarted-3.example:443'],
      `${label}: ALL 应显示新 host`,
    )
    assert.ok(
      closedRows.every((row) => row.dimmed),
      `${label}: 旧连接应 dimmed`,
    )
    assert.ok(
      newActiveRows.every((row) => !row.dimmed),
      `${label}: 同 id 新连接不能被旧关闭记录 dimmed`,
    )

    await clickTab(page, 'activeConnections')
    await clickCloseAll(page)
    assert.notEqual(
      await waitForDeleteRequest(mock, (request) => request.path === '/connections'),
      null,
      `${label}: Close-All 没有发送批量 DELETE`,
    )
    assertBulkDeleteOnly(mock.control.connectionDeleteRequests, label)
    assert.equal(mock.activeConnections.length, 0, `${label}: Close-All 应清空 3 条活跃连接`)
    await syncConnectionSnapshot(mock, page, 0)
    const errors = await readBrowserErrors(page)
    assertNoBrowserErrors(errors, label)
    assert.deepEqual(errors.console, [], `${label}: 不应出现 console / Vue 错误`)

    console.log(`✓ concord: ${label},ACTIVE/ALL/速率重置/Close-All 均正确`)
  } finally {
    await page.close()
    await mock.close()
  }
}

const runFilteredBatchCloseCase = async () => {
  const label = '筛选批量关闭'
  const mock = await createMockServer({ core: 'concord', groups: 2, nodes: 2, connections: 0 })
  const page = await openConnectionsTable(mock)

  try {
    const hosts = ['alpha-1.example', 'alpha-2.example', 'beta-3.example']
    mock.createConnections(3)
    mock.setActiveConnections(
      mock.activeConnections.map((connection, index) => ({
        ...connection,
        metadata: { ...connection.metadata, host: hosts[index] },
      })),
    )
    await syncConnectionSnapshot(mock, page, 3)
    mock.control.connectionTickEnabled = false
    mock.control.connectionDeleteRequests = []
    await resetBrowserErrorCapture(page)

    await setConnectionFilter(page, 'alpha')
    assert.notEqual(
      await waitForConnectionRows(page, 2),
      null,
      `${label}: alpha 筛选应显示 2 条连接`,
    )

    mock.control.connectionDeleteStatus = 405
    await clickCloseAll(page)
    assert.notEqual(
      await waitFor(() => mock.control.connectionDeleteRequests.length === 2, { timeout: 10000 }),
      null,
      `${label}: 失败路径应按 id 发送 2 个 DELETE`,
    )
    await sleep(250)
    assert.deepEqual(
      mock.control.connectionDeleteRequests.map(({ method, path, id, status }) => ({
        method,
        path,
        id,
        status,
      })),
      [
        { method: 'DELETE', path: '/connections/1', id: '1', status: 405 },
        { method: 'DELETE', path: '/connections/2', id: '2', status: 405 },
      ],
      `${label}: 失败路径只能按 id 删除 1 和 2`,
    )
    const toasts = await page.evaluateJson(`JSON.stringify(
      [...document.querySelectorAll('.app-toast[data-toast-type="error"]')]
        .map((toast) => toast.innerText))`)
    assert.equal(toasts.length, 1, `${label}: 两个失败应汇总成一个错误 toast`)
    assert.ok(toasts[0].includes('(2/2)'), `${label}: 错误 toast 应包含 (2/2)`)
    assert.equal(mock.activeConnections.length, 3, `${label}: 失败后 mock 应保留全部 3 条连接`)
    const failureErrors = await readBrowserErrors(page)
    assertNoBrowserErrors(failureErrors, `${label}: 失败`)

    mock.control.connectionDeleteStatus = 0
    mock.control.connectionDeleteRequests = []
    await clickCloseAll(page)
    assert.notEqual(
      await waitFor(() => mock.control.connectionDeleteRequests.length === 2, { timeout: 10000 }),
      null,
      `${label}: 成功路径应按 id 发送 2 个 DELETE`,
    )
    assert.deepEqual(
      mock.control.connectionDeleteRequests.map(({ method, path, id, status }) => ({
        method,
        path,
        id,
        status,
      })),
      [
        { method: 'DELETE', path: '/connections/1', id: '1', status: 204 },
        { method: 'DELETE', path: '/connections/2', id: '2', status: 204 },
      ],
      `${label}: 成功路径只能按 id 删除 1 和 2`,
    )
    assert.deepEqual(
      mock.activeConnections.map((connection) => connection.id),
      ['3'],
      `${label}: mock 应只保留未匹配的 id 3`,
    )

    await setConnectionFilter(page, '')
    await syncConnectionSnapshot(mock, page, 1)
    assert.deepEqual(
      (await readConnectionRows(page)).map((row) => row.host),
      ['beta-3.example:443'],
      `${label}: 清除筛选后的 ACTIVE 应只显示 beta-3.example:443`,
    )
    assertNoBrowserErrors(await readBrowserErrors(page), label)

    console.log('✓ concord: 筛选 Close-All 的 405 汇总 toast 与成功逐 id 删除')
  } finally {
    await page.close()
    await mock.close()
  }
}

const runBulkDeleteErrorCase = async () => {
  const mock = await createMockServer({ core: 'concord', groups: 2, nodes: 2, connections: 0 })
  const page = await openConnectionsTable(mock)

  try {
    mock.createConnections(3)
    await syncConnectionSnapshot(mock, page, 3)
    mock.control.connectionTickEnabled = false
    mock.control.connectionDeleteRequests = []
    await resetBrowserErrorCapture(page)

    const response = await fetch(`${mock.url}/__mock/control`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connectionDeleteStatus: 405 }),
    })
    assert.equal(response.status, 200, 'concord: mock control 接口应可配置 DELETE 失败状态')

    await clickCloseAll(page)
    assert.notEqual(
      await waitForDeleteRequest(
        mock,
        (request) => request.path === '/connections' && request.status === 405,
      ),
      null,
      'concord: 批量 DELETE 405 没有到达 mock',
    )
    assert.notEqual(
      await waitFor(
        () =>
          page.evaluate(`Boolean(document.querySelector('.app-toast[data-toast-type="error"]'))`),
        { timeout: 10000 },
      ),
      null,
      'concord: 批量 DELETE 405 应显示错误 toast',
    )
    await sleep(250)
    assert.equal(mock.activeConnections.length, 3, 'concord: 失败的批量 DELETE 不应修改 mock 状态')
    assert.equal(
      (await readConnectionRows(page)).length,
      3,
      'concord: 失败的批量 DELETE 不应清空表格',
    )
    const errors = await readBrowserErrors(page)
    assert.deepEqual(errors.unhandledRejection, [], 'concord: 批量 DELETE 405 不应产生未处理拒绝')
    assert.deepEqual(errors.page, [], 'concord: 批量 DELETE 405 不应产生页面运行错误')

    console.log('✓ concord: 批量 DELETE 405 显示错误 toast,零 unhandledrejection')
  } finally {
    await page.close()
    await mock.close()
  }
}

const runRowCloseDragCase = async () => {
  const mock = await createMockServer({ core: 'concord', groups: 2, nodes: 2, connections: 0 })
  const page = await openConnectionsTable(mock)

  try {
    mock.createConnections(3)
    await syncConnectionSnapshot(mock, page, 3)
    mock.control.connectionTickEnabled = false
    mock.control.connectionDeleteRequests = []
    await resetBrowserErrorCapture(page)

    const box = await connectionRowCloseBox(page, 'connection-2.example:443')
    assert.ok(box, '找不到第二行 ×')
    await page.call('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: box.x,
      y: box.y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    })
    await page.call('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: box.x + 5,
      y: box.y,
      button: 'left',
      buttons: 1,
    })
    await page.call('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: box.x + 5,
      y: box.y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    })

    assert.notEqual(
      await waitForDeleteRequest(mock, (request) => request.id === '2'),
      null,
      'concord: × 上按下并移动 5px 后仍应删除正确连接',
    )
    assert.deepEqual(
      mock.activeConnections.map((connection) => connection.id),
      ['1', '3'],
    )
    const dragState = await page.evaluateJson(`JSON.stringify({
      draggingContainer: Boolean(document.querySelector('.base-container.select-none')),
      draggingRows: document.querySelectorAll('.base-container table tbody tr.cursor-grabbing').length,
      scrollLeft: document.querySelector('.base-container')?.scrollLeft || 0,
      scrollTop: document.querySelector('.base-container')?.scrollTop || 0,
    })`)
    assert.deepEqual(
      dragState,
      { draggingContainer: false, draggingRows: 0, scrollLeft: 0, scrollTop: 0 },
      'concord: 行 × 的 mousedown 不应触发表格拖拽',
    )
    await syncConnectionSnapshot(mock, page, 2)
    assertNoBrowserErrors(await readBrowserErrors(page), '行 × 移动后点击')

    console.log('✓ concord: 行 × 按下移动 5px 仍删除正确连接且不触发表格拖拽')
  } finally {
    await page.close()
    await mock.close()
  }
}

const runGroupedTableModelCase = async () => {
  const mock = await createMockServer({ core: 'concord', groups: 2, nodes: 2, connections: 0 })
  const page = await openConnectionsTable(mock, { columns: ['close', 'host', 'sourcePort'] })

  const hostHeaderExpression = `[...document.querySelectorAll('.base-container table thead th')]
    .find((header) => header.innerText.trim() === 'Host')`
  const groupRowExpression = `[...document.querySelectorAll('.base-container table tbody tr')]
    .find((row) => row.innerText.includes('grouped.example') && /\\(\\d+\\)/.test(row.innerText) &&
      !row.querySelector('td:first-child button'))`
  const readVirtualRows = () =>
    page.evaluateJson(`JSON.stringify((() => {
      const scroller = document.querySelector('.base-container');
      return {
        scrollTop: scroller?.scrollTop || 0,
        scrollHeight: scroller?.scrollHeight || 0,
        clientHeight: scroller?.clientHeight || 0,
        rows: [...document.querySelectorAll('.base-container table tbody tr')]
          .filter((row) => row.cells.length > 1 && row.querySelector('button'))
          .map((row) => row.cells[row.cells.length - 1]?.innerText.trim() || ''),
      };
    })())`)

  try {
    mock.createConnections(120, { metadata: { host: 'grouped.example' } })
    mock.sendConnectionsSnapshot()
    assert.notEqual(
      await waitFor(async () => (await readVirtualRows()).rows.length > 0, { timeout: 10000 }),
      null,
      'concord: 120 条连接没有渲染到虚拟表格',
    )
    mock.control.connectionTickEnabled = false
    await resetBrowserErrorCapture(page)

    const groupButton = await boxOf(page, `${hostHeaderExpression}?.querySelector('button')`)
    await clickBox(page, groupButton, 'Host 表头分组按钮')
    assert.notEqual(
      await waitFor(async () => Boolean(await boxOf(page, groupRowExpression)), { timeout: 5000 }),
      null,
      'concord: Host 分组没有生成分组行',
    )
    await page.evaluate(
      'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))',
    )

    // 无论 Tanstack 默认展开还是收起,都先切到收起再显式展开,稳定覆盖真实展开路径。
    if ((await readVirtualRows()).rows.length > 0) {
      await clickBox(page, await boxOf(page, groupRowExpression), 'Host 分组行')
      assert.notEqual(
        await waitFor(async () => (await readVirtualRows()).rows.length === 0, { timeout: 5000 }),
        null,
        'concord: Host 分组行点击后没有收起',
      )
    }
    await clickBox(page, await boxOf(page, groupRowExpression), 'Host 分组行')
    assert.notEqual(
      await waitFor(async () => (await readVirtualRows()).rows.length > 0, { timeout: 5000 }),
      null,
      'concord: Host 分组行点击后没有展开',
    )

    const sortIconCount = await page.evaluate(
      `${hostHeaderExpression}?.querySelectorAll('svg').length`,
    )
    await clickBox(page, await boxOf(page, hostHeaderExpression), 'Host 表头')
    assert.notEqual(
      await waitFor(
        async () =>
          (await page.evaluate(`${hostHeaderExpression}?.querySelectorAll('svg').length`)) >
          sortIconCount,
        { timeout: 5000 },
      ),
      null,
      'concord: 点击 Host 表头没有切换排序',
    )

    const pinButton = await boxOf(
      page,
      `${hostHeaderExpression}?.querySelector('button:last-child')`,
    )
    await clickBox(page, pinButton, 'Host 表头固定按钮')
    assert.notEqual(
      await waitFor(
        () => page.evaluate(`${hostHeaderExpression}?.classList.contains('pinned-td')`),
        { timeout: 5000 },
      ),
      null,
      'concord: Host 列没有固定',
    )

    const beforeScroll = await readVirtualRows()
    assert.ok(beforeScroll.rows.length > 0, 'concord: 展开分组后没有渲染连接行')
    assert.ok(
      beforeScroll.scrollHeight > beforeScroll.clientHeight,
      'concord: 120 条连接没有形成可虚拟滚动的表格高度',
    )
    await page.evaluate(`(() => {
      const scroller = document.querySelector('.base-container');
      scroller.scrollTop = scroller.scrollHeight;
      scroller.dispatchEvent(new Event('scroll'));
    })()`)
    assert.notEqual(
      await waitFor(
        async () => {
          const current = await readVirtualRows()
          const previous = new Set(beforeScroll.rows)
          return (
            current.scrollTop > 0 &&
            current.rows.length > 0 &&
            current.rows.some((row) => !previous.has(row))
          )
        },
        { timeout: 5000 },
      ),
      null,
      'concord: 滚动后虚拟行没有更新',
    )

    const errors = await readBrowserErrors(page)
    assertNoBrowserErrors(errors, '分组/排序/固定/虚拟滚动')
    assert.deepEqual(errors.console, [], 'concord: 表格模型操作不应产生 console / Vue 警告')

    console.log('✓ concord: Host 分组/展开/排序/固定与虚拟滚动')
  } finally {
    await page.close()
    await mock.close()
  }
}

const runNestedGroupingCollisionCase = async () => {
  const mock = await createMockServer({ core: 'concord', groups: 2, nodes: 2, connections: 0 })
  const page = await openConnectionsTable(mock, {
    columns: ['close', 'process', 'rule', 'sourcePort'],
  })
  const headerExpression = (
    label,
  ) => `[...document.querySelectorAll('.base-container table thead th')]
    .find((header) => header.innerText.trim() === ${JSON.stringify(label)})`
  const groupRowExpression = (
    label,
  ) => `[...document.querySelectorAll('.base-container table tbody tr')]
    .find((row) => !row.querySelector('button') &&
      row.innerText.replace(/\\s+/g, ' ').trim() === ${JSON.stringify(label)})`
  const readRows = () =>
    page.evaluateJson(`JSON.stringify([...document.querySelectorAll('.base-container table tbody tr')]
      .filter((row) => row.cells.length > 1)
      .map((row) => {
        const text = row.innerText.replace(/\\s+/g, ' ').trim();
        return {
          text,
          group: !row.querySelector('button') && /\\(\\d+\\)/.test(text),
          leaf: Boolean(row.querySelector('button')),
          value: row.cells[row.cells.length - 1]?.innerText.trim() || '',
        };
      }))`)
  const waitForGroups = (labels) =>
    waitFor(
      async () => {
        const rendered = new Set(
          (await readRows()).filter((row) => row.group).map((row) => row.text),
        )
        return labels.every((label) => rendered.has(label))
      },
      { timeout: 5000 },
    )

  try {
    const [first, second] = mock.createConnections(2)
    mock.setActiveConnections([
      {
        ...first,
        id: 'collision-a',
        rule: 'z',
        rulePayload: '',
        metadata: { ...first.metadata, host: 'collision-a.example', process: 'x>rule:y' },
      },
      {
        ...second,
        id: 'collision-b',
        rule: 'y>rule:z',
        rulePayload: '',
        metadata: { ...second.metadata, host: 'collision-b.example', process: 'x' },
      },
    ])
    mock.sendConnectionsSnapshot()
    assert.notEqual(
      await waitFor(async () => (await readRows()).filter((row) => row.leaf).length === 2, {
        timeout: 10000,
      }),
      null,
      'concord: 多级分组碰撞夹具没有加载',
    )
    mock.control.connectionTickEnabled = false
    await resetBrowserErrorCapture(page)

    for (const label of ['Process', 'Rule']) {
      await clickBox(
        page,
        await boxOf(page, `${headerExpression(label)}?.querySelector('button')`),
        `${label} 表头分组按钮`,
      )
    }

    const roots = ['x>rule:y (1)', 'x (1)']
    const nested = ['z (1)', 'y>rule:z (1)']
    assert.notEqual(await waitForGroups(roots), null, 'concord: Process 分组路径没有分别渲染')
    for (const label of roots) {
      await clickBox(page, await boxOf(page, groupRowExpression(label)), `${label} 分组行`)
    }
    assert.notEqual(await waitForGroups(nested), null, 'concord: Rule 子分组路径发生碰撞或丢失')
    for (const label of nested) {
      await clickBox(page, await boxOf(page, groupRowExpression(label)), `${label} 子分组行`)
    }
    assert.notEqual(
      await waitFor(async () => (await readRows()).filter((row) => row.leaf).length === 2, {
        timeout: 5000,
      }),
      null,
      'concord: 展开两条碰撞路径后没有显示正确数量的叶子行',
    )

    const rows = await readRows()
    assert.deepEqual(
      rows
        .filter((row) => row.group)
        .map((row) => row.text)
        .sort(),
      [...roots, ...nested].sort(),
      'concord: 多级分组路径应保持四条不同记录',
    )
    const ownerOf = (index) => {
      for (let cursor = index - 1; cursor >= 0; cursor--) {
        if (rows[cursor].group) return rows[cursor].text
      }
      return null
    }
    const expectedOwners = new Map([
      ['z (1)', 'x>rule:y (1)'],
      ['y>rule:z (1)', 'x (1)'],
    ])
    rows.forEach((row, index) => {
      if (expectedOwners.has(row.text)) {
        assert.equal(
          ownerOf(index),
          expectedOwners.get(row.text),
          `concord: ${row.text} 的父分组路径错误`,
        )
      } else if (row.leaf) {
        assert.equal(
          ownerOf(index),
          row.value === '10000' ? 'z (1)' : 'y>rule:z (1)',
          `concord: 叶子 ${row.value} 归属的碰撞路径错误`,
        )
      }
    })
    assert.deepEqual(
      rows
        .filter((row) => row.leaf)
        .map((row) => row.value)
        .sort(),
      ['10000', '10001'],
      'concord: 两条路径应各自显示正确叶子',
    )

    const errors = await readBrowserErrors(page)
    assertNoBrowserErrors(errors, '多级分组路径碰撞')
    assert.deepEqual(errors.console, [], 'concord: 多级分组不应产生重复 key / Vue / console 错误')

    console.log('✓ concord: 多级 Process/Rule 分组路径碰撞与叶子归属')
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
  await runSingleConnectionDeleteCase()
  await runCloseAllDeleteCase()
  await runRestartIDReuseCase(3)
  await runRestartIDReuseCase(4)
  await runSameTickRestartIDReuseCase()
  await runFilteredBatchCloseCase()
  await runBulkDeleteErrorCase()
  await runRowCloseDragCase()
  await runGroupedTableModelCase()
  await runNestedGroupingCollisionCase()
  console.log('CONCORD_CHECK_OK')
} finally {
  browser.close()
  await chrome.close()
  await assets.close()
}
