import { promises as fs } from 'fs'
import path from 'path'
import { afterEach, expect, it, vi } from 'vitest'
import { spawn } from 'node-pty'
import { createApi, type Api } from '../src/main/api'
import { TerminalWorkspace } from '../src/core/terminalWorkspace'
import type { AccountObservation } from '../src/core/agentAccounts'
import { tempDir } from './helpers'

// 실제 CLI나 모델을 시작하지 않고 PTY에 전달된 계정별 환경을 확인한다.
vi.mock('node-pty', () => ({ spawn: vi.fn(() => { let exit: ((event: { exitCode: number }) => void) | undefined; return { pid: -1, write: vi.fn(), kill: vi.fn(() => queueMicrotask(() => exit?.({ exitCode: 0 }))), resize() {}, onData: () => ({ dispose() {} }), onExit: (listener: (event: { exitCode: number }) => void) => { exit = listener; return { dispose() {} } } } }) }))
const instances: Api[] = [], dirs: string[] = []
afterEach(async () => {
  for (const api of instances.splice(0)) await api.killAllTerminals()
  vi.restoreAllMocks(); vi.unstubAllEnvs()
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
})

async function fixture() {
  const dir = await tempDir('orbit-account-execution-'); dirs.push(dir)
  vi.stubEnv('CODEX_HOME', path.join(dir, 'default-codex')); vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(dir, 'default-claude'))
  vi.stubEnv('OPENAI_API_KEY', 'parent-key'); vi.stubEnv('ANTHROPIC_API_KEY', 'parent-key')
  vi.mocked(spawn).mockClear()
  vi.spyOn(TerminalWorkspace.prototype, 'whenReady').mockResolvedValue()
  let now = Date.now()
  const observation: AccountObservation = { checkedAt: new Date().toISOString(), quotaCheckedAt: new Date().toISOString(), loggedIn: true, windows: [{ id: 'week', label: '7일', usedPercent: 20 }], ordinaryUsageAllowed: true }
  const probe = vi.fn(async (): Promise<AccountObservation> => structuredClone(observation))
  const api = createApi({ send() {}, pickFolder: async () => null, recentFile: path.join(dir, 'state/recent.json'), onProjectOpened() {}, scheduleNow: () => now, accountProbe: probe }); instances.push(api)
  const project = await api.createProject(path.join(dir, 'project'))
  const graph = await api.savePipeline({ title: '계정 실행', nodes: [{ id: 'start', kind: 'start', text: '', terminal: 'new' }, { id: 'work', kind: 'codex', text: '검증', terminal: 'new' }], edges: [{ from: 'start', to: 'work' }] })
  const account = await api.saveAgentAccount({ provider: 'codex', label: '업무', enabled: true, minimumRemainingPercent: 10, blockWhenUnknown: true })
  const request = { pipelineId: graph.id, allowNew: true, accountIds: { codex: account.id } }
  return { dir, api, project, account, request, probe, observation, advance: (ms: number) => { now += ms } }
}

it('쿼터로 실행을 막고, 사용 가능 응답 후 선택 계정의 환경으로 시작하며 복원한다', async () => {
  const f = await fixture()
  f.observation.ordinaryUsageAllowed = false
  await expect(f.api.runPipelineBatch(f.request)).rejects.toThrow('한도 소진')
  expect(f.api.listPipelineRuns().total).toBe(0); expect(spawn).not.toHaveBeenCalled()
  f.observation.ordinaryUsageAllowed = true
  await f.api.refreshAgentAccount(f.account.id)
  const [run] = await f.api.runPipelineBatch(f.request)
  await vi.waitFor(() => expect(f.api.pipelineRuns().find((row) => row.runId === run.runId)?.nodes.work.status).toBe('running'))
  const environment = vi.mocked(spawn).mock.calls.at(-1)![2]!.env!
  expect(environment.CODEX_HOME).toBe(f.account.configDir)
  expect(environment.OPENAI_API_KEY).toBeUndefined(); expect(environment.ANTHROPIC_API_KEY).toBeUndefined()
  expect((await f.api.pipelineExecution(run.runId)).options.accountIds?.codex).toBe(f.account.id)
  await f.api.closeProject(); await f.api.openProject(f.project.projectDir)
  const workspace = await f.api.termLayout()
  expect(workspace.tabs[0].accountId).toBe(f.account.id)
  expect(vi.mocked(spawn).mock.calls.at(-1)![2]!.env?.CODEX_HOME).toBe(f.account.configDir)
})

it('수동 새 터미널도 잔여량·미확인·사용 중지 정책을 지키고 로그인 터미널은 열 수 있다', async () => {
  const f = await fixture()
  f.observation.ordinaryUsageAllowed = false
  await f.api.refreshAgentAccount(f.account.id)
  await expect(f.api.termCreate('codex', undefined, undefined, f.account.id)).rejects.toThrow('한도 소진')
  expect(spawn).not.toHaveBeenCalled()
  const recovery = await f.api.openAgentAccount(f.account.id)
  expect(recovery.accountId).toBe(f.account.id)
  expect(vi.mocked(spawn).mock.calls.at(-1)?.[2]?.env?.CODEX_HOME).toBe(f.account.configDir)
  f.observation.ordinaryUsageAllowed = true
  f.observation.windows = []
  f.observation.quotaCheckedAt = '2020-01-01T00:00:00.000Z'
  await f.api.refreshAgentAccount(f.account.id)
  await expect(f.api.termCreate('codex', undefined, undefined, f.account.id)).rejects.toThrow('최신 사용량')
  f.observation.windows = [{ id: 'week', label: '7일', usedPercent: 20 }]
  f.observation.quotaCheckedAt = new Date().toISOString()
  await f.api.refreshAgentAccount(f.account.id)
  const ordinary = await f.api.termCreate('codex', undefined, undefined, f.account.id)
  expect(ordinary.accountId).toBe(f.account.id)
  await f.api.saveAgentAccount({ id: f.account.id, provider: 'codex', label: '업무', enabled: false, minimumRemainingPercent: 10, blockWhenUnknown: true })
  await expect(f.api.termCreate('codex', undefined, undefined, f.account.id)).rejects.toThrow('사용 중지')
  expect((await f.api.openAgentAccount(f.account.id)).accountId).toBe(f.account.id)
})

it('소진으로 보류한 일회성 예약은 계정 회복 후 한 번 실행하고 완료 회차를 복원한다', async () => {
  const f = await fixture(), due = new Date(Date.now() + 1000).toISOString()
  f.observation.ordinaryUsageAllowed = false
  f.observation.windows[0].resetsAt = new Date(Date.now() + 3600_000).toISOString()
  await f.api.savePipelineSchedule({ title: '쿼터 대기', enabled: true, timing: { kind: 'once', at: due }, request: f.request })
  await f.api.selectAgentAccount('codex', 'default-codex')
  f.advance(2000)
  await vi.waitFor(async () => expect((await f.api.listPipelineSchedules())[0].last?.status).toBe('blocked'), { timeout: 3500 })
  expect(f.api.listPipelineRuns().total).toBe(0)
  f.observation.ordinaryUsageAllowed = true; await f.api.refreshAgentAccount(f.account.id)
  await vi.waitFor(async () => expect((await f.api.listPipelineSchedules())[0].last?.status).toBe('started'), { timeout: 3500 })
  expect(f.api.listPipelineRuns().total).toBe(1)
  expect((await f.api.pipelineExecution(f.api.listPipelineRuns().runs[0].runId)).options.accountIds?.codex).toBe(f.account.id)
  await f.api.closeProject(); await f.api.openProject(f.project.projectDir)
  expect((await f.api.listPipelineSchedules())[0]).toMatchObject({ enabled: false, last: { status: 'started' } })
  expect(f.api.listPipelineRuns().total).toBe(1)
}, 10_000)

it('새 탭을 금지하고 다른 계정의 탭만 고르면 대기 상태로 빠지기 전에 거절한다', async () => {
  const f = await fixture(), other = await f.api.openAgentAccount('default-codex')
  await expect(f.api.runPipelineBatch({ ...f.request, terminalIds: [other.id], allowNew: false })).rejects.toThrow('선택한 실행 계정과 같은 계정')
  expect(f.api.listPipelineRuns().total).toBe(0); expect(f.probe).not.toHaveBeenCalled()
})

it.each([
  { role: 'review', kind: 'codex', withTab: false }, { role: 'start', kind: 'codex', withTab: true },
  { role: 'review', kind: 'claude', withTab: true }, { role: 'start', kind: 'claude', withTab: false }
] as const)('할 일 $role 버튼은 연결되지 않은 $kind 단계에 선택 계정의 새 탭을 연다', async ({ role, kind, withTab }) => {
  const { api } = await fixture()
  const account = await api.saveAgentAccount({ provider: kind, label: '자동화', enabled: true, minimumRemainingPercent: 10, blockWhenUnknown: true })
  await api.selectAgentAccount(kind, account.id)
  await api.refreshAgentAccount(account.id)
  const existing = withTab ? await api.termCreate(kind) : undefined
  const task = await api.createTask({ title: '복원 구현', type: 'research', horizon: '지금' })
  const graph = await api.savePipeline({ title: '할 일 자동화', nodes: [
    { id: 'in', kind: 'function-input', text: '', terminal: 'new', params: [{ id: 'target', name: '대상', type: 'task' }] },
    { id: 'work', kind, text: '검토', terminal: 'new' },
    { id: 'out', kind: 'function-output', text: '', terminal: 'new', params: [] }
  ], edges: [{ from: 'in', to: 'work' }, { from: 'work', to: 'out' }, { from: 'in', to: 'work', pin: 'data', fromPort: 'target' }] })
  await api.setTaskAutomation(role, graph.id)
  await expect(api.runPipelineBatch({ pipelineId: graph.id, values: { target: task.id } })).rejects.toThrow('터미널을 선택')

  const run = await api.runTaskAutomation(task.id, role)
  const { termId } = await vi.waitFor(async () => {
    const work = (await api.pipelineExecution(run.runId)).state.nodes.work
    expect(work.status).toBe('running')
    return work
  })
  const { tabs } = await api.termLayout()
  expect(tabs).toHaveLength(existing ? 2 : 1)
  if (existing) expect(tabs.map((tab) => tab.id)).toContain(existing.id)
  expect(tabs.find((tab) => tab.id !== existing?.id)).toMatchObject({ id: termId, kind, accountId: account.id })
  expect(api.markNodeDone(run.runId, 'work')?.status).toBe('done')
})

it('계정 조회 도중 프로젝트를 바꾸면 이전 예약을 실행하지 않고 원래 프로젝트에서만 재개한다', async () => {
  const f = await fixture()
  let complete!: (value: AccountObservation) => void
  f.probe.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve }))
  await f.api.savePipelineSchedule({ title: '프로젝트 전환', enabled: true, timing: { kind: 'once', at: new Date(Date.now() + 1000).toISOString() }, request: f.request })
  f.advance(2000)
  await vi.waitFor(() => expect(f.probe).toHaveBeenCalled(), { timeout: 3500 })
  const closing = f.api.closeProject()
  complete(f.observation); await closing
  await f.api.createProject(path.join(f.dir, 'other'))
  expect(f.api.listPipelineRuns().total).toBe(0); expect(spawn).not.toHaveBeenCalled()
  await f.api.openProject(f.project.projectDir)
  await vi.waitFor(() => expect(f.api.listPipelineRuns().total).toBe(1), { timeout: 3500 })
  expect(f.api.listPipelineRuns().runs[0].schedule?.title).toBe('프로젝트 전환')
}, 10_000)
