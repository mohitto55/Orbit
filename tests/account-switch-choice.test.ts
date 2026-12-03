import { promises as fs } from 'fs'
import { execFileSync } from 'child_process'
import { randomUUID } from 'crypto'
import path from 'path'
import { afterEach, expect, it, vi } from 'vitest'
import { spawn } from 'node-pty'
import { createApi, type Api, type AccountChangeRequest } from '../src/main/api'
import { AgentAccountStore } from '../src/main/agentAccountStore'
import { ProjectWindows } from '../src/main/projectWindows'
import { TerminalWorkspace } from '../src/core/terminalWorkspace'
import type { TerminalSnapshot } from '../src/core/terminal'
import type { AccountObservation, AgentAccount } from '../src/core/agentAccounts'
import { tempDir } from './helpers'

type FakePty = { pid: number; alive: boolean; kill: ReturnType<typeof vi.fn>; env?: Record<string, string | undefined> }
// Fake PTYs use non-OS PIDs so rollback never invokes taskkill on a real process.
const fake = vi.hoisted(() => ({ nextPid: -1000, ptys: [] as FakePty[], failTargetWrite: false }))
vi.mock('node-pty', () => ({ spawn: vi.fn((...args: Parameters<typeof spawn>) => {
  let exit: ((event: { exitCode: number }) => void) | undefined
  const pty: FakePty & Record<string, unknown> = {
    pid: ++fake.nextPid, alive: true, env: args[2]?.env, cols: 100, rows: 30, process: 'shell', handleFlowControl: false,
    write: vi.fn(() => { if (fake.failTargetWrite && fake.ptys.length === 2) throw new Error('startup write failed') }), resize: vi.fn(), clear: vi.fn(), pause: vi.fn(), resume: vi.fn(),
    onData: () => ({ dispose() {} }), onExit: (listener: typeof exit) => { exit = listener; return { dispose() {} } },
    kill: vi.fn(() => { pty.alive = false; queueMicrotask(() => exit?.({ exitCode: 0 })) })
  }
  fake.ptys.push(pty)
  return pty
}) }))

const instances: Api[] = []
const windows: ProjectWindows[] = []
const stores: AgentAccountStore[] = []
const dirs: string[] = []
afterEach(async () => {
  for (const owner of windows.splice(0)) await owner.shutdown()
  for (const api of instances.splice(0)) await api.killAllTerminals()
  for (const store of stores.splice(0)) await store.dispose()
  vi.restoreAllMocks(); vi.unstubAllEnvs()
  fake.ptys.length = 0; fake.nextPid = -1000; fake.failTargetWrite = false
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
})

async function fixture() {
  const dir = await tempDir('orbit-account-switch-choice-'); dirs.push(dir)
  vi.stubEnv('CODEX_HOME', path.join(dir, 'default-codex'))
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(dir, 'default-claude'))
  vi.spyOn(TerminalWorkspace.prototype, 'whenReady').mockResolvedValue()
  const observed: AccountObservation = { checkedAt: new Date().toISOString(), quotaCheckedAt: new Date().toISOString(), loggedIn: true, ordinaryUsageAllowed: true, windows: [{ id: 'week', label: '7일', usedPercent: 20 }] }
  const probe = vi.fn(async (_account: AgentAccount): Promise<AccountObservation> => structuredClone(observed))
  const store = new AgentAccountStore(path.join(dir, 'state/accounts'), () => {}, probe); stores.push(store)
  const api = createApi({ send() {}, pickFolder: async () => null, recentFile: path.join(dir, 'state/recent.json'), onProjectOpened() {}, accounts: store }); instances.push(api)
  await api.createProject(path.join(dir, 'project'))
  const save = (label: string) => api.saveAgentAccount({ provider: 'codex', label, enabled: true, minimumRemainingPercent: 10, blockWhenUnknown: true })
  const a = await save('A'), b = await save('B'), c = await save('C')
  await api.selectAgentAccount('codex', a.id)
  const source = await api.termCreate('codex', undefined, undefined, a.id)
  const initial = await api.termPeekAccountSource('codex', b.id)
  if (!initial) throw new Error('Expected a live account-bound source')
  const request = (targetId = b.id, mode: AccountChangeRequest['mode'] = 'keep'): AccountChangeRequest => ({ provider: 'codex', targetId, expectedSelectedId: a.id, mode, source: { id: initial.id, accountId: initial.accountId, pid: initial.pid, launchSequence: initial.launchSequence } })
  const selected = async () => (await store.selection()).codex
  return { dir, api, store, probe, observed, a, b, c, source, request, selected }
}

it('Keep changes the future default while preserving the live source, focus, and another provider', async () => {
  const f = await fixture()
  const claude = await f.api.termCreate('claude')
  await f.api.termActivate(f.source.id)
  const before = await f.api.termLayout(), sourcePty = fake.ptys.find((pty) => pty.pid === f.source.pid)!
  expect(await f.api.changeAgentAccount(f.request())).toBeUndefined()
  const after = await f.api.termLayout()
  expect(after.tabs).toHaveLength(before.tabs.length)
  expect(after.active).toBe(f.source.id)
  expect(after.tabs.find((tab) => tab.id === f.source.id)).toMatchObject({ pid: f.source.pid, accountId: f.a.id })
  expect(after.tabs.find((tab) => tab.id === claude.id)).toMatchObject({ pid: claude.pid, accountId: 'default-claude' })
  expect(sourcePty.alive).toBe(true)
  expect(await f.selected()).toBe(f.b.id)
  expect((await f.store.selection()).claude).toBe('default-claude')
  // An active A session still needs a choice when the global default is already B.
  await f.api.changeAgentAccount({ ...f.request(f.c.id), expectedSelectedId: f.b.id })
  expect(await f.selected()).toBe(f.c.id)
  expect((await f.api.termLayout()).active).toBe(f.source.id)
})

it('Fresh creates and focuses one clean target-account tab without stopping or resuming the source', async () => {
  const f = await fixture(), sourcePty = fake.ptys.find((pty) => pty.pid === f.source.pid)!
  const fresh = await f.api.changeAgentAccount(f.request(f.b.id, 'fresh'))
  expect(fresh).toMatchObject({ kind: 'codex', accountId: f.b.id })
  expect(fresh?.id).not.toBe(f.source.id)
  expect(fresh?.sessionId).toBeUndefined()
  const layout = await f.api.termLayout()
  expect(layout.tabs).toHaveLength(2)
  expect(layout.active).toBe(fresh?.id)
  expect(layout.tabs.find((tab) => tab.id === f.source.id)).toMatchObject({ pid: f.source.pid, accountId: f.a.id })
  expect(sourcePty.alive).toBe(true)
  expect(fake.ptys.filter((pty) => pty.alive)).toHaveLength(2)
  expect(await f.selected()).toBe(f.b.id)
  const disk = JSON.parse(await fs.readFile(path.join(f.dir, 'state/accounts/accounts.json'), 'utf8')) as { selected: { codex: string } }
  expect(disk.selected.codex).toBe(f.b.id)
})

it('rejects a stale global selection and a changed or closed source before spawning', async () => {
  const f = await fixture()
  await f.api.selectAgentAccount('codex', f.c.id)
  await expect(f.api.changeAgentAccount(f.request(f.b.id, 'fresh'))).rejects.toThrow('다른 창에서 실행 계정이 변경')
  expect(fake.ptys).toHaveLength(1)
  expect(await f.selected()).toBe(f.c.id)
  await f.api.selectAgentAccount('codex', f.a.id)
  await f.api.termRestart(f.source.id)
  await expect(f.api.changeAgentAccount(f.request(f.b.id, 'fresh'))).rejects.toThrow('현재 세션이 변경')
  expect(await f.selected()).toBe(f.a.id)
  const current = (await f.api.termLayout()).tabs.find((tab) => tab.id === f.source.id)!
  await f.api.termKill(current.id)
  await expect(f.api.changeAgentAccount({ ...f.request(), source: { id: current.id, accountId: f.a.id, pid: current.pid, launchSequence: 0 } })).rejects.toThrow('현재 세션이 변경')
  expect(await f.selected()).toBe(f.a.id)
})

it.each(['default changes', 'source closes', 'target is removed'] as const)('rechecks %s after a pending target observation', async (change) => {
  const f = await fixture()
  let release!: (observation: AccountObservation) => void
  f.probe.mockImplementation(async (account) => account.id === f.b.id
    ? new Promise<AccountObservation>((resolve) => { release = resolve })
    : structuredClone(f.observed))
  f.probe.mockClear()
  const switching = f.api.changeAgentAccount(f.request(f.b.id, 'fresh'))
  await vi.waitFor(() => expect(f.probe.mock.calls.some(([account]) => account.id === f.b.id)).toBe(true))
  if (change === 'default changes') await f.api.selectAgentAccount('codex', f.c.id)
  else if (change === 'source closes') await f.api.termKill(f.source.id)
  else await f.api.removeAgentAccount(f.b.id)
  release(structuredClone(f.observed))
  await expect(switching).rejects.toThrow()
  const layout = await f.api.termLayout()
  expect(layout.tabs.filter((tab) => tab.accountId === f.b.id)).toHaveLength(0)
  expect(fake.ptys).toHaveLength(1)
  expect(await f.selected()).toBe(change === 'default changes' ? f.c.id : f.a.id)
})

it('rejects disabled, removed, and exhausted targets without changing the source or default', async () => {
  const f = await fixture(), sourcePty = fake.ptys[0]
  await f.api.saveAgentAccount({ id: f.b.id, provider: 'codex', label: 'B', enabled: false, minimumRemainingPercent: 10, blockWhenUnknown: true })
  await expect(f.api.changeAgentAccount(f.request(f.b.id, 'fresh'))).rejects.toThrow('사용 중지')
  await f.api.saveAgentAccount({ id: f.b.id, provider: 'codex', label: 'B', enabled: true, minimumRemainingPercent: 10, blockWhenUnknown: true })
  f.observed.ordinaryUsageAllowed = false
  await f.api.refreshAgentAccount(f.b.id)
  await expect(f.api.changeAgentAccount(f.request(f.b.id, 'fresh'))).rejects.toThrow('한도 소진')
  await f.api.removeAgentAccount(f.c.id)
  await expect(f.api.changeAgentAccount(f.request(f.c.id, 'fresh'))).rejects.toThrow('계정을 다시 선택')
  expect((await f.api.termLayout()).tabs).toHaveLength(1)
  expect(sourcePty.alive).toBe(true)
  expect(await f.selected()).toBe(f.a.id)
})

it('rolls back tentative Fresh tabs on spawn, layout-save, and selection-persist failures', async () => {
  const f = await fixture(), sourcePty = fake.ptys[0]
  await f.api.refreshAgentAccount(f.b.id)
  const invariant = async () => {
    const layout = await f.api.termLayout()
    expect(layout.tabs).toHaveLength(1)
    expect(layout.active).toBe(f.source.id)
    expect(layout.tabs[0]).toMatchObject({ id: f.source.id, pid: f.source.pid, accountId: f.a.id })
    expect(sourcePty.alive).toBe(true)
    expect(await f.selected()).toBe(f.a.id)
  }
  vi.mocked(spawn).mockImplementationOnce(() => { throw new Error('spawn failed') })
  await expect(f.api.changeAgentAccount(f.request(f.b.id, 'fresh'))).rejects.toThrow('spawn failed')
  await invariant()
  vi.spyOn(TerminalWorkspace.prototype as unknown as { save: () => void }, 'save').mockImplementationOnce(() => { throw new Error('layout save failed') })
  await expect(f.api.changeAgentAccount(f.request(f.b.id, 'fresh'))).rejects.toThrow('layout save failed')
  await invariant()
  vi.spyOn(f.store as unknown as { persist: () => Promise<void> }, 'persist').mockRejectedValueOnce(new Error('selection persist failed'))
  await expect(f.api.changeAgentAccount(f.request(f.b.id, 'fresh'))).rejects.toThrow('selection persist failed')
  await invariant()
  expect(fake.ptys.slice(1).every((pty) => !pty.alive)).toBe(true)
})

it('kills a spawned target PTY if its initial command write fails before registration', async () => {
  const f = await fixture(), sourcePty = fake.ptys[0]
  await f.api.refreshAgentAccount(f.b.id)
  fake.failTargetWrite = true
  await expect(f.api.changeAgentAccount(f.request(f.b.id, 'fresh'))).rejects.toThrow('startup write failed')
  expect(fake.ptys).toHaveLength(2)
  expect(fake.ptys[1].kill).toHaveBeenCalled()
  expect(fake.ptys[1].alive).toBe(false)
  expect(sourcePty.alive).toBe(true)
  expect((await f.api.termLayout()).tabs.map((tab) => tab.id)).toEqual([f.source.id])
  expect(await f.selected()).toBe(f.a.id)
})

it('does not apply a pending choice to a project after its initiating window moves elsewhere', async () => {
  const dir = await tempDir('orbit-account-choice-window-'); dirs.push(dir)
  vi.stubEnv('CODEX_HOME', path.join(dir, 'default-codex'))
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(dir, 'default-claude'))
  vi.spyOn(TerminalWorkspace.prototype, 'whenReady').mockResolvedValue()
  const observation: AccountObservation = { checkedAt: new Date().toISOString(), quotaCheckedAt: new Date().toISOString(), loggedIn: true, ordinaryUsageAllowed: true, windows: [{ id: 'week', label: '7일', usedPercent: 20 }] }
  let targetId = '', release!: (value: AccountObservation) => void, started!: () => void
  const pending = new Promise<void>((resolve) => { started = resolve })
  const store = new AgentAccountStore(path.join(dir, 'state/accounts'), () => {}, (account) => account.id === targetId
    ? new Promise<AccountObservation>((resolve) => { release = resolve; started() })
    : Promise.resolve(structuredClone(observation))); stores.push(store)
  const owner = new ProjectWindows({ recentFile: path.join(dir, 'state/recent.json'), accounts: store, pickFolder: async () => null, send() {}, watch: () => async () => {} }); windows.push(owner)
  for (const id of [1, 2, 3]) owner.register(id)
  const rpc = (id: number, name: string, ...args: unknown[]) => owner.invoke(id, name, args)
  const x = await rpc(1, 'createProject', path.join(dir, 'x')) as { projectDir: string }
  await rpc(2, 'openProject', x.projectDir)
  const y = await rpc(3, 'createProject', path.join(dir, 'y')) as { projectDir: string }
  const target = await store.save({ provider: 'codex', label: 'Target', enabled: true, minimumRemainingPercent: 10, blockWhenUnknown: true })
  targetId = target.id
  const source = await rpc(1, 'termCreate', 'codex', undefined, undefined, 'default-codex') as TerminalSnapshot
  const request: AccountChangeRequest = { provider: 'codex', targetId, expectedSelectedId: 'default-codex', mode: 'fresh', source: { id: source.id, accountId: 'default-codex', pid: source.pid, launchSequence: 0 } }
  const changing = rpc(1, 'changeAgentAccount', request)
  await pending
  await rpc(1, 'openProject', y.projectDir)
  release(structuredClone(observation))
  await expect(changing).rejects.toThrow()
  expect((await owner.current(1))?.projectDir).toBe(y.projectDir)
  expect(((await rpc(2, 'termLayout')) as { tabs: TerminalSnapshot[] }).tabs.map((tab) => tab.id)).toEqual([source.id])
  expect(((await rpc(1, 'termLayout')) as { tabs: TerminalSnapshot[] }).tabs).toHaveLength(0)
  expect((await store.selection()).codex).toBe('default-codex')
})

it('rejects an old popup after a new Claude CLI run starts on the same tab and PTY', async () => {
  const f = await fixture()
  const target = await f.api.saveAgentAccount({ provider: 'claude', label: 'Other Claude', enabled: true, minimumRemainingPercent: 10, blockWhenUnknown: true })
  const source = await f.api.termCreate('claude')
  const pty = fake.ptys.find((row) => row.pid === source.pid)!
  const bridge = pty.env?.ORBIT_BRIDGE
  if (!bridge) throw new Error('Missing generated Claude bridge')
  const bridgeCall = (...args: string[]) => execFileSync(process.execPath, [bridge, ...args], { cwd: f.dir, env: { ...process.env, ...pty.env }, windowsHide: true, stdio: 'ignore' })
  bridgeCall('start', 'claude', '--session-id', randomUUID())
  const first = await f.api.termPeekAccountSource('claude', target.id)
  if (!first) throw new Error('Missing active Claude source')
  bridgeCall('stop')
  bridgeCall('start', 'claude', '--session-id', randomUUID())
  const second = await f.api.termPeekAccountSource('claude', target.id)
  expect(second).toMatchObject({ id: first.id, pid: first.pid, accountId: first.accountId })
  expect(second?.launchSequence).toBeGreaterThan(first.launchSequence)
  await expect(f.api.changeAgentAccount({ provider: 'claude', targetId: target.id, expectedSelectedId: 'default-claude', mode: 'fresh', source: { id: first.id, accountId: first.accountId, pid: first.pid, launchSequence: first.launchSequence } })).rejects.toThrow('현재 세션이 변경')
  expect(fake.ptys.filter((row) => row.alive)).toHaveLength(2)
  expect((await f.store.selection()).claude).toBe('default-claude')
})
