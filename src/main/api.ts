import { spawn, type ChildProcess } from 'child_process'
import { promises as fs } from 'fs'
import path from 'path'
import os from 'os'
import { createHash, randomUUID } from 'crypto'
import * as ws from '../core/workspace'
import * as dm from '../core/domain'
import * as sp from '../core/spec'
import * as ds from '../core/design'
import * as ir from '../core/impact'
import * as tk from '../core/task'
import * as undo from '../core/undo'
import * as vr from '../core/verification'
import * as dr from '../core/drift'
import * as kn from '../core/knowledge'
import * as kg from '../core/graph'
import * as df from '../core/diff'
import { buildDomainMap, buildDomainScope } from '../core/domainmap'
import { checkAnchors } from '../core/codecheck'
import { appendConcept, ensureModelSection, replaceConcept, type NewConcept } from '../core/model'
import { listChanges, readSnapshot, type ChangeInput, type ChangeSet } from '../core/changes'
import { exists, writeMd } from '../core/md'
import type { TerminalKind, TerminalSnapshot } from '../core/terminal'
import { TerminalWorkspace, type TerminalOrderPosition } from '../core/terminalWorkspace'
import { readSessionTitle } from '../core/sessionTitles'
import { agentModels } from '../core/agentModels'
import { resolveTaskLinks, taskGraphPort, taskLinkOptions, finalResponse, TASK_ROLE_LABEL } from '../core/taskContext'
import * as pl from '../core/pipelineStore'
import * as sk from '../core/skills'
import { PipelineRunner, featureText, taskText, newNodeId, isOpenTask, isAgent, type Env, type Pipeline, type PipelineSource, type PipeEdge, type PipeNode } from '../core/pipeline'
import { PipelineHistory, prepareExecutions, type PipelineRunRequest, type RunFilter } from '../core/pipelineExecution'
import { PipelineScheduler, type ScheduleTrigger } from '../core/pipelineScheduler'
import type { ScheduleInput } from '../core/automationSchedule'
import { AgentAccountStore } from './agentAccountStore'
import { stopOwnedChild } from './ownedChild'
import { importDocumentImages, type DocumentImageInput } from './documentImages'
import { SKILL_LOCATIONS } from '../core/skillLocations'
import { AGENT_PROVIDERS, defaultAccountId, type AccountObservation, type AgentAccount, type AgentAccountInput, type AgentProvider } from '../core/agentAccounts'

export interface ApiDeps {
  send: (channel: string, payload: unknown) => void
  pickFolder: () => Promise<string | null>
  recentFile: string
  onProjectOpened: (ctx: ws.Ctx) => void
  scheduleNow?: () => number
  accountProbe?: (account: AgentAccount) => Promise<AccountObservation>
  accounts?: AgentAccountStore
}

export interface AccountChangeRequest {
  provider: AgentProvider
  targetId: string
  expectedSelectedId: string
  mode: 'keep' | 'fresh'
  source?: { id: string; accountId: string; pid: number; launchSequence: number }
}

export function createApi(deps: ApiDeps) {
  let ctx: ws.Ctx | null = null
  let testProc: ChildProcess | null = null
  let testBusy = false
  let testRevision = 0
  let testSession: { projectDir: string; state: vr.TestRunState } | null = null
  let terminals: TerminalWorkspace | null = null
  let loadingTerminals: Promise<TerminalWorkspace> | null = null
  let recovery: AbortController | null = null
  let shuttingDown = false
  let shutdownPromise: Promise<void> | null = null
  let closingTerminals: Promise<void> | null = null
  let history: PipelineHistory | null = null
  let scheduler: PipelineScheduler | null = null
  let projectRevision = 0
  const accounts = deps.accounts ?? new AgentAccountStore(path.join(path.dirname(deps.recentFile), 'agent-accounts'), () => deps.send('accounts-changed', null), deps.accountProbe)

  /** node-pty는 필요할 때 불러온다. 이 OS용 바이너리가 없으면 터미널만 쓸 수 없고 나머지는 동작한다. */
  async function terms(): Promise<TerminalWorkspace> {
    if (shuttingDown) throw new Error('앱을 종료하는 중입니다')
    const c = need()
    if (loadingTerminals) return loadingTerminals
    if (terminals) return terminals
    loadingTerminals ??= import('node-pty').then(async ({ spawn: spawnFn }) => {
      const settings = await ws.readSettings(c)
      if (shuttingDown || ctx !== c) throw new Error('프로젝트가 변경되었거나 앱을 종료하는 중입니다')
      const key = createHash('sha256').update(path.resolve(c.projectDir)).digest('hex')
      const workspace = new TerminalWorkspace(path.join(path.dirname(deps.recentFile), 'terminals', `${key}.json`), c, spawnFn, {
        onData: (id, data, sequence) => deps.send('term-data', { id, data, sequence }),
        onExit: (id, code) => {
          pipes.terminalExit(id)
          deps.send('term-exit', { id, code })
        },
        onChange: (info) => { deps.send('term-info', info); queueMicrotask(() => pipes.terminalChanged()) },
        onError: (message) => deps.send('term-error', message),
        onAgentDone: (id, source, requestId) => pipes.agentDone(id, false, source === 'mcp' ? requestId : undefined),
        onAgentError: (id, message) => pipes.terminalFailed(id, message),
        onAgentWaiting: (id, waiting) => pipes.agentWaiting(id, waiting),
        onCommandDone: (id, code, output) => pipes.commandDone(id, code, output)
      }, { quotaDir: accounts.quotaDir, identify: (kind, home) => accounts.identify(kind, home) })
      terminals = workspace
      try { await workspace.restore(settings) } catch (e) { await workspace.suspend(false); throw e }
      if (ctx !== c || shuttingDown) { await workspace.suspend(); throw new Error('프로젝트가 변경되었습니다') }
      return workspace
    }).catch((e: unknown) => {
      if (ctx === c) { loadingTerminals = null; terminals = null }
      throw new Error(`이 환경에서는 터미널을 열 수 없습니다: ${e instanceof Error ? e.message : String(e)}`)
    })
    return loadingTerminals
  }

  /** IN-F11: 터미널 작업 그래프를 실행한다. 노드가 끝나면 이어진 다음 노드를 연다. */
  const pipes = new PipelineRunner({
    createTerminal: async (kind, label, session, model, tabTitle, accountId) => {
      const c = need(), revision = projectRevision
      const chosen = kind !== 'shell' ? await accounts.resolve(kind, accountId) : undefined
      const settings = await ws.readSettings(c)
      const workspace = await terms()
      const title = (tabTitle || `${{ shell: '터미널', claude: 'Claude Code', codex: 'Codex' }[kind]} ${label}`).slice(0, 100)
      const open = (account?: AgentAccount) => {
        if (ctx !== c || revision !== projectRevision || shuttingDown) throw new Error('프로젝트가 변경되었습니다')
        return workspace.open(kind, settings, { title, resume: session, model, ...(account ? { accountId: account.id, accountHome: account.builtin ? undefined : account.configDir } : {}) })
      }
      const { reused, ...info } = chosen ? await accounts.launch(chosen.provider, chosen.id, open) : await open()
      deps.send('term-created', info)
      return { ...info, reused }
    },
    hasTerminal: (id) => !!terminals?.has(id),
    getTerminal: (id) => terminals?.get(id),
    whenReady: async (id, onChoice) => (await terms()).whenReady(id, onChoice),
    submit: (id, text) => terminals?.submit(id, text),
    setModel: async (id, model) => {
      const c = need(), settings = await ws.readSettings(c), workspace = await terms()
      if (ctx !== c) throw new Error('프로젝트가 변경되었습니다')
      await workspace.setModel(id, model, settings)
    },
    beginOutputCapture: (id, prompt, schema, messages) => terminals?.beginOutputCapture(id, prompt, schema, messages),
    syncMessageRun: (runId, scope) => terminals?.syncMessageRun(runId, scope),
    readAgentOutput: (id) => terminals?.readAgentOutput(id),
    captureRequestId: (id) => terminals?.captureRequestId(id),
    endOutputCapture: (id) => terminals?.endOutputCapture(id),
    interrupt: (id) => terminals?.write(id, '\x03'),
    runCommand: (id, command) => terminals?.runCommand(id, command),
    completeTasks: async (ids) => {
      for (const id of ids) await tk.updateTask(need(), id, { status: '완료' })
    },
    emit: (state) => {
      const record = pipes.execution(state.runId)
      if (record) history?.save(record)
      deps.send('pipeline-state', state)
      pipes.trimCompleted()
    }
  })

  /** 프로젝트를 바꾸거나 닫으면 터미널이 모두 꺼지므로 돌던 작업 그래프도 멈춘다. */
  function stopTerminals(): Promise<void> {
    pipes.stopMany(pipes.list().map((r) => r.runId))
    const workspace = terminals
    terminals = null
    loadingTerminals = null
    if (workspace) closingTerminals = workspace.suspend().finally(() => { closingTerminals = null })
    return closingTerminals ?? Promise.resolve()
  }

  function stopTests(): Promise<void> {
    return testProc ? stopOwnedChild(testProc) : Promise.resolve()
  }

  const need = (): ws.Ctx => {
    if (!ctx) throw new Error('프로젝트가 열려 있지 않습니다')
    return ctx
  }

  async function readRecent(): Promise<string[]> {
    try {
      return JSON.parse(await fs.readFile(deps.recentFile, 'utf8'))
    } catch {
      return []
    }
  }

  async function remember(dir: string) {
    const list = [dir, ...(await readRecent()).filter((d) => d !== dir)].slice(0, 10)
    await fs.mkdir(path.dirname(deps.recentFile), { recursive: true })
    await fs.writeFile(deps.recentFile, JSON.stringify(list), 'utf8')
  }

  async function opened(c: ws.Ctx) {
    const revision = ++projectRevision
    recovery?.abort()
    scheduler?.stop()
    await scheduler?.flush()
    if (revision !== projectRevision || shuttingDown) throw new Error('프로젝트가 변경되었습니다')
    if (ctx?.projectDir !== c.projectDir) {
      await stopTerminals()
      history?.finish()
      pipes.reset()
      const key = createHash('sha256').update(path.resolve(c.projectDir)).digest('hex')
      history = new PipelineHistory(path.join(path.dirname(deps.recentFile), 'pipeline-runs', key), (error) => deps.send('project-error', `실행 기록 저장 실패: ${error instanceof Error ? error.message : String(error)}`))
      await history.load()
    }
    if (revision !== projectRevision || shuttingDown) throw new Error('프로젝트가 변경되었습니다')
    ctx = c
    const scheduleKey = createHash('sha256').update(path.resolve(c.projectDir)).digest('hex')
    const nextScheduler = new PipelineScheduler({
      file: path.join(path.dirname(deps.recentFile), 'pipeline-schedules', `${scheduleKey}.json`),
      now: deps.scheduleNow,
      changed: () => { if (ctx === c) deps.send('schedules-changed', null) },
      onError: (error) => { if (ctx === c) deps.send('project-error', `예약 실행 오류: ${error instanceof Error ? error.message : String(error)}`) },
      isRunning: (id) => pipes.list().some((run) => run.pipelineId === id && run.status === 'running'),
      check: async (request) => {
        if (ctx !== c || shuttingDown) return { message: '프로젝트가 변경되었습니다' }
        const { prepared } = await prepareGraphRequest(request)
        for (const execution of prepared) {
          const block = await accounts.check(execution.pipe.nodes.filter(isAgent).map((node) => node.kind as AgentProvider), execution.options.accountIds, true)
          if (block) return block
        }
      },
      run: (request, trigger) => { if (ctx !== c || shuttingDown) throw new Error('프로젝트가 변경되었습니다'); return runGraphs(request, trigger) }
    })
    scheduler = nextScheduler
    try { await nextScheduler.load() }
    catch (error) { deps.send('project-error', `예약을 불러오지 못했습니다: ${error instanceof Error ? error.message : String(error)}`) }
    await remember(c.projectDir)
    deps.onProjectOpened(c)
    if (ctx === c && !shuttingDown) nextScheduler.start()
    return { ...c, settings: await ws.readSettings(c), isGit: await ws.isGitRepo(c.projectDir) }
  }

  /** 저장으로 생긴 큰 변경은 바로 영향 검토로 넘긴다 (system-design S6). */
  async function afterChange(change: ChangeSet | null) {
    if (!change) return null
    const links = change.target.startsWith('spec-') ? await vr.scanTestLinks(need().projectDir) : []
    return ir.openReview(need(), change, links)
  }

  /** 앱이 꺼져 있던 동안 생긴 큰 변경을 다시 처리한다. */
  async function replayChanges(c: ws.Ctx, signal: AbortSignal) {
    const [changes, reviews] = await Promise.all([listChanges(c), ir.listReviews(c)])
    // 검토 파일이 만들어진 변경은 완료됐다. 일부 항목에만 합쳐진 변경은 중단된 복원일 수 있다.
    const reviewed = new Set(reviews.map((review) => review.trigger))
    const pending = changes.filter((change) => change.size === 'major' && !reviewed.has(change.id))
    if (signal.aborted || !pending.length) return false
    const links = pending.some((change) => change.target.startsWith('spec-')) ? await vr.scanTestLinks(c.projectDir, signal) : []
    let changed = false
    for (const change of pending) {
      if (signal.aborted) break
      await ir.openReview(c, change, links)
      changed = true
    }
    return changed
  }

  async function executionEnvironment(c: ws.Ctx, snapshotIds = new Set<string>(), graphs?: Pipeline[]): Promise<Env & { sources: PipelineSource[] }> {
    const [tasks, specs, changes, library, skills, designs] = await Promise.all([tk.listTasks(c), sp.listSpecs(c), listChanges(c), graphs ?? pl.listPipelines(c), sk.listSkills(c.projectDir), ds.listDesigns(c)])
    const sources: PipelineSource[] = [
      ...tasks.map((t): PipelineSource => ({ kind: 'task', id: t.id, title: t.title, text: taskText(t), version: createHash('sha256').update(JSON.stringify(t)).digest('hex'), location: { page: 'tasks', focus: t.id } })),
      ...specs.flatMap((s): PipelineSource[] => [
        { kind: 'spec', id: s.id, title: s.title, text: s.content, version: String(s.version), location: { page: 'domains', focus: `${s.domainId}#spec` } },
        ...s.features.map((f): PipelineSource => ({ kind: 'feature', id: `${s.id}#${f.id}`, title: f.name, text: featureText(f), version: String(s.version), location: { page: 'domains', focus: `${s.domainId}#spec` } }))
      ]),
      ...await Promise.all(changes.map(async (change): Promise<PipelineSource> => {
        const snapshot = snapshotIds.has(change.id) ? await readSnapshot(c, change.id) : null
        return { kind: 'change', id: change.id, title: change.summary, version: change.created,
          text: [`Change ${change.id}: ${change.summary}`, `${change.target} v${change.from} → v${change.to}`, `Changed: ${change.changed.join(', ') || '전체'}`, ...(snapshot ? [`File: ${snapshot.file}`, `Before:\n${snapshot.before}`, `After:\n${snapshot.after}`] : [])].join('\n\n'),
          location: { page: 'reviews', focus: `change:${change.id}` } }
      }))
    ]
    return { tasks, specs, sources, library, skills: skills.map((s) => ({ id: sk.skillId(s), name: s.name, body: s.body })), designs: designs.map((d) => ({ id: d.id, title: d.title, system: d.system, content: d.content })) }
  }

  async function prepareGraphRequest(request: PipelineRunRequest) {
    const c = need()
    if (request.accountIds !== undefined && (!request.accountIds || typeof request.accountIds !== 'object' || Array.isArray(request.accountIds) || Object.entries(request.accountIds).some(([kind, id]) => !AGENT_PROVIDERS.includes(kind as AgentProvider) || typeof id !== 'string' || !id))) throw new Error('실행 계정을 다시 선택하세요')
    const accountIds = { ...await accounts.selection(), ...request.accountIds }
    const library = await pl.listPipelines(c), graph = library.find((p) => p.id === request.pipelineId)
    if (!graph) throw new Error('작업 그래프를 찾을 수 없습니다')
    if (graph.template) throw new Error('함수는 작업 그래프에서 호출하세요')
    const snapshotIds = new Set([...(request.selection?.sources.filter((s) => s.kind === 'change').map((s) => s.id) ?? []), ...Object.values(request.values ?? {}).flatMap((v) => v.split('\n')), ...graph.nodes.flatMap((n) => Object.values(n.values ?? {}).flatMap((v) => v.split('\n')))])
    const env = await executionEnvironment(c, snapshotIds, library)
    await accounts.list()
    const workspace = await terms()
    env.terminals = workspace.layout().tabs.map((t) => workspace.get(t.id) ?? t)
    const prepared = prepareExecutions(graph, env, { ...request, accountIds, terminalIds: request.terminalIds ?? [], allowNew: request.allowNew ?? false })
    for (const execution of prepared) for (const node of execution.pipe.nodes.filter(isAgent)) {
      const selected = await accounts.resolve(node.kind as AgentProvider, accountIds[node.kind as AgentProvider])
      if (node.terminalInput && 'tabId' in node.terminalInput) {
        const terminal = workspace.get(node.terminalInput.tabId)
        if (terminal && (terminal.accountId ?? defaultAccountId(node.kind as AgentProvider)) !== selected.id) throw new Error('연결한 터미널의 계정이 선택한 실행 계정과 다릅니다')
      }
    }
    if (ctx !== c) throw new Error('프로젝트가 변경되었습니다')
    return { c, prepared }
  }

  async function runGraphs(request: PipelineRunRequest, schedule?: ScheduleTrigger) {
    const revision = projectRevision
    const { c, prepared } = await prepareGraphRequest(request)
    for (const execution of prepared) {
      const block = await accounts.check(execution.pipe.nodes.filter(isAgent).map((node) => node.kind as AgentProvider), execution.options.accountIds, !!schedule || !!request.accountIds)
      if (block) throw new Error(block.message)
    }
    if (ctx !== c || revision !== projectRevision || shuttingDown) throw new Error('프로젝트가 변경되었습니다')
    return prepared.map(({ pipe, options }) => pipes.start(pipe, true, { ...options, schedule }))
  }

  function schedules(): PipelineScheduler {
    need()
    if (!scheduler) throw new Error('예약을 불러오지 못했습니다')
    return scheduler
  }

  async function accountUpdated<T>(operation: Promise<T>): Promise<T> {
    const result = await operation
    await scheduler?.recheckBlocked()
    return result
  }

  return {
    importDocumentImages: (files: DocumentImageInput[], document: string) => importDocumentImages(need(), files, document, SKILL_LOCATIONS.map((location) => path.join(os.homedir(), `.${location}`, 'skills'))),
    // Workspace
    async recentProjects() {
      const out: string[] = []
      for (const d of await readRecent()) if (await exists(d)) out.push(d)
      return out
    },
    async removeRecentProject(dir: string) {
      const recent = await readRecent()
      const key = dir.replace(/\\/g, '/').toLowerCase()
      const remaining = recent.filter((d) => d.replace(/\\/g, '/').toLowerCase() !== key)
      if (remaining.length === recent.length) return
      await fs.writeFile(deps.recentFile, JSON.stringify(remaining), 'utf8')
    },
    pickFolder: () => deps.pickFolder(),
    async createProject(dir: string, name?: string) {
      return opened(await ws.createProject(dir, name))
    },
    async openProject(dir: string) {
      const c = await ws.openProject(dir)
      const r = await opened(c)
      if (ctx !== c) throw new Error('프로젝트가 변경되었습니다')
      const controller = new AbortController()
      recovery = controller
      // 프로젝트 화면부터 연다. 저장소 전체 검사는 열기 응답을 기다리게 하지 않는다.
      setTimeout(() => {
        if (controller.signal.aborted) return
        void replayChanges(c, controller.signal).then((changed) => {
          if (changed && ctx === c && !controller.signal.aborted) deps.send('files-changed', null)
        }).catch((error: unknown) => {
          if (ctx === c && !controller.signal.aborted) deps.send('project-error', `변경 검토 복원 실패: ${error instanceof Error ? error.message : String(error)}`)
        })
      }, 0)
      return r
    },
    async currentProject() {
      return ctx ? { ...ctx, settings: await ws.readSettings(ctx), isGit: await ws.isGitRepo(ctx.projectDir) } : null
    },
    async closeProject() {
      projectRevision++
      recovery?.abort()
      // 다음 열기에서 진행 중인 저장까지 기다려 예약 회차가 덮어써지지 않게 한다.
      scheduler?.stop()
      ctx = null
      const results = await Promise.allSettled([Promise.resolve().then(stopTerminals), Promise.resolve().then(stopTests)])
      history?.finish()
      pipes.reset()
      history = null
      const flush = await Promise.allSettled([Promise.resolve().then(() => scheduler?.flush())])
      const failures = [...results, ...flush].filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      if (failures.length) throw new AggregateError(failures.map((result) => result.reason), '프로젝트 종료 정리 실패')
    },
    getSettings: () => ws.readSettings(need()),
    saveSettings: (s: ws.ProjectSettings) => ws.saveSettings(need(), s),

    async dashboard() {
      const c = need()
      const settings = await ws.readSettings(c)
      const [pending, inbox, tasks, changes, checks, requests, run] = await Promise.all([
        ir.pendingItems(c),
        tk.listInbox(c),
        tk.listTasks(c),
        listChanges(c),
        dr.listChecks(c),
        dr.listRequests(c),
        vr.loadLastRun(c)
      ])
      const sessionCount = await dr.pendingSessionCount(c).catch(() => 0)
      const specs = await sp.listSpecs(c)
      const stale = specs.filter((s) => sp.specStaleness(s, changes).length > 0).map((s) => s.id)
      return {
        settings,
        pendingReviews: pending.length,
        inbox: inbox.length,
        dueTasks: tk.dueTasks(tasks, changes),
        openTasks: tasks.filter((t) => t.status === '대기' || t.status === '진행').length,
        staleSpecs: stale,
        driftDue: dr.isDriftDue(checks, settings, sessionCount),
        pendingSessions: sessionCount,
        pendingRequests: requests.filter((r) => r.status === 'pending').length,
        lastRun: run ? { at: run.at, passed: run.passed, failed: run.failed, total: run.total } : null
      }
    },

    // Domain Modeling
    listDomains: () => dm.listDomains(need()),
    createDomain: (input: dm.CreateDomainInput) => dm.createDomain(need(), input),
    async saveDomain(id: string, patch: dm.DomainPatch, change: ChangeInput) {
      const r = await dm.saveDomain(need(), id, patch, change)
      return { ...r, review: await afterChange(r.change) }
    },
    async deleteDomain(id: string) {
      const c = need()
      const spec = (await sp.listSpecs(c)).find((s) => s.domainId === id)
      const live = spec ? spec.features.filter((f) => f.status !== '폐기').length : 0
      return dm.deleteDomain(c, id, live)
    },
    /** 도메인 지도: 상위 안에 하위를 묶고 도메인 사이 관계를 선으로 */
    domainMap: () => buildDomainMap(need()),
    /** 고른 도메인 하나의 그래프 (하위 도메인·개념·관계) */
    domainScope: (rootId: string) => buildDomainScope(need(), rootId),
    /** 모델 표의 코드 위치가 실제 코드에 있는지 */
    async checkAnchors(domainId?: string) {
      const c = need()
      const domains = await dm.listDomains(c)
      return checkAnchors(c, domainId ? domains.filter((d) => d.id === domainId) : domains)
    },
    /** 모델 섹션이 없는 도메인 문서 본문에 빈 모델 표를 붙인 결과 (저장은 하지 않음) */
    withModelSection: (content: string) => ensureModelSection(content),
    /** 모델 표에 개념 한 줄을 넣고 저장한다. 다른 화면에서 쓰던 항목에 바로 잇도록 `도메인id/이름`을 돌려준다. */
    async addConcept(domainId: string, input: NewConcept) {
      const c = need()
      const domain = (await dm.listDomains(c)).find((d) => d.id === domainId)
      if (!domain) throw new Error(`도메인을 찾을 수 없습니다: ${domainId}`)
      const content = appendConcept(domain.content, input)
      const name = input.name.trim()
      const r = await dm.saveDomain(c, domainId, { content }, { size: 'minor', summary: `모델 추가: ${name}` })
      await afterChange(r.change)
      return { domain: r.domain, ref: `${domainId}/${name}` }
    },
    /** 모델 표의 한 줄을 고친다. 이름을 바꾸면 그 모델을 참조하던 상세 동작과 실행 단계는 다시 연결해야 한다. */
    async updateConcept(domainId: string, oldName: string, input: NewConcept) {
      const c = need()
      const domain = (await dm.listDomains(c)).find((d) => d.id === domainId)
      if (!domain) throw new Error(`도메인을 찾을 수 없습니다: ${domainId}`)
      const content = replaceConcept(domain.content, oldName, input)
      const name = input.name.trim()
      const r = await dm.saveDomain(c, domainId, { content }, { size: 'minor', summary: `모델 수정: ${name}` })
      await afterChange(r.change)
      return { domain: r.domain, ref: `${domainId}/${name}` }
    },
    /** 작성 화면의 자료 연결에서 찾을 수 있는 모든 자료 */
    async authorSources() {
      const c = need()
      const domains = await dm.listDomains(c)
      const [specs, designs] = await Promise.all([sp.listSpecs(c, domains), ds.listDesigns(c)])
      return taskLinkOptions(domains, specs, designs)
    },
    async history(target: string) {
      return (await listChanges(need())).filter((c) => c.target === target).reverse()
    },
    listRequests: () => dr.listRequests(need()),
    resolveRequest: (id: string) => dr.resolveRequest(need(), id),

    // Spec
    listSpecs: () => sp.listSpecs(need()),
    createSpec: (domainId: string) => sp.createSpec(need(), domainId),
    addFeature: (specId: string, input: { name: string; purpose?: string }) => sp.addFeature(need(), specId, input),
    async saveFeatures(specId: string, features: sp.Feature[], change?: ChangeInput | null) {
      const r = await sp.saveFeatures(need(), specId, features, change)
      return { ...r, review: await afterChange(r.change) }
    },
    reconfirmSpec: (specId: string, note: string) => sp.reconfirmSpec(need(), specId, note),
    async specStatus(specId: string) {
      const c = need()
      const spec = await sp.getSpec(c, specId)
      const changes = await listChanges(c)
      const links = await vr.scanTestLinks(c.projectDir)
      const run = await vr.loadLastRun(c)
      const pendingAcs = new Set(
        (await ir.pendingItems(c)).filter((p) => p.item.layer === 'test').map((p) => p.item.target.replace(/^test:/, ''))
      )
      return {
        stale: sp.specStaleness(spec, changes),
        acStatus: vr.acStatuses(spec.features, links, run, pendingAcs)
      }
    },
    /** 모든 명세의 AC 상태. 테스트 파일 훑기·실행 기록 읽기를 명세마다 반복하지 않고 한 번만 한다. */
    async allAcStatuses() {
      const c = need()
      const [specs, links, run, pending] = await Promise.all([sp.listSpecs(c), vr.scanTestLinks(c.projectDir), vr.loadLastRun(c), ir.pendingItems(c)])
      const pendingAcs = new Set(pending.filter((p) => p.item.layer === 'test').map((p) => p.item.target.replace(/^test:/, '')))
      return Object.fromEntries(specs.map((s) => [s.id, vr.acStatuses(s.features, links, run, pendingAcs)]))
    },

    // Design
    async listDesigns() {
      const c = need()
      const changes = await listChanges(c)
      return (await ds.listDesigns(c)).map((d) => ({ ...d, stale: ds.designStaleness(d, changes) }))
    },
    createDesign: (specId: string, featureId: string) => ds.createDesign(need(), specId, featureId),
    createSystemDesign: () => ds.createSystemDesign(need()),
    saveDesignSteps: (id: string, steps: ds.DesignStep[], title?: string) => ds.saveDesignSteps(need(), id, steps, title),
    async saveDesign(id: string, content: string, change: ChangeInput, sections: string[] = []) {
      const r = await ds.saveDesign(need(), id, content, change, sections)
      return { ...r, review: await afterChange(r.change) }
    },

    // Impact Review
    listReviews: () => ir.listReviews(need()),
    pendingItems: () => ir.pendingItems(need()),
    decide: (reviewId: string, target: string, decision: ir.Decision, note?: string) =>
      ir.decide(need(), reviewId, target, decision, note),
    async changesById(ids: string[]) {
      return (await listChanges(need())).filter((c) => ids.includes(c.id))
    },
    /** IR-F03: 변경 전·후 비교. full이면 접지 않고 전체를 보여준다. */
    async changeDiff(changeId: string, full = false) {
      const c = need()
      const change = (await listChanges(c)).find((x) => x.id === changeId)
      if (!change) throw new Error(`변경 기록을 찾을 수 없습니다: ${changeId}`)
      const r = await df.changeDiff(c, change)
      if ('unavailable' in r) return { change, unavailable: r.unavailable }
      return { change, file: r.file, diff: df.lineDiff(r.before, r.after, full ? -1 : 3), spec: df.specDifference(r.before, r.after) }
    },
    /** 문서 id → 이름·종류·현재 버전·기준 (변경 검토에서 원인 → 영향을 보여줄 때 씀) */
    async docIndex() {
      const c = need()
      const domains = await dm.listDomains(c)
      const specs = await sp.listSpecs(c, domains)
      const designs = await ds.listDesigns(c)
      const out: Record<string, { kind: 'domain' | 'spec' | 'design'; title: string; version: number; domainId?: string; basedOn: { ref: string; version: number; feature?: string }[] }> = {}
      // 어느 도메인의 문서인지 바로 보이도록 이름 앞에 도메인 경로를 붙인다 (예: 앱 기반 › 프로젝트 › 기능 명세 표)
      const pathOfFolder = (folder?: string) => {
        const d = domains.find((x) => x.folder === folder)
        return d ? dm.domainPathLabel(domains, d.id) : ''
      }
      for (const d of domains) out[d.id] = { kind: 'domain', title: dm.domainPathLabel(domains, d.id), version: d.version, basedOn: [] }
      for (const s of specs) {
        const base = dm.domainPathLabel(domains, s.domainId)
        out[s.id] = { kind: 'spec', title: `${base} › ${sp.SPEC_LABEL[s.role]}`, version: s.version, domainId: s.domainId, basedOn: s.basedOn }
        // 테스트 항목(test:<AC ID>)도 어느 도메인의 수용 기준인지 보이게
        for (const f of s.features) for (const a of f.acs) out[`test:${a.id}`] = { kind: 'spec', title: `${base} › ${a.id}`, version: s.version, domainId: s.domainId, basedOn: [] }
      }
      for (const d of designs) {
        const title = d.system ? '시스템 공통 설계' : `${pathOfFolder(d.folder)} › 설계: ${d.title}`
        out[d.id] = { kind: 'design', title, version: d.version, domainId: domains.find((x) => x.folder === d.folder)?.id, basedOn: [...d.basedOn, ...d.refs.map((r) => ({ ref: r.ref, version: r.version ?? 0, feature: r.section }))] }
      }
      return out
    },

    // Task
    listInbox: () => tk.listInbox(need()),
    addInbox: (title: string, source?: string) => tk.addInbox(need(), title, source),
    classifyInbox: (id: string, input: tk.ClassifyInput & { title?: string; body?: string }) => tk.classifyInbox(need(), id, input),
    discardInbox: (id: string) => tk.discardInbox(need(), id),
    listTasks: () => tk.listTasks(need()),
    createTask: (input: tk.ClassifyInput & { title: string; body?: string }) => tk.createTask(need(), input),
    updateTask: (id: string, patch: Partial<tk.Task>, expectedBody?: string) => tk.updateTask(need(), id, patch, expectedBody),
    deleteTask: (id: string) => tk.deleteTask(need(), id),
    reorderTasks: (ids: string[]) => tk.reorderTasks(need(), ids),
    /** 할 일 상세의 연결 문서: 링크한 기능 명세와 수용 기준, 도메인, 모델, 설계 */
    async taskContext(taskId: string) {
      const c = need()
      const task = (await tk.listTasks(c)).find((t) => t.id === taskId)
      if (!task) throw new Error('할 일을 찾을 수 없습니다')
      const domains = await dm.listDomains(c)
      const [specs, designs] = await Promise.all([sp.listSpecs(c, domains), ds.listDesigns(c)])
      return { docs: resolveTaskLinks(task.links, domains, specs, designs), options: taskLinkOptions(domains, specs, designs) }
    },
    /** 검수/시작 버튼에 작업 그래프를 정한다. null이면 연결을 푼다. */
    async setTaskAutomation(role: ws.TaskAutomationRole, pipelineId: string | null) {
      const c = need()
      if (role !== 'review' && role !== 'start') throw new Error('알 수 없는 실행 종류입니다')
      if (pipelineId !== null) taskGraphPort((await pl.listPipelines(c)).find((p) => p.id === pipelineId))
      const settings = await ws.readSettings(c)
      const next = { ...settings.taskAutomations }
      if (pipelineId === null) delete next[role]
      else next[role] = pipelineId
      const saved: ws.ProjectSettings = { ...settings, taskAutomations: next }
      if (!Object.keys(next).length) delete saved.taskAutomations
      await ws.saveSettings(c, saved)
      return saved.taskAutomations ?? {}
    },
    /** 할 일 하나를 입력으로 검수 또는 시작 그래프를 실행한다. */
    async runTaskAutomation(taskId: string, role: ws.TaskAutomationRole) {
      const c = need()
      const pipelineId = (await ws.readSettings(c)).taskAutomations?.[role]
      if (!pipelineId) throw new Error(`${TASK_ROLE_LABEL[role]}에 연결한 작업 그래프가 없습니다`)
      const task = (await tk.listTasks(c)).find((t) => t.id === taskId)
      if (!task) throw new Error('할 일을 찾을 수 없습니다')
      if (!isOpenTask(task)) throw new Error('완료하거나 취소한 할 일은 실행할 수 없습니다')
      const port = taskGraphPort((await pl.listPipelines(c)).find((p) => p.id === pipelineId))
      return (await runGraphs({ pipelineId, allowNew: true, selection: { port, sources: [{ kind: 'task', id: taskId }] } }))[0]
    },
    /** 할 일의 실행 기록. 검수/시작 중 어느 버튼으로 돌렸는지와 마지막 응답을 함께 돌려준다. */
    async taskRuns(taskId: string, limit = 10) {
      const c = need(), store = history
      const bound = (await ws.readSettings(c)).taskAutomations ?? {}
      const page = store?.list({ source: { kind: 'task', id: taskId }, limit: Math.min(Math.max(1, limit), 50) }) ?? { runs: [] }
      return Promise.all(page.runs.map(async (run) => {
        const record = pipes.execution(run.runId) ?? await store!.get(run.runId).catch(() => undefined)
        const role = (Object.keys(bound) as ws.TaskAutomationRole[]).find((r) => bound[r] === run.pipelineId)
        return { ...run, role, response: record ? finalResponse(record.state) : undefined }
      }))
    },

    // 되돌리기
    snapshotFiles: (files: string[]) => undo.snapshotFiles(need(), files),
    restoreFiles: (snaps: undo.FileSnap[]) => undo.restoreFiles(need(), snaps),
    async dueTasks() {
      const c = need()
      return tk.dueTasks(await tk.listTasks(c), await listChanges(c))
    },
    /** TK-F07 AC2: 완료 시 도메인 로직이 바뀌었다고 답하면 변경 요청을 만든다. */
    async requestDomainChange(domainId: string, note: string, source: string) {
      const c = need()
      const id = `req-${Date.now()}`
      await writeMd(
        path.join(c.dataRoot, 'requests', `${id}.md`),
        { id, kind: 'domain-request', domain: domainId, excerpt: note, source, status: 'pending', created: new Date().toISOString() },
        `${note}\n`
      )
    },

    // Verification
    scanTests: () => vr.scanTestLinks(need().projectDir),
    lastRun: () => vr.loadLastRun(need()),
    async testState(): Promise<vr.TestRunState> {
      const c = need()
      if (testSession?.projectDir === c.projectDir) return testSession.state
      const run = await vr.loadLastRun(c)
      // 파일을 읽는 사이 실행이 시작됐으면 현재 상태를 돌려준다.
      if (testSession?.projectDir === c.projectDir) return testSession.state
      return { revision: 0, running: false, log: run?.output ?? '', run }
    },
    async runTests(filter?: string) {
      const c = need()
      if (testBusy) throw new Error('테스트가 이미 실행 중입니다')
      testBusy = true
      try {
        const settings = await ws.readSettings(c)
        if (!settings.testCommand) throw new Error('프로젝트 설정에 테스트 명령을 먼저 등록하세요')
        const command = filter ? `${settings.testCommand} ${filter}` : settings.testCommand
        const junit = path.join(c.projectDir, settings.junitPath || 'test-results/junit.xml')
        const run = await vr.loadLastRun(c)
        const session = { projectDir: c.projectDir, state: { revision: ++testRevision, running: true, log: '', run } }
        testSession = session
        const send = (event: vr.TestRunEvent) => {
          if (ctx?.projectDir === c.projectDir) deps.send('test-state', event)
        }
        const output = (chunk: string) => {
          session.state = { ...session.state, revision: ++testRevision, log: (session.state.log + chunk).slice(-vr.TEST_OUTPUT_LIMIT) }
          send({ type: 'output', revision: session.state.revision, chunk })
        }
        send({ type: 'state', state: session.state })
        output(`$ ${command}\n`)
        let exitCode: number | null = null
        let results: vr.TestResult[] = []
        let error: string | undefined
        try {
          await fs.rm(junit, { force: true })
          if (ctx !== c || shuttingDown) throw new Error('프로젝트가 닫혔습니다')
          exitCode = await new Promise<number | null>((resolve) => {
            const proc = spawn(command, { cwd: c.projectDir, shell: true, env: process.env })
            testProc = proc
            proc.stdout?.on('data', (d: Buffer) => output(d.toString()))
            proc.stderr?.on('data', (d: Buffer) => output(d.toString()))
            proc.on('error', (e) => output(`\n${e.message}\n`))
            proc.on('close', resolve)
          })
          if (!(await exists(junit))) throw new Error(`결과 파일을 찾을 수 없습니다: ${junit}`)
          results = vr.parseJUnit(await fs.readFile(junit, 'utf8'))
        } catch (e) {
          error = e instanceof Error ? e.message : String(e)
          output(`\n${error}\n`)
        }
        const summary = { ...vr.summarize(command, exitCode, results, error), output: session.state.log }
        try {
          await vr.saveRun(c, summary)
        } catch (e) {
          const message = `실행 기록을 저장할 수 없습니다: ${e instanceof Error ? e.message : String(e)}`
          summary.error = [summary.error, message].filter(Boolean).join('\n')
          output(`\n${message}\n`)
          summary.output = session.state.log
        }
        session.state = { revision: ++testRevision, running: false, log: summary.output, run: summary }
        send({ type: 'state', state: session.state })
        if (ctx?.projectDir === c.projectDir) deps.send('test-done', summary)
        return summary
      } finally {
        testProc = null
        testBusy = false
      }
    },
    stopTests,

    // Knowledge
    listKnowledge: () => kn.listKnowledge(need()),
    saveKnowledge: (input: kn.KnowledgeInput) => kn.saveKnowledge(need(), input),

    // Knowledge Graph
    graph: () => kg.buildGraph(need()),

    // 연동: 내장 터미널 (IN-F09)
    async termCreate(kind: TerminalKind, cols?: number, rows?: number, accountId?: string) {
      const c = need(), revision = projectRevision
      const chosen = kind !== 'shell' ? await accounts.resolve(kind, accountId) : undefined
      const settings = await ws.readSettings(c)
      const manager = await terms()
      const create = (account?: AgentAccount) => {
        if (ctx !== c || revision !== projectRevision || shuttingDown) throw new Error('프로젝트가 변경되었습니다')
        return manager.create(kind, settings, cols, rows, account ? { accountId: account.id, accountHome: account.builtin ? undefined : account.configDir } : {})
      }
      const info = chosen ? await accounts.launch(chosen.provider, chosen.id, create) : create()
      deps.send('term-created', info)
      return info
    },
    async termState() {
      return (await terms()).state()
    },
    async termLayout() { return (await terms()).layout() },
    async termPeekAccountSource(provider: AgentProvider, targetId: string) { return (terminals ?? (loadingTerminals ? await loadingTerminals : null))?.activeAccountSource(provider, targetId) ?? null },
    async termAcknowledge(id: string, revision: number) { (await terms()).acknowledge(id, revision) },
    async termActivate(id: string) {
      const workspace = await terms()
      workspace.activate(id)
      return workspace.layout()
    },
    async termSelectGroup(id: string) { return (await terms()).selectGroup(id) },
    async termCreateGroup(title: string) { return (await terms()).createGroup(title) },
    async termRenameGroup(id: string, title: string) { return (await terms()).renameGroup(id, title) },
    async termDeleteGroup(id: string) { return (await terms()).deleteGroup(id) },
    async termMoveToGroup(id: string, groupId: string | null) { return (await terms()).moveToGroup(id, groupId) },
    async termReorderTab(id: string, targetId: string, position: TerminalOrderPosition) { return (await terms()).reorderTab(id, targetId, position) },
    async termReorderGroup(id: string, targetId: string, position: TerminalOrderPosition) { return (await terms()).reorderGroup(id, targetId, position) },
    async termRename(id: string, title: string) {
      return (await terms()).rename(id, title)
    },
    async termRestart(id: string) {
      const c = need()
      const settings = await ws.readSettings(c)
      const workspace = await terms()
      if (ctx !== c) throw new Error('프로젝트가 변경되었습니다')
      return workspace.restart(id, settings)
    },
    async termSetAgentOptions(id: string, options: import('../core/agentModel').AgentOptions) {
      const c = need(), settings = await ws.readSettings(c), workspace = await terms()
      if (ctx !== c) throw new Error('프로젝트가 변경되었습니다')
      await workspace.setAgentOptions(id, options, settings)
      return workspace.state().tabs.find((tab) => tab.id === id)!
    },
    async termWrite(id: string, data: string) {
      ;(await terms()).write(id, data)
    },
    async termResize(id: string, cols: number, rows: number) {
      ;(await terms()).resize(id, cols, rows)
    },
    async termKill(id: string) {
      const workspace = await terms()
      await workspace.kill(id)
      return workspace.layout()
    },

    // 연동: 터미널 작업 그래프 (IN-F11)
    listAgentAccounts: () => accounts.list(),
    recheckAccountSchedules: () => scheduler?.recheckBlocked(),
    selectAgentAccount: (provider: AgentProvider, id: string) => accountUpdated(accounts.select(provider, id)),
    async changeAgentAccount(request: AccountChangeRequest, senderActive?: () => boolean): Promise<TerminalSnapshot | undefined> {
      if (!request || !AGENT_PROVIDERS.includes(request.provider) || typeof request.targetId !== 'string' || !request.targetId || typeof request.expectedSelectedId !== 'string' || !request.expectedSelectedId || !['keep', 'fresh'].includes(request.mode) || (request.source && (typeof request.source.id !== 'string' || typeof request.source.accountId !== 'string' || !Number.isInteger(request.source.pid) || !Number.isSafeInteger(request.source.launchSequence) || request.source.launchSequence < 0))) throw new Error('계정 변경 요청을 확인하세요')
      if (request.mode === 'fresh' && !request.source) throw new Error('새 세션을 시작할 기존 터미널을 다시 선택하세요')
      const c = need(), revision = projectRevision, workspace = terminals ?? (loadingTerminals ? await loadingTerminals : null)
      const validate = () => {
        if (ctx !== c || revision !== projectRevision || shuttingDown || senderActive && !senderActive()) throw new Error('프로젝트가 변경되었습니다. 계정을 다시 선택하세요')
        if (loadingTerminals && !terminals || terminals !== workspace) throw new Error('현재 세션이 변경되었습니다. 계정을 다시 선택하세요')
        const affected = workspace?.activeAccountSource(request.provider, request.targetId)
        if (!request.source) {
          if (affected) throw new Error('현재 세션이 변경되었습니다. 계정을 다시 선택하세요')
        } else if (!affected || affected.id !== request.source.id || affected.accountId !== request.source.accountId || affected.pid !== request.source.pid || affected.launchSequence !== request.source.launchSequence && !(request.source.launchSequence === 0 && affected.launchSequence === 1)) {
          throw new Error('현재 세션이 변경되었거나 다시 시작되었습니다. 계정을 다시 선택하세요')
        }
      }
      validate()
      if (request.mode === 'keep') {
        await accounts.select(request.provider, request.targetId, request.expectedSelectedId, validate)
        void scheduler?.recheckBlocked().catch((error: unknown) => console.error('계정 변경 후 예약 확인 실패:', error))
        return undefined
      }
      if (!workspace) throw new Error('새 세션을 시작할 기존 터미널을 다시 선택하세요')
      const settings = await ws.readSettings(c), tabId = `term-${randomUUID()}`, priorActive = workspace.layout().active
      const undo = async (id: string) => {
        const restore = workspace.layout().active === id && ctx === c && revision === projectRevision && priorActive && workspace.layout().tabs.some((tab) => tab.id === priorActive)
        const closing = workspace.kill(id, true)
        let restoreError: unknown
        if (restore) try { workspace.activate(priorActive) } catch (error) { restoreError = error }
        let closeError: unknown
        try { await closing } catch (error) { closeError = error }
        if (restoreError || closeError) throw new AggregateError([restoreError, closeError].filter((error) => error !== undefined), '새 터미널 되돌리기에 실패했습니다')
      }
      const info = await accounts.selectAndLaunch(request.provider, request.targetId, request.expectedSelectedId, validate, async (account) => {
        validate()
        try { return workspace.create(request.provider, settings, undefined, undefined, { tabId, accountId: account.id, accountHome: account.builtin ? undefined : account.configDir }) }
        catch (error) {
          try { await undo(tabId) } catch (cleanupError) { throw new AggregateError([error, cleanupError], '새 터미널 시작과 되돌리기에 실패했습니다') }
          throw error
        }
      }, (created) => undo(created.id))
      deps.send('term-created', info)
      void scheduler?.recheckBlocked().catch((error: unknown) => console.error('계정 변경 후 예약 확인 실패:', error))
      return info
    },
    refreshAgentAccounts: (force = false) => force ? accountUpdated(accounts.refreshAll(true)) : accounts.refreshAll(false),
    saveAgentAccount: (input: AgentAccountInput) => accountUpdated(accounts.save(input)),
    removeAgentAccount: (id: string) => accountUpdated(accounts.remove(id)),
    refreshAgentAccount: (id: string) => accountUpdated(accounts.refresh(id)),
    async openAgentAccount(id: string) {
      const c = need(), all = await accounts.list(), account = all.find((row) => row.id === id)
      if (!account) throw new Error('계정을 찾을 수 없습니다')
      const settings = await ws.readSettings(c), workspace = await terms()
      if (ctx !== c) throw new Error('프로젝트가 변경되었습니다')
      const info = workspace.create(account.provider, settings, undefined, undefined, { title: account.label, accountId: account.id, accountHome: account.builtin ? undefined : account.configDir })
      deps.send('term-created', info)
      return info
    },
    listPipelines: () => pl.listPipelines(need()),
    reorderPipeline: (id: string, targetId: string, position: 'before' | 'after') => pl.reorderPipeline(need(), id, targetId, position),
    savePipeline: (input: { id?: string; title: string; template?: boolean; nodes: PipeNode[]; edges: PipeEdge[] }) => pl.savePipeline(need(), input),
    async deletePipeline(id: string) { await pl.deletePipeline(need(), id); await schedules().removePipeline(id) },
    listPipelineSchedules: () => schedules().list(),
    async savePipelineSchedule(input: ScheduleInput) {
      const c = need(), store = schedules()
      await prepareGraphRequest(input.request)
      if (ctx !== c || scheduler !== store) throw new Error('프로젝트가 변경되었습니다')
      return store.save(input)
    },
    setPipelineScheduleEnabled: (id: string, enabled: boolean) => schedules().setEnabled(id, enabled),
    deletePipelineSchedule: (id: string) => schedules().remove(id),
    agentModels,
    /** DM-F02-AC4: 이 프로젝트에서 로컬에 저장된 Claude Code·Codex 세션 (최근 것부터). id는 --resume에 넘기는 세션 id */
    async agentSessions(kind: 'claude' | 'codex') {
      const dir = need().projectDir
      const list = kind === 'claude' ? await dr.listClaudeSessions(dir) : await dr.listCodexSessions(dir)
      const sessions = await Promise.all(list.map(async (s) => {
        const id = s.id.slice(kind.length + 1)
        return { id, name: await readSessionTitle(kind, id, dir), updatedAt: s.updatedAt, firstPrompt: s.firstPrompt, messages: s.messages }
      }))
      return sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    },
    async runPipeline(id: string) { return (await runGraphs({ pipelineId: id }))[0] },
    runPipelineBatch: runGraphs,
    async pipelineSources() {
      const env = await executionEnvironment(need())
      const openTasks = new Set(env.tasks?.filter(isOpenTask).map((t) => t.id))
      return env.sources.filter((s) => s.kind !== 'task' || openTasks.has(s.id)).map(({ text: _t, version: _v, ...source }) => source)
    },
    listPipelineRuns: (filter?: RunFilter) => history?.list(filter) ?? { runs: [], total: 0, counts: { running: 0, waiting: 0, done: 0, failed: 0, stopped: 0 } },
    async pipelineExecution(id: string) {
      const live = pipes.execution(id)
      if (live) return live
      if (!history) throw new Error('프로젝트가 열려 있지 않습니다')
      return history.get(id)
    },
    async retryPipeline(id: string) {
      const c = need(), store = history
      const record = pipes.execution(id) ?? await store?.get(id)
      if (!record) throw new Error('실행 기록을 찾을 수 없습니다')
      if (record.state.status === 'running') throw new Error('진행 중인 작업은 다시 실행할 수 없습니다')
      const block = await accounts.check(record.pipe.nodes.filter(isAgent).map((node) => node.kind as AgentProvider), record.options.accountIds, !!record.options.accountIds)
      if (block) throw new Error(block.message)
      if (ctx !== c) throw new Error('프로젝트가 변경되었습니다')
      return pipes.start(record.pipe, true, { ...record.options, retryOf: id, groupId: `group-${newNodeId()}` })
    },
    stopPipelineGroup(groupId: string) {
      return pipes.stopMany(pipes.list().filter((r) => r.groupId === groupId && r.status === 'running').map((r) => r.runId))
    },
    async retryPipelineGroup(groupId: string) {
      const c = need(), store = history
      if (!store) throw new Error('실행 기록을 찾을 수 없습니다')
      const rows = []
      for (let offset = 0; ; offset += 100) {
        const page = store.list({ groupId, status: 'failed', offset, limit: 100 })
        rows.push(...page.runs)
        if (offset + page.runs.length >= page.total) break
      }
      const records = await Promise.all(rows.map((r) => pipes.execution(r.runId) ?? store.get(r.runId)))
      for (const record of records) {
        const block = await accounts.check(record.pipe.nodes.filter(isAgent).map((node) => node.kind as AgentProvider), record.options.accountIds, !!record.options.accountIds)
        if (block) throw new Error(block.message)
      }
      if (ctx !== c) throw new Error('프로젝트가 변경되었습니다')
      const nextGroup = `group-${newNodeId()}`
      return records.map((record) => pipes.start(record.pipe, true, { ...record.options, groupId: nextGroup, retryOf: record.state.runId }))
    },
    stopPipeline: (runId: string) => pipes.stop(runId),
    /** 스킬 노드에서 고를 Claude Code·Codex·공용 스킬 (프로젝트·내 홈) */
    async listSkills() {
      return (await sk.listSkills(need().projectDir)).map((s) => ({ ...s, id: sk.skillId(s) }))
    },
    async saveSkill(input: sk.SkillInput) {
      const skill = await sk.saveSkill(need().projectDir, input)
      deps.send('skills-changed', null)
      return { ...skill, id: sk.skillId(skill) }
    },
    pipelineRuns: () => pipes.list(),
    pipelineMessages: (runId: string) => terminals?.messageLog(runId) ?? [],
    /** 응답 끝 신호를 놓쳤을 때 사람이 직접 "이 노드는 끝났다"고 넘긴다 */
    markNodeDone: (runId: string, nodeId: string) => {
      const node = pipes.list().find((run) => run.runId === runId)?.nodes[nodeId]
      if (node?.status === 'running' && node.termId) terminals?.markDone(node.termId)
      return pipes.markDone(runId, nodeId)
    },
    killAllTerminals(): Promise<void> {
      if (shutdownPromise) return shutdownPromise
      shuttingDown = true
      projectRevision++
      scheduler?.stop()
      recovery?.abort()
      history?.finish()
      shutdownPromise = Promise.allSettled([
        Promise.resolve().then(stopTerminals),
        Promise.resolve().then(stopTests),
        Promise.resolve().then(() => scheduler?.flush())
      ]).then((results) => {
        const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
        if (failures.length) throw new AggregateError(failures.map((result) => result.reason), '프로젝트 종료 정리 실패')
      })
      return shutdownPromise
    }
  }
}

export type Api = ReturnType<typeof createApi>
