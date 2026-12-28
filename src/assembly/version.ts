import DaeLogo from '@/assets/images/dae.jpg'
import HonkLogo from '@/assets/images/honk.svg'
import MetacubexLogo from '@/assets/images/metacubex.jpg'
import { MIHOMO, MIHOMO_CHANNEL } from '@/constant'
import { fetchWithLocalCache } from '@/helper/cache'
import { getRequestErrorMessage } from '@/helper/request-error'
import {
  autoUpgradeCore,
  autoUpgradeDashboard,
  checkUpgradeCore,
  customCoreUpdateCheckUrl,
} from '@/store/settings'
import { activeBackend } from '@/store/setup'
import type { Backend } from '@/types'
import { computed, nextTick, ref, watch } from 'vue'
import { can, core, Core, resetCore } from './backend'
import { fetchCapabilities, resetCapabilities } from './capabilities'
import { driver } from './driver'

export const version = ref()
export const isCoreUpdateAvailable = ref(false)
export const isUIUpdateAvailable = ref(false)
export const zashboardVersion = ref(__APP_VERSION__)

export type BackendProbe = {
  uuid: string
  status: 'probing' | 'connected' | 'failed'
  latency: number
  message: string
}

export const backendProbe = ref<BackendProbe | undefined>()

const detectCore = (versionString: string, hello: string): Core => {
  if (activeBackend.value?.type === 'dae') return Core.Dae
  if (hello.trim().toLowerCase() === 'concord') return Core.Concord
  if (/\bhonk\b/i.test(versionString)) return Core.Honk
  if (!versionString) return Core.Unknown
  return Core.Mihomo
}

export const coreBrand = computed(() => {
  switch (core.value) {
    case Core.Honk:
      return { logo: HonkLogo, url: 'https://github.com/Glassyiris/honk' }
    case Core.Dae:
      return { logo: DaeLogo, url: 'https://github.com/daeuniverse/dae' }
    case Core.Concord:
      return { logo: '', url: 'https://github.com/concord-net/concord' }
    default:
      return {
        logo: MetacubexLogo,
        url: MIHOMO_CHANNEL[mihomo.value?.[0] ?? MIHOMO.Meta].url,
      }
  }
})

export const mihomo = computed<[MIHOMO, string] | undefined>(() => {
  if (core.value !== Core.Mihomo) return undefined

  const match = /(alpha-smart|alpha|beta|meta)-?(\w+)/.exec(version.value)
  switch (match?.[1]) {
    case 'alpha':
      return [MIHOMO.Alpha, match[2] ?? version.value]
    case 'alpha-smart':
      return [MIHOMO.Smart, match[2] ?? version.value]
    case 'meta':
      return [MIHOMO.Meta, match[2] ?? version.value]
    default:
      return [MIHOMO.Meta, version.value]
  }
})

export const coreUpdateCheckUrl = computed(
  () =>
    customCoreUpdateCheckUrl.value.trim() ||
    MIHOMO_CHANNEL[mihomo.value?.[0] ?? MIHOMO.Meta].check_update_url,
)

export const restartCore = () => driver().system.restartCore()

export const upgradeCore = (channel: 'release' | 'alpha' | 'auto') =>
  driver().system.upgradeCore(channel)

export const upgradeUI = () => driver().system.upgradeUI()

const probeBackendVersion = async (backend: Backend) => {
  const startAt = Date.now()
  let versionString: string

  try {
    versionString = await driver().system.fetchVersion()
  } catch (e) {
    if (activeBackend.value?.uuid === backend.uuid) {
      backendProbe.value = {
        uuid: backend.uuid,
        status: 'failed',
        latency: 0,
        message: getRequestErrorMessage(e),
      }
    }
    throw e
  }

  if (activeBackend.value?.uuid !== backend.uuid) return

  let hello = ''

  if (backend.type !== 'dae') {
    const fetchHello = driver().system.fetchHello

    hello = fetchHello ? await fetchHello().catch(() => '') : ''

    if (activeBackend.value?.uuid !== backend.uuid) return
  }

  version.value = versionString
  core.value = detectCore(version.value, hello)

  if (backend.type === 'dae') {
    await fetchCapabilities()
  }

  backendProbe.value = {
    uuid: backend.uuid,
    status: 'connected',
    latency: Date.now() - startAt,
    message: '',
  }

  const available = await refreshCoreUpdateAvailability()

  if (available && autoUpgradeCore.value) {
    upgradeCore('auto').catch(() => {})
  }
}

let probe: Promise<void> = Promise.resolve()

export const coreReady = async () => {
  await nextTick()
  await probe
}

export const probeActiveBackend = () => {
  const backend = activeBackend.value

  resetCore()
  resetCapabilities()
  version.value = ''
  isCoreUpdateAvailable.value = false
  backendProbe.value = backend
    ? { uuid: backend.uuid, status: 'probing', latency: 0, message: '' }
    : undefined

  probe = backend ? probeBackendVersion(backend).catch(() => {}) : Promise.resolve()
  return probe
}

const fetchIsCoreUpdateAvailable = async () => {
  const versionNumber = mihomo.value?.[1] ?? version.value
  const { assets } = await fetchWithLocalCache<{ assets: { name: string }[] }>(
    coreUpdateCheckUrl.value,
    versionNumber,
  )

  return !assets.some(({ name }) => name.includes(versionNumber))
}

let coreUpdateCheckSequence = 0
let coreUpdateRefreshTimer: ReturnType<typeof setTimeout> | undefined

const refreshCoreUpdateAvailability = async (): Promise<boolean | null> => {
  const sequence = ++coreUpdateCheckSequence
  const backend = activeBackend.value

  isCoreUpdateAvailable.value = false

  if (
    !backend ||
    !can('coreUpdateCheck') ||
    !checkUpgradeCore.value ||
    backend.disableUpgradeCore
  ) {
    return false
  }

  try {
    const available = await fetchIsCoreUpdateAvailable()

    if (sequence !== coreUpdateCheckSequence || activeBackend.value?.uuid !== backend.uuid) {
      return null
    }

    isCoreUpdateAvailable.value = available

    return available
  } catch {
    if (sequence === coreUpdateCheckSequence && activeBackend.value?.uuid === backend.uuid) {
      isCoreUpdateAvailable.value = false
    }

    return null
  }
}

watch(customCoreUpdateCheckUrl, () => {
  coreUpdateCheckSequence += 1
  isCoreUpdateAvailable.value = false
  clearTimeout(coreUpdateRefreshTimer)
  coreUpdateRefreshTimer = setTimeout(() => {
    refreshCoreUpdateAvailability().catch(() => {})
  }, 500)
})

export const checkUIUpdate = async () => {
  const { tag_name } = await fetchWithLocalCache<{ tag_name: string }>(
    'https://api.github.com/repos/Zephyruso/zashboard/releases/latest',
    zashboardVersion.value,
  )

  isUIUpdateAvailable.value = Boolean(tag_name && tag_name !== `v${zashboardVersion.value}`)

  if (isUIUpdateAvailable.value && autoUpgradeDashboard.value) {
    upgradeUI().catch(() => {})
  }
}
