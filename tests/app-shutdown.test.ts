import { EventEmitter } from 'events'
import { beforeEach, expect, it, vi } from 'vitest'
import type { IPty } from 'node-pty'
import { TerminalManager } from '../src/core/terminal'

const mocks = vi.hoisted(() => ({ kill: vi.fn(), unregister: vi.fn(), quit: vi.fn(), disableAuto: vi.fn(), beforeInstall: undefined as (() => Promise<void>) | undefined }))
vi.mock('electron', () => ({
  app: Object.assign(new EventEmitter(), { getPath: () => '/orbit-test-does-not-exist', getVersion: () => '0.0.0', requestSingleInstanceLock: () => true, whenReady: () => new Promise<void>(() => {}), quit: mocks.quit }),
  BrowserWindow: class {}, dialog: {}, globalShortcut: { unregisterAll: mocks.unregister }, ipcMain: { handle() {} }, Notification: {}, protocol: { registerSchemesAsPrivileged() {} }, shell: {}
}))
vi.mock('../src/main/api', () => ({ createApi: () => ({ killAllTerminals: mocks.kill }) }))
vi.mock('../src/main/aiCheckApi', () => ({ createAiCheckApi: () => ({ dispose: async () => {} }) }))
vi.mock('../src/main/theme', () => ({ createTheme: () => ({ api: {} }) }))
vi.mock('../src/main/updater', () => ({ createUpdater: (deps: { beforeInstall: () => Promise<void> }) => { mocks.beforeInstall = deps.beforeInstall; return { api: {}, stop() {}, disableAutomaticInstall: mocks.disableAuto } } }))

beforeEach(() => { vi.resetModules(); vi.clearAllMocks() })

it('[PL-F04-AC5] 종료 정리 오류가 오류 창을 띄우거나 종료를 막지 않고 재호출에도 한 번만 정리한다', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  mocks.kill.mockImplementation(() => { throw new Error('EBUSY: saved terminals') })
  await import('../src/main/index')
  const { app } = await import('electron')
  expect(() => { app.emit('before-quit', { preventDefault() {} }); app.emit('before-quit', { preventDefault() {} }); app.emit('will-quit') }).not.toThrow()
  await expect(mocks.beforeInstall!()).rejects.toThrow()
  await vi.waitFor(() => expect(mocks.kill).toHaveBeenCalledTimes(1))
  expect(mocks.kill).toHaveBeenCalledTimes(1)
  expect(mocks.unregister).toHaveBeenCalledTimes(1)
  await vi.waitFor(() => expect(mocks.quit).toHaveBeenCalledTimes(1))
  expect(mocks.disableAuto).toHaveBeenCalledTimes(1)
  expect(log).toHaveBeenCalledWith('Orbit 종료 정리 실패:', expect.any(Error))
  log.mockRestore()
})

it('normal quit with a downloaded update waits for cleanup once before allowing automatic installation', async () => {
  let release: (() => void) | undefined
  mocks.kill.mockImplementation(() => new Promise<void>((resolve) => { release = resolve }))
  await import('../src/main/index')
  const { app } = await import('electron')
  const event = { preventDefault: vi.fn() }
  app.emit('before-quit', event)
  app.emit('before-quit', event)
  expect(mocks.quit).not.toHaveBeenCalled()
  expect(event.preventDefault).toHaveBeenCalledTimes(2)
  await vi.waitFor(() => expect(release).toBeTypeOf('function'))
  release?.()
  await vi.waitFor(() => expect(mocks.quit).toHaveBeenCalledTimes(1))
  expect(mocks.disableAuto).not.toHaveBeenCalled()
})

it('quit waits for account probe disposal even when project cleanup fails', async () => {
  let release!: () => void
  const pending = new Promise<void>((resolve) => { release = resolve })
  const { AgentAccountStore } = await import('../src/main/agentAccountStore')
  const dispose = vi.spyOn(AgentAccountStore.prototype, 'dispose').mockImplementation(() => pending)
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  mocks.kill.mockRejectedValue(new Error('project teardown failed'))
  try {
    await import('../src/main/index')
    const { app } = await import('electron')
    app.emit('before-quit', { preventDefault() {} })
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(mocks.kill).toHaveBeenCalledTimes(1))
    expect(mocks.quit).not.toHaveBeenCalled()
    release()
    await vi.waitFor(() => expect(mocks.quit).toHaveBeenCalledTimes(1))
    expect(mocks.disableAuto).toHaveBeenCalledTimes(1)
  } finally { release(); dispose.mockRestore(); log.mockRestore() }
})

  it('[PL-F04-AC5] 하나의 PTY 종료가 실패해도 나머지 터미널을 모두 종료한다', async () => {
  const kill = vi.fn().mockImplementationOnce(() => { throw new Error('already exited') }), report = vi.fn()
  const spawn = (): IPty => { let exit: ((event: { exitCode: number }) => void) | undefined; return { pid: 1, process: 'shell', cols: 80, rows: 24, handleFlowControl: false, onData: () => ({ dispose() {} }), onExit: (listener) => { exit = listener; return { dispose() {} } }, write() {}, resize() {}, clear() {}, pause() {}, resume() {}, kill() { try { kill() } finally { queueMicrotask(() => exit?.({ exitCode: 0 })) } } } }
  const manager = new TerminalManager(spawn, { onData() {}, onExit() {}, onError: report })
  manager.create('shell', '.'); manager.create('shell', '.'); manager.create('shell', '.')
  await expect(manager.killAll()).rejects.toThrow()
  expect(kill).toHaveBeenCalledTimes(3)
  expect(manager.list()).toEqual([])
  expect(report).toHaveBeenCalledOnce()
})
