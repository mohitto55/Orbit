import { promises as fs } from 'fs'
import path from 'path'
import {
  DEFAULT_UPDATE_SETTINGS,
  isTransientUpdateError,
  notesText,
  updateErrorText,
  reduceUpdate,
  shouldAutoCheck,
  type UpdateEvent,
  type UpdateSettings,
  type UpdateStatus
} from '../core/update'

type AutoUpdater = typeof import('electron-updater').autoUpdater

/** PL-F04: GitHub Releases 기반 자동 업데이트. 설치판에서만 동작하고, 실패해도 앱은 계속 동작한다. */
export function createUpdater(deps: { send: (channel: string, payload: unknown) => void; userData: string; isPackaged: boolean; version: string; beforeInstall?: () => Promise<void> }) {
  const settingsFile = path.join(deps.userData, 'update-settings.json')
  let settings: UpdateSettings = { ...DEFAULT_UPDATE_SETTINGS }
  let status: UpdateStatus = { state: deps.isPackaged ? 'idle' : 'dev', currentVersion: deps.version }
  let updater: AutoUpdater | null = null

  const emit = (e: UpdateEvent) => {
    status = reduceUpdate(status, e)
    deps.send('update-status', status)
  }

  async function load() {
    try {
      settings = { ...DEFAULT_UPDATE_SETTINGS, ...JSON.parse(await fs.readFile(settingsFile, 'utf8')) }
    } catch {
      // 설정 파일이 없으면 기본값
    }
  }

  async function getUpdater(): Promise<AutoUpdater | null> {
    if (!deps.isPackaged) return null
    if (updater) return updater
    // CJS 모듈을 동적으로 불러오면 내보낸 값이 default 안에 들어간다
    const mod = (await import('electron-updater')) as typeof import('electron-updater') & { default?: typeof import('electron-updater') }
    const autoUpdater = mod.autoUpdater ?? mod.default?.autoUpdater
    if (!autoUpdater) throw new Error('electron-updater를 불러오지 못했습니다')
    autoUpdater.autoDownload = settings.autoDownload
    autoUpdater.autoInstallOnAppQuit = true
    autoUpdater.on('checking-for-update', () => emit({ type: 'checking' }))
    autoUpdater.on('update-available', (i) => emit({ type: 'available', version: i.version, releaseNotes: notesText(i.releaseNotes) }))
    autoUpdater.on('update-not-available', () => emit({ type: 'not-available' }))
    autoUpdater.on('download-progress', (p) => emit({ type: 'progress', percent: p.percent, transferred: p.transferred, total: p.total }))
    autoUpdater.on('update-downloaded', (i) => emit({ type: 'downloaded', version: i.version }))
    // 확인 중 실패는 check()가 재시도 여부를 정해 알린다
    autoUpdater.on('error', (e) => { if (!retrying) emit({ type: 'error', message: updateErrorText(e?.message ?? String(e)) }) })
    updater = autoUpdater
    return updater
  }

  /** GitHub 504·연결 끊김 같은 일시 오류는 잠시 뒤 다시 확인한다 */
  const RETRY_DELAYS_MS = [10_000, 60_000]
  let retrying = false
  let retryTimer: NodeJS.Timeout | null = null
  let checkTimer: NodeJS.Timeout | null = null
  let stopped = false
  let installing = false
  async function check(attempt = 0) {
    if (stopped) return status
    const u = await getUpdater()
    if (!u) return status
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
    retrying = attempt < RETRY_DELAYS_MS.length
    try {
      await u.checkForUpdates()
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      if (isTransientUpdateError(message) && attempt < RETRY_DELAYS_MS.length) {
        emit({ type: 'checking' })
        retryTimer = setTimeout(() => { retryTimer = null; if (!stopped) void check(attempt + 1) }, RETRY_DELAYS_MS[attempt])
        retryTimer.unref?.()
      } else emit({ type: 'error', message: updateErrorText(message) })
    } finally { retrying = false }
    return status
  }

  return {
    /** 앱 시작 시 호출: 자동 확인이 켜져 있으면 지금 확인하고, 이후 1시간마다 주기를 살핀다 */
    async start() {
      await load()
      if (stopped) return
      const tick = () => {
        if (shouldAutoCheck(settings, status)) void check()
      }
      tick()
      checkTimer = setInterval(tick, 60 * 60 * 1000)
    },
    stop() {
      stopped = true
      if (retryTimer) clearTimeout(retryTimer)
      if (checkTimer) clearInterval(checkTimer)
    },
    disableAutomaticInstall() { if (updater) updater.autoInstallOnAppQuit = false },
    api: {
      updateStatus: () => status,
      updateCheck: () => check(),
      async updateDownload() {
        const u = await getUpdater()
        if (!u) return status
        try {
          await u.downloadUpdate()
        } catch (e) {
          emit({ type: 'error', message: updateErrorText(e instanceof Error ? e.message : String(e)) })
        }
        return status
      },
      /** 받아둔 업데이트를 설치하고 앱을 다시 연다 */
      async updateInstall() {
        const u = await getUpdater()
        if (u && status.state === 'downloaded' && !installing) {
          installing = true
          setImmediate(() => { void (async () => {
            try { await deps.beforeInstall?.(); u.quitAndInstall() }
            catch (error) { installing = false; u.autoInstallOnAppQuit = false; emit({ type: 'error', message: updateErrorText(error instanceof Error ? error.message : String(error)) }) }
          })() })
        }
      },
      updateSettings: () => settings,
      async saveUpdateSettings(next: UpdateSettings) {
        settings = { ...settings, ...next }
        if (updater) updater.autoDownload = settings.autoDownload
        await fs.mkdir(path.dirname(settingsFile), { recursive: true })
        await fs.writeFile(settingsFile, JSON.stringify(settings), 'utf8')
        return settings
      }
    }
  }
}

export type UpdaterApi = ReturnType<typeof createUpdater>['api']
