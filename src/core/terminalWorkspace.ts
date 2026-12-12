import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, promises as fs, renameSync, rmSync, statSync, writeFileSync } from 'fs'
import { randomUUID } from 'crypto'
import os from 'os'
import path from 'path'
import { TerminalManager, terminalCommand, validateSessionId, type TerminalActivity, type TerminalEvents, type TerminalInfo, type TerminalKind, type TerminalSnapshot } from './terminal'
import { encodeClaudeProjectDir } from './drift'
import { codexMetadataFiles, readCodexMetadata, sameProjectPath } from './sessionMetadata'
import { awaitTerminalHelpers, beginOutputCapture, bindCaptureSession, captureCodexResult, recoverClaudeTurn, submittedClaudeSession, capturePromptHash, endOutputCapture, readAgentError, readAgentOutput, readMcpCompletion, markMcpPhysicalPending, clearMcpPhysicalPending, freezeTerminalIntegration, prepareTerminalIntegration, readCliLaunch, resumeOptions, shellQuote, takeAgentSignals, withTerminalModel, withTerminalEffort, type CliLaunch } from './terminalIntegration'
import { messageRoot, readMessageLog, writeMessageScope, type MessageBinding, type MessageScope } from './sessionMessages'
import { CodexCaptureReader } from './codexCapture'
import { effortProblem, modelProblem, type AgentOptions } from './agentModel'
import { agentModels } from './agentModels'
import type { Ctx, ProjectSettings } from './workspace'
import { ACCOUNT_CREDENTIAL_ENV, AGENT_LABELS, defaultAccountId, type AgentProvider } from './agentAccounts'

interface AccountOptions { accountId?: string; accountHome?: string }

interface SavedTab extends AgentOptions, AccountOptions {
  id: string
  kind: TerminalKind
  /** Orbit의 고정 표시 이름. CLI 세션 제목과 동기화하지 않는다. */
  title: string
  sessionId?: string
  cols: number
  rows: number
  output: string
  createdAt: number
  exited?: number
  launch?: CliLaunch
  codexPrefix?: string
  groupId?: string
  activity?: TerminalActivity
  activityRevision?: number
}

export interface TerminalGroup {
  id: string
  title: string
}

export interface TerminalLayout {
  tabs: TerminalInfo[]
  groups: TerminalGroup[]
  active: string | null
  /** all: 전체, ungrouped: 미분류, 그 외에는 그룹 ID */
  activeGroup: string
}

export interface TerminalState extends TerminalLayout {
  tabs: TerminalSnapshot[]
}

export interface ActiveAccountSource {
  id: string
  kind: AgentProvider
  title: string
  accountId: string
  pid: number
  launchSequence: number
}

export type TerminalOrderPosition = 'before' | 'after'

/** Keep the useful cause across Electron IPC without exposing state JSON or paths. */
function closeFailure(error: unknown): string {
  if (error instanceof AggregateError) return error.errors.map(closeFailure).join(', ')
  if (error instanceof SyntaxError) return '터미널 상태 JSON 구문 오류'
  if (!(error instanceof Error)) return '알 수 없는 종료 오류'
  const failure = error as NodeJS.ErrnoException & { cmd?: string }
  const code = typeof failure.code === 'number' && Number.isSafeInteger(failure.code) ? String(failure.code)
    : typeof failure.code === 'string' && /^[A-Z][A-Z0-9_]{0,19}$/.test(failure.code) ? failure.code : 'unknown'
  if (failure.cmd?.startsWith('taskkill ')) return `taskkill 오류 코드 ${code}`
  if (failure.code !== undefined) return `파일 시스템 오류 코드 ${code}`
  if (error.message.startsWith('터미널 종료 시간이 초과됐습니다:')) return 'PTY 종료 시간 초과'
  if (error.message.startsWith('Orbit MCP 도우미 종료 시간 초과:')) return 'MCP 도우미 종료 시간 초과'
  return '알 수 없는 네이티브 종료 오류'
}

function closeError(failures: unknown[], details = failures.map(closeFailure)): AggregateError {
  return new AggregateError(failures, `터미널 종료 정리 실패: ${details.join('; ').slice(0, 400)}`)
}

function reorder<T extends { id: string }>(items: T[], id: string, targetId: string, position: TerminalOrderPosition): T[] {
  if (position !== 'before' && position !== 'after') throw new Error('이동 위치가 올바르지 않습니다')
  const item = items.find((entry) => entry.id === id)
  if (!item || !items.some((entry) => entry.id === targetId)) throw new Error('순서를 바꿀 항목을 찾을 수 없습니다')
  if (id === targetId) return items
  const ordered = items.filter((entry) => entry.id !== id)
  const index = ordered.findIndex((entry) => entry.id === targetId) + (position === 'after' ? 1 : 0)
  ordered.splice(index, 0, item)
  return ordered
}
/** CLI가 알려 준 ID와 일치하는 헤더만 찾는다. 구버전 저장 상태는 탭 고유 originator로 연결한다. */
export async function findCodexSession(projectDir: string, tabId: string, root = process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), since = 0, prefix?: string): Promise<string | undefined> {
  return (await findCodexSessionFile(projectDir, tabId, root, since, prefix))?.id
}
async function findCodexSessionFile(projectDir: string, tabId: string, root = process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), since = 0, prefix?: string): Promise<{ id: string; file: string } | undefined> {
  let latest: { id: string; file: string; created: number } | undefined
  for await (const file of codexMetadataFiles(path.join(root, 'sessions'), prefix ? 0 : since, prefix)) {
    const meta = await readCodexMetadata(file)
    if (!meta || !sameProjectPath(meta.cwd, projectDir)) continue
    if (prefix ? !meta.id.startsWith(prefix) : meta.originator !== `orbit-${tabId}`) continue
    if (meta.source && meta.source !== 'cli') continue
    validateSessionId(meta.id)
    // 일부 Codex 버전은 제목의 UUID 끝을 줄인다. 유일한 메타데이터일 때만 연결한다.
    if (prefix && latest && latest.id !== meta.id) return
    const created = Date.parse(meta.timestamp ?? '') || statSync(file).birthtimeMs
    if (!latest || created > latest.created) latest = { id: meta.id, file, created }
  }
  return latest
}
/** 프롬프트를 보낸 뒤 작업 시작 신호를 기다리는 간격과 Enter 재전송 횟수 */
const SUBMIT_CHECK_MS = 4000
const SUBMIT_RETRIES = 3
/** 화면이 이만큼 멈춰 있어야 Enter를 다시 보낸다 */
const SUBMIT_QUIET_MS = 2000
/** 실패로 닫기 전에 화면이 멈춰 있어야 하는 시간 */
const SUBMIT_FAIL_QUIET_MS = 15_000
/** 시작 신호를 기다리는 최대 시간: 기본 60초 + 1KB당 1초, 최대 15분 */
export function submitDeadline(size: number): number {
  return Math.min(15 * 60_000, 60_000 + Math.ceil(size / 1000) * 1000)
}
/** Claude 제목이 턴 끝으로 바뀐 뒤 Stop 훅 결과를 기다리는 시간 */
const CLAUDE_STOP_GRACE_MS = 8000

/** 탭 배치·이름·세션 ID·최근 터미널 출력을 저장한다. CLI 대화 본문은 가져오지 않는다. */
export class TerminalWorkspace {
  private tabs = new Map<string, SavedTab>()
  private active: string | null = null
  private groups: TerminalGroup[] = []
  private activeGroup = 'all'
  private manager: TerminalManager
  private transitions = new Set<string>()
  private teardowns = new Set<Promise<void>>()
  private teardownFailures: unknown[] = []
  private timer: NodeJS.Timeout | null = null
  private stopped = false
  private suspendPromise: Promise<void> | null = null
  private restoring = false
  private restoreLaunches = new Map<string, CliLaunch | undefined>()
  private binding: Promise<void> | null = null
  private nextBind = 0
  private monitor: NodeJS.Timeout
  private titleBuffers = new Map<string, string>()
  private codexStatusTabs = new Set<string>()
  private shellPastes = new Set<string>()
  private commands = new Set<string>()
  private codexFiles = new Map<string, { id: string; file: string }>()
  private captures = new Map<string, { since: number; requestId: string; promptHash: string; reader?: CodexCaptureReader; mcpNotified?: boolean }>()
  private mcpPhysicalPending = new Map<string, string>()
  private readingCaptures = false
  /** Claude 제목이 턴 끝(✳)으로 바뀐 시각. 다시 일하면 지운다. */
  private claudeIdleAt = new Map<string, number>()
  /** 보냈지만 에이전트가 받았다는 신호(작업 시작)를 아직 못 본 프롬프트 */
  private pendingSubmits = new Map<string, { at: number; tries: number; size: number }>()
  /** 탭에 마지막으로 출력이 온 시각. 긴 붙여넣기를 처리하는 동안은 화면이 계속 바뀐다. */
  private lastDataAt = new Map<string, number>()

  constructor(private file: string, private ctx: Ctx, spawn: typeof import('node-pty').spawn, private events: TerminalEvents, private accounts: { quotaDir?: string; identify?: (kind: AgentProvider, home: string) => string } = {}) {
    this.manager = new TerminalManager(spawn, {
      onData: (id, data, sequence) => {
        const tab = this.tabs.get(id)
        if (!tab) return
        tab.output = (tab.output + data).slice(-200000)
        this.lastDataAt.set(id, Date.now())
        const titles = (this.titleBuffers.get(id) ?? '') + data
        const matches = [...titles.matchAll(/\x1b\][02];([^\x07\x1b]*)(?:\x07|\x1b\\)/g)]
        // 완성된 제목은 한 번만 처리한다. 다음 출력에서 이전 작업 상태가 재생되면 안 된다.
        const last = matches.at(-1)
        const tail = titles.slice(last ? last.index! + last[0].length : 0)
        const pending = tail.lastIndexOf('\x1b]')
        this.titleBuffers.set(id, pending >= 0 && tail.length - pending <= 8192 ? tail.slice(pending) : tail.endsWith('\x1b') ? '\x1b' : '')
        try {
          if (matches.length) {
            this.syncLaunch(tab)
            for (const match of matches) {
              const title = match[1]
              if (tab.kind === 'shell' && !this.commands.has(id) && /^orbit:shell:ready(?::\d+)?$/.test(title)) this.finishActivity(tab)
              if (tab.kind === 'claude') {
                // Claude는 일하는 동안 제목 앞에 스피너(◐◑◒◓ 등)를, 턴이 끝나면 ✳를 붙인다. 훅과 무관한 자체 신호다.
                const glyph = /^(\S)\s/.exec(title)?.[1]
                if (glyph === '✳') {
                  if (!this.claudeIdleAt.has(id)) this.claudeIdleAt.set(id, Date.now())
                  const capture = this.captures.get(id)
                  // A title emitted before this request's MCP receipt can be a
                  // delayed startup/previous-turn idle. It cannot release the tab.
                  if (!capture || readMcpCompletion(this.integrationDir(id)) !== undefined) {
                    this.finishActivity(tab)
                    if (!capture) this.clearMcpPhysicalPending(id)
                  }
                }
                else if (glyph && !/[\p{L}\p{N}]/u.test(glyph)) this.claudeIdleAt.delete(id)
              }
              if (tab.kind === 'codex') {
                const prefix = title.match(/\b([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{1,12})(?:\.\.\.|\s|$)/i)?.[1]
                if (prefix && prefix !== tab.codexPrefix) { tab.codexPrefix = prefix; this.nextBind = 0; this.save() }
                if (prefix && this.captures.has(id)) bindCaptureSession(this.integrationDir(id), prefix)
                // Windows ConPTY도 전달하는 OSC 제목의 상태만 읽는다. 방 이름은 바꾸지 않는다.
                const status = title.match(/(?:^|[|·]\s*)(Working|Thinking|Waiting|Ready)$/)?.[1]
                if (status) {
                  // 상태 제목은 입력창이 뜬 뒤에만 나온다 (시작 안내 창에서는 나오지 않는다)
                  this.manager.markReady(id)
                  if (status !== 'Ready') this.acceptSubmit(id)
                  this.setWaiting(id, status === 'Waiting')
                  this.codexStatusTabs.add(id)
                  if (status === 'Ready') {
                    if (!this.captures.has(id) || this.readAgentOutput(id) !== undefined) { this.finishActivity(tab); this.clearMcpPhysicalPending(id) }
                  }
                  else this.setActivity(tab, 'working')
                }
              }
            }
          }
        } catch (e) { this.events.onError?.(`세션 상태 저장 실패: ${String(e)}`) }
        if (!this.timer) {
          this.timer = setTimeout(() => {
            this.timer = null
            try { this.save() } catch (e) { this.events.onError?.(`터미널 저장 실패: ${String(e)}`) }
            void this.bindCodex().catch((e: unknown) => this.events.onError?.(`세션 ID 연결 실패: ${String(e)}`))
          }, 1000)
          this.timer.unref()
        }
        events.onData(id, data, sequence)
      },
      onExit: (id, code) => {
        this.commands.delete(id)
        const tab = this.tabs.get(id)
        if (tab) {
          try { freezeTerminalIntegration(this.integrationDir(id)) }
          catch (error) { events.onError?.(`터미널 연동 종료 실패: ${String(error)}`) }
          tab.exited = code
          if (tab.activity === 'working') this.setActivity(tab, 'idle')
        }
        this.save()
        events.onExit(id, code)
      },
      onCommandDone: (id, code, output) => {
        this.commands.delete(id)
        const tab = this.tabs.get(id)
        if (tab) this.finishActivity(tab)
        events.onCommandDone?.(id, code, output)
      }
    })
    this.monitor = setInterval(() => {
      if (this.restoring) return
      try {
        for (const tab of this.tabs.values()) this.syncLaunch(tab)
        // IN-F10: 훅이 남긴 작업·준비 신호
        for (const tab of this.tabs.values()) {
          if (tab.exited !== undefined) continue
          const dir = this.integrationDir(tab.id)
          const capture = this.captures.get(tab.id)
          for (const signal of takeAgentSignals(dir)) {
            // 완료 콜백이 다음 노드를 시작하면 이전 요청에서 읽은 나머지 신호는 폐기한다.
            if (this.captures.get(tab.id) !== capture) break
            // Stop/notify/StopFailure has no request ID. For MCP-owned graph
            // captures it may belong to the previous turn on the same CLI.
            if ((capture || this.mcpPhysicalPending.has(tab.id)) && (signal === 'done' || signal === 'idle')) continue
            if (signal === 'ready') this.manager.markReady(tab.id)
            if (signal !== 'ready') this.acceptSubmit(tab.id)
            if (signal !== 'ready') this.setWaiting(tab.id, signal === 'waiting')
            if (signal === 'working') this.setActivity(tab, 'working')
            if (signal === 'idle') {
              this.setActivity(tab, 'idle')
              this.events.onAgentError?.(tab.id, '에이전트 작업이 실패하거나 중단되었습니다')
            }
            if (signal === 'done') {
              const error = readAgentError(dir)
              // Codex 상태 제목과 notify가 같은 완료를 두 번 알리지 않게 한다.
              if (error || this.readAgentOutput(tab.id) !== undefined || (!this.captures.has(tab.id) && (tab.kind !== 'codex' || !this.codexStatusTabs.has(tab.id)))) this.finishActivity(tab)
              if (error) this.events.onAgentError?.(tab.id, error)
              else this.events.onAgentDone?.(tab.id)
            }
          }
          // MCP submission completes the graph node before a CLI Stop/notify hook.
          // Keep activity working until the CLI independently reports its turn idle.
          if (capture && this.captures.get(tab.id) === capture && !capture.mcpNotified && readMcpCompletion(dir) !== undefined) {
            markMcpPhysicalPending(dir, capture.requestId)
            this.mcpPhysicalPending.set(tab.id, capture.requestId)
            capture.mcpNotified = true
            this.acceptSubmit(tab.id)
            this.events.onAgentDone?.(tab.id, 'mcp', capture.requestId)
            if (tab.activity === 'completed') {
              this.finishActivity(tab)
              this.clearMcpPhysicalPending(tab.id)
            }
          }
        }
      } catch (e) { this.events.onError?.(`세션 상태 저장 실패: ${String(e)}`) }
      this.checkSubmits()
      this.checkClaudeTurns()
      void this.bindCodex().catch((e: unknown) => this.events.onError?.(`세션 ID 연결 실패: ${String(e)}`))
      void this.readCaptures().catch((e: unknown) => this.events.onError?.(`자동화 응답 확인 실패: ${String(e)}`))
    }, 500)
    this.monitor.unref()
  }

  async restore(settings: ProjectSettings): Promise<void> {
    this.restoring = true
    try {
      let raw: string
      try { raw = await fs.readFile(this.file, 'utf8') }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
      if (this.stopped) return
      // 강제 종료로 NUL이나 공백만 남은 파일은 되살릴 내용이 없다. 터미널 전체를 막지 않고 원본을 옆에 보관한 채 빈 작업 공간으로 시작한다.
      if (/^[\0\s]*$/.test(raw)) {
        const kept = `${this.file}.corrupt-${Date.now()}`
        await fs.rename(this.file, kept)
        this.events.onError?.(`터미널 저장 파일이 비어 있어 탭을 복원하지 못했습니다. 원본은 ${path.basename(kept)}에 보관했습니다`)
        return
      }
      const saved = JSON.parse(raw) as { tabs?: SavedTab[]; active?: string; groups?: TerminalGroup[]; activeGroup?: string }
      if (!Array.isArray(saved.tabs)) throw new Error('터미널 저장 파일을 읽을 수 없습니다')
      // 그룹이 없는 구버전 저장 파일은 모든 탭을 미분류로 복원한다.
      if (saved.groups !== undefined) {
        if (!Array.isArray(saved.groups) || saved.groups.some((g) => !g || !/^group-[a-f0-9-]{36}$/.test(g.id) || typeof g.title !== 'string' || !g.title.trim() || g.title.length > 100) || new Set(saved.groups.map((g) => g.id)).size !== saved.groups.length) throw new Error('터미널 그룹 저장 정보가 올바르지 않습니다')
        this.groups = saved.groups.map((g) => ({ id: g.id, title: g.title.trim() }))
      }
      for (const tab of saved.tabs) {
        if (!/^term-[a-f0-9-]{36}$/.test(tab.id) || !['shell', 'claude', 'codex'].includes(tab.kind) || typeof tab.title !== 'string') throw new Error('터미널 저장 정보가 올바르지 않습니다')
        if (tab.sessionId) validateSessionId(tab.sessionId)
        this.tabs.set(tab.id, { ...tab, activity: tab.activity === 'completed' ? 'completed' : 'idle', activityRevision: Number.isSafeInteger(tab.activityRevision) && tab.activityRevision! >= 0 ? tab.activityRevision : 0, groupId: this.groups.some((g) => g.id === tab.groupId) ? tab.groupId : undefined, output: typeof tab.output === 'string' ? tab.output.slice(-200000) : '' })
      }
      this.activeGroup = saved.activeGroup === 'ungrouped' || this.groups.some((g) => g.id === saved.activeGroup) ? saved.activeGroup! : 'all'
      this.active = this.tabs.has(saved.active ?? '') ? saved.active! : [...this.tabs.keys()].at(-1) ?? null
      this.reconcileActive()
      for (const tab of this.tabs.values()) this.syncLaunch(tab)
      await this.bindCodex()
      // 하나씩 복원하며 이벤트 루프를 돌려 프로젝트 화면과 닫기 요청이 응답하게 한다.
      const ordered = [...this.tabs.values()].sort((a, b) => Number(b.id === this.active) - Number(a.id === this.active))
      for (const tab of ordered) {
        await new Promise<void>((resolve) => setImmediate(resolve))
        if (this.stopped) return
        if (tab.exited !== undefined) continue
        this.restoreLaunches.set(tab.id, readCliLaunch(this.integrationDir(tab.id)))
        try { this.launch(tab, settings, true) } catch (e) {
          tab.exited = -1
          tab.output += `\r\n[세션 복원 실패: ${e instanceof Error ? e.message : String(e)}]\r\n`
        }
      }
    } finally { this.restoring = false; this.restoreLaunches.clear() }
    this.save()
  }

  /** 작업 그래프에서 지정한 세션이 이미 실행 중이면 그 탭을 그대로 쓴다. */
  async open(kind: TerminalKind, settings: ProjectSettings, options: AgentOptions & AccountOptions & { title?: string; resume?: string } = {}): Promise<TerminalSnapshot & { reused: boolean }> {
    if (options.resume && kind !== 'shell') {
      validateSessionId(options.resume)
      for (const tab of this.tabs.values()) this.syncLaunch(tab)
      if (kind === 'codex') await this.bindCodex(true)
    }
    if (this.stopped) throw new Error('터미널 작업 공간이 닫혔습니다')
    // 조회와 생성 사이에 기다리지 않아 동시에 같은 세션을 열어도 탭은 하나만 생긴다.
    const existing = options.resume && kind !== 'shell'
      ? [...this.tabs.values()].find((tab) => tab.kind === kind && (this.info(tab).accountId ?? defaultAccountId(kind)) === (options.accountId ?? defaultAccountId(kind)) && tab.sessionId === options.resume && (!tab.codexPrefix || tab.sessionId?.startsWith(tab.codexPrefix)) && this.manager.has(tab.id))
      : undefined
    return existing
      ? { ...this.snapshot(existing), reused: true }
      : { ...this.create(kind, settings, undefined, undefined, options), reused: false }
  }

  /** 새 탭을 연다. resume을 주면 로컬에 저장된 그 대화를 이어서 연다. */
  create(kind: TerminalKind, settings: ProjectSettings, cols = 100, rows = 30, options: AgentOptions & AccountOptions & { title?: string; resume?: string; tabId?: string } = {}): TerminalSnapshot {
    if (this.stopped) throw new Error('터미널 작업 공간이 닫혔습니다')
    if (!['shell', 'claude', 'codex'].includes(kind)) throw new Error('지원하지 않는 터미널 종류입니다')
    if (options.resume) validateSessionId(options.resume)
    const model = kind !== 'shell' ? options.model?.trim() || undefined : undefined
    if (model && modelProblem(model)) throw new Error(modelProblem(model))
    const effort = kind !== 'shell' ? options.effort : undefined
    if (kind !== 'shell' && effortProblem(kind, effort)) throw new Error(effortProblem(kind, effort))
    const resume = kind === 'shell' ? undefined : options.resume
    const id = options.tabId ?? `term-${randomUUID()}`
    if (this.tabs.has(id)) throw new Error('이미 존재하는 터미널 ID입니다')
    const tab: SavedTab = { id, kind, title: options.title ?? { shell: '터미널', claude: 'Claude Code', codex: 'Codex' }[kind], cols, rows, output: '', createdAt: Date.now(), ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(resume ? { sessionId: resume } : kind === 'claude' ? { sessionId: randomUUID() } : {}), ...(this.groups.some((g) => g.id === this.activeGroup) ? { groupId: this.activeGroup } : {}) }
    if (kind !== 'shell') { tab.accountId = options.accountId; tab.accountHome = options.accountHome }
    this.tabs.set(tab.id, tab)
    try { this.launch(tab, settings, !!resume) } catch (e) { this.tabs.delete(tab.id); throw e }
    this.active = tab.id
    this.save()
    return this.snapshot(tab)
  }

  private launch(tab: SavedTab, settings: ProjectSettings, restoring: boolean, sequence = 0): void {
    // A restart has retired the old generation. Its logical MCP completion
    // cannot suppress ordinary CLI hooks in the replacement generation.
    this.clearMcpPhysicalPending(tab.id)
    if (this.stopped || this.tabs.get(tab.id) !== tab) throw new Error('터미널이 닫혔습니다')
    this.codexFiles.delete(tab.id)
    this.captures.delete(tab.id)
    this.pendingSubmits.delete(tab.id)
    this.lastDataAt.delete(tab.id)
    this.claudeIdleAt.delete(tab.id)
    this.waiting.delete(tab.id)
    this.codexStatusTabs.delete(tab.id)
    this.shellPastes.delete(tab.id)
    this.commands.delete(tab.id)
    this.titleBuffers.delete(tab.id)
    const cwd = tab.launch?.cwd ?? this.ctx.projectDir
    const home = tab.accountHome || tab.launch?.home || (tab.kind === 'codex' ? process.env.CODEX_HOME : process.env.CLAUDE_CONFIG_DIR) || path.join(os.homedir(), tab.kind === 'codex' ? '.codex' : '.claude')
    const integration = prepareTerminalIntegration(this.integrationDir(tab.id), tab.kind, cwd, process.platform, this.accounts.quotaDir ? { home, dir: this.accounts.quotaDir } : undefined)
    let resume = restoring ? tab.sessionId : undefined
    if (tab.kind === 'claude' && resume) {
      const configDir = home
      if (!existsSync(path.join(configDir, 'projects', encodeClaudeProjectDir(cwd), `${resume}.jsonl`))) resume = undefined
    }
    let command = tab.kind === 'claude' && !resume
      ? `${terminalCommand('claude', settings)} --session-id ${tab.sessionId}`
      : terminalCommand(tab.kind, settings, resume)
    if (command && tab.model) {
      if (modelProblem(tab.model)) throw new Error(modelProblem(tab.model))
      command = withTerminalModel(command, tab.model)
    }
    if (command && tab.kind !== 'shell' && tab.effort) {
      if (effortProblem(tab.kind, tab.effort)) throw new Error(effortProblem(tab.kind, tab.effort))
      command = withTerminalEffort(command, tab.kind, tab.effort)
    }
    if (command && tab.launch) command += resumeOptions(tab.launch.args, command).map((arg) => ` ${shellQuote(arg)}`).join('')
    // 공유 데몬의 환경·저장 위치가 다른 탭에 섞이지 않도록 각 TUI를 독립 실행한다.
    if (tab.kind === 'codex' && command && !/(^|\s)--no-daemon(?:\s|$)/.test(command)) command += ' --no-daemon'
    // 시작 업데이트 안내 창은 자동화 입력을 가로채 업데이트를 실행시킬 수 있어 Orbit이 띄우는 Codex에서는 끈다.
    if (tab.kind === 'codex' && command) command += ` -c ${shellQuote("tui.terminal_title=['session-id','status']")} -c check_for_update_on_startup=false -c ${shellQuote(integration.codexNotify)} -c ${shellQuote(integration.codexMcp)}`
    // 그래프의 출력 구조는 orbit MCP 서버의 submit_output 도구로 받는다
    if (tab.kind === 'claude' && command) command += ` --settings ${shellQuote(integration.claudeSettings)} --mcp-config ${shellQuote(integration.claudeMcp)}`
    // 새 셸의 준비 상태가 기존 launch 인자를 지우지 않도록 시작 이벤트 전에는 비교만 한다.
    const previousLaunch = tab.launch
    tab.launch = readCliLaunch(this.integrationDir(tab.id))
    if (tab.launch && previousLaunch) tab.launch = { ...tab.launch, args: previousLaunch.args, home: previousLaunch.home }
    // macOS의 아직 시작 중인 PTY는 긴 입력을 canonical line limit에서 자른다.
    // 같은 대화형 셸에서 실행하되 입력 줄은 짧게 유지한다.
    let launchScript: string | undefined
    if (command && process.platform !== 'win32') {
      launchScript = path.join(this.integrationDir(tab.id), 'launch.sh')
      writeFileSync(launchScript, `${command}\n`, { mode: 0o600 })
      chmodSync(launchScript, 0o600)
      command = `${path.basename(process.env.SHELL ?? '') === 'fish' ? 'source' : '.'} "$ORBIT_AGENT_LAUNCH"`
    }
    this.manager.create(tab.kind, cwd, tab.cols, tab.rows, settings, tab.sessionId, tab.title, {
      id: tab.id, command: command ?? undefined, output: tab.output, sequence, init: integration.init, signals: tab.kind !== 'shell' && !!command,
      unsetEnv: tab.accountId && !tab.accountId.startsWith('default-') ? ACCOUNT_CREDENTIAL_ENV : undefined,
      env: { ...integration.env, ...(launchScript ? { ORBIT_AGENT_LAUNCH: launchScript } : {}), CODEX_INTERNAL_ORIGINATOR_OVERRIDE: `orbit-${tab.id}`, ...(tab.kind !== 'shell' && (tab.accountHome || tab.launch?.home) ? { [tab.kind === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR']: home } : {}) }
    })
  }

  private integrationDir(id: string): string { return path.join(`${this.file}.sessions`, id) }

  syncMessageRun(runId: string, scope: MessageScope): void { writeMessageScope(messageRoot(this.file, runId), scope) }
  messageLog(runId: string) { return readMessageLog(messageRoot(this.file, runId)) }

  beginOutputCapture(id: string, prompt: string, schema?: string, messages?: MessageBinding): string {
    if (!this.manager.has(id)) throw new Error('터미널이 닫혔습니다')
    const tab = this.tabs.get(id)!
    this.syncLaunch(tab)
    const sessionId = !tab.codexPrefix || tab.sessionId?.startsWith(tab.codexPrefix) ? tab.sessionId : undefined
    const since = Date.now(), tagged = beginOutputCapture(this.integrationDir(id), prompt, sessionId, tab.codexPrefix, schema, messages && { root: messageRoot(this.file, messages.runId), nodeId: messages.nodeId })
    this.claudeIdleAt.delete(id)
    const file = this.codexFiles.get(id)
    let reader: CodexCaptureReader | undefined
    if (file && file.id === sessionId) {
      try { reader = new CodexCaptureReader(file.file, since, statSync(file.file).size) } catch { /* 다음 세션 조회에서 다시 연결한다. */ }
    }
    this.captures.set(id, { since, requestId: /<!-- orbit-request:([\w-]+) -->$/.exec(tagged)![1], promptHash: capturePromptHash(prompt), reader })
    return tagged
  }
  readAgentOutput(id: string): string | undefined { return readAgentOutput(this.integrationDir(id)) }
  captureRequestId(id: string): string | undefined { return this.captures.get(id)?.requestId }
  endOutputCapture(id: string): void { this.captures.delete(id); this.pendingSubmits.delete(id); endOutputCapture(this.integrationDir(id)) }
  private clearMcpPhysicalPending(id: string): void {
    const requestId = this.mcpPhysicalPending.get(id)
    if (!requestId) return
    this.mcpPhysicalPending.delete(id)
    clearMcpPhysicalPending(this.integrationDir(id), requestId)
  }

  private acceptSubmit(id: string): void { this.pendingSubmits.delete(id) }

  /**
   * Claude가 이번 요청을 받은 뒤 제목이 턴 끝(✳)으로 바뀌었는데 Stop 훅 결과가 오지 않으면(claude-code#29881)
   * 대화 기록의 마지막 답으로 마감한다. 승인·선택을 기다리는 중이면 턴이 끝난 게 아니므로 기다린다.
   * 정상이라면 Stop 훅이 1~3초 안에 오므로 여유를 둔다.
   */
  private checkClaudeTurns(now = Date.now()): void {
    for (const [id, at] of this.claudeIdleAt) {
      if (now - at < CLAUDE_STOP_GRACE_MS) continue
      const tab = this.tabs.get(id)
      if (!tab || tab.kind !== 'claude' || !this.captures.has(id) || this.waiting.has(id)) continue
      this.claudeIdleAt.delete(id)
      const dir = this.integrationDir(id), session = submittedClaudeSession(dir)
      if (!session || this.readAgentOutput(id) !== undefined) continue
      const home = tab.launch?.home || tab.accountHome || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')
      recoverClaudeTurn(dir, path.join(home, 'projects', encodeClaudeProjectDir(tab.launch?.cwd ?? this.ctx.projectDir), `${session}.jsonl`))
    }
  }

  private waiting = new Set<string>()
  private setWaiting(id: string, waiting: boolean): void {
    if (this.waiting.has(id) === waiting) return
    if (waiting) this.waiting.add(id)
    else this.waiting.delete(id)
    this.events.onAgentWaiting?.(id, waiting)
  }

  /**
   * 붙여 넣은 프롬프트의 Enter가 입력창에 먹히지 않으면(긴 붙여넣기 처리 중 등) 응답이 영영 오지 않는다.
   * 에이전트가 작업을 시작했다는 신호가 없으면 Enter만 다시 보낸다. 이미 받은 뒤라면 빈 입력이라 아무 일도 없다.
   * 끝내 시작하지 않으면 무한히 기다리지 않고 실패로 알린다.
   * 수백 KB 프롬프트는 CLI가 붙여넣기를 처리하는 데만 1~2분이 걸린다(실제 320KB가 약 2분).
   * 그래서 화면이 아직 바뀌는 동안에는 Enter를 다시 보내지도, 실패로 닫지도 않고,
   * 실패까지 기다리는 시간도 프롬프트 길이에 맞춰 늘린다.
   */
  private checkSubmits(now = Date.now()): void {
    for (const [id, pending] of this.pendingSubmits) {
      const tab = this.tabs.get(id)
      if (!tab || !this.manager.has(id) || tab.kind === 'shell') { this.pendingSubmits.delete(id); continue }
      const elapsed = now - pending.at
      const quiet = now - Math.max(pending.at, this.lastDataAt.get(id) ?? 0)
      if (quiet < SUBMIT_QUIET_MS) continue
      if (pending.tries < SUBMIT_RETRIES && elapsed > SUBMIT_CHECK_MS * (pending.tries + 1)) {
        pending.tries++
        this.manager.write(id, tab.kind === 'codex' ? '\x05\r' : '\r')
      } else if (pending.tries >= SUBMIT_RETRIES && elapsed > submitDeadline(pending.size) && quiet >= SUBMIT_FAIL_QUIET_MS) {
        this.pendingSubmits.delete(id)
        this.events.onAgentError?.(id, '프롬프트를 보냈지만 에이전트가 작업을 시작하지 않았습니다. 터미널 입력창에 글이 남아 있거나 안내 화면이 떠 있는지 확인하세요')
      }
    }
  }

  private async readCaptures(): Promise<void> {
    if (this.readingCaptures || this.stopped) return
    this.readingCaptures = true
    try {
      for (const [id, capture] of this.captures) {
        const tab = this.tabs.get(id), session = this.codexFiles.get(id)
        if (!tab || tab.kind !== 'codex' || !session) continue
        capture.reader ??= new CodexCaptureReader(session.file, capture.since)
        const events = await capture.reader.read()
        for (const event of events) {
          if (this.stopped || this.captures.get(id) !== capture) break
          if (event.promptHash !== capture.promptHash || (event.requestId && event.requestId !== capture.requestId)) continue
          this.acceptSubmit(id)
          if (event.activity === 'working') { this.setActivity(tab, 'working'); continue }
          if (!captureCodexResult(this.integrationDir(id), session.id, event.promptHash, event.at, { output: event.output, error: event.error }, event.requestId)) continue
          if (event.activity === 'idle') this.setActivity(tab, 'idle')
          else this.finishActivity(tab)
          if (event.error) this.events.onAgentError?.(id, event.error)
          else this.events.onAgentDone?.(id)
        }
      }
    } finally { this.readingCaptures = false }
  }

  private syncLaunch(tab: SavedTab): void {
    if (tab.exited !== undefined) return
    const launch = readCliLaunch(this.integrationDir(tab.id))
    if (!launch || JSON.stringify(tab.launch) === JSON.stringify(launch)) return
    const replaced = launch.running && launch.runId !== tab.launch?.runId && this.captures.has(tab.id)
    if (launch.running && launch.runId !== tab.launch?.runId) {
      // 셸에서 CLI를 켠 명령과, CLI에 실제 작업을 요청한 상태를 구분한다.
      if (tab.activity === 'working') this.setActivity(tab, 'idle')
      delete tab.sessionId
      delete tab.codexPrefix
      this.titleBuffers.delete(tab.id)
      this.codexStatusTabs.delete(tab.id)
    }
    if (!launch.running) {
      if (tab.activity === 'working') this.setActivity(tab, 'idle')
      tab.kind = 'shell'
      delete tab.sessionId
      delete tab.codexPrefix
      delete tab.model
      delete tab.effort
    } else {
      if (tab.kind !== launch.kind) { delete tab.model; delete tab.effort }
      tab.kind = launch.kind
      if (launch.sessionId) { validateSessionId(launch.sessionId); tab.sessionId = launch.sessionId }
    }
    tab.launch = launch
    this.save()
    this.events.onChange?.(this.info(tab))
    if (!launch.running || replaced) this.events.onAgentError?.(tab.id, replaced ? '터미널의 에이전트 세션이 변경되었습니다' : '에이전트가 종료되었습니다')
  }

  private bindCodex(force = false): Promise<void> {
    if (this.binding) return this.binding.then(() => force ? this.bindCodex(true) : undefined)
    if (this.stopped || (!force && Date.now() < this.nextBind)) return Promise.resolve()
    const codexTabs = [...this.tabs.values()].filter((tab) => tab.kind === 'codex' && tab.exited === undefined)
    if (!codexTabs.length) return Promise.resolve()
    this.nextBind = Date.now() + 5000
    this.binding = (async () => {
      for (const tab of codexTabs) {
        const prefix = tab.codexPrefix
        if (tab.sessionId && (!prefix || tab.sessionId.startsWith(prefix)) && this.codexFiles.get(tab.id)?.id === tab.sessionId) continue
        const session = await findCodexSessionFile(tab.launch?.cwd ?? this.ctx.projectDir, tab.id, tab.launch?.home ?? tab.accountHome, tab.createdAt, prefix ?? tab.sessionId)
        const id = session?.id
        if (session && prefix === tab.codexPrefix && !this.stopped && this.tabs.has(tab.id)) this.codexFiles.set(tab.id, session)
        if (id && id !== tab.sessionId && prefix === tab.codexPrefix && !this.stopped && this.tabs.has(tab.id)) {
          tab.sessionId = id; this.save(); this.events.onChange?.(this.info(tab))
        }
      }
    })().finally(() => { this.binding = null })
    return this.binding
  }

  private snapshot(tab: SavedTab): TerminalSnapshot {
    const live = this.manager.snapshot(tab.id)
    const home = tab.launch?.home || tab.accountHome || (tab.kind === 'codex' ? process.env.CODEX_HOME : process.env.CLAUDE_CONFIG_DIR) || path.join(os.homedir(), tab.kind === 'codex' ? '.codex' : '.claude')
    const accountId = tab.kind !== 'shell' ? this.accounts.identify?.(tab.kind, home) ?? tab.accountId : undefined
    return { id: tab.id, kind: tab.kind, title: tab.title, ...(accountId ? { accountId } : {}), ...(tab.model ? { model: tab.model } : {}), ...(tab.effort ? { effort: tab.effort } : {}), activity: tab.activity ?? 'idle', activityRevision: tab.activityRevision ?? 0, pid: live?.pid ?? 0, sessionId: tab.sessionId, groupId: tab.groupId, output: live?.output ?? tab.output, sequence: live?.sequence ?? 0, ...(tab.exited === undefined ? {} : { exited: tab.exited }) }
  }

  private info(tab: SavedTab): TerminalInfo {
    const { output, sequence, ...info } = this.snapshot(tab)
    return info
  }

  private setActivity(tab: SavedTab, activity: TerminalActivity): void {
    if (this.stopped || (tab.activity ?? 'idle') === activity) return
    tab.activity = activity
    tab.activityRevision = (tab.activityRevision ?? 0) + 1
    this.save()
    this.events.onChange?.(this.info(tab))
  }

  private finishActivity(tab: SavedTab): void {
    this.acceptSubmit(tab.id)
    this.setWaiting(tab.id, false)
    if (tab.activity === 'working') this.setActivity(tab, 'completed')
  }

  markDone(id: string): void {
    const tab = this.tabs.get(id)
    if (tab) this.finishActivity(tab)
  }

  /** 화면이 실제로 표시한 완료만 확인한다. 늦은 확인 요청이 다음 작업을 지우지 않는다. */
  acknowledge(id: string, revision: number): void {
    const tab = this.tabs.get(id)
    if (tab?.activity === 'completed' && tab.activityRevision === revision) this.setActivity(tab, 'idle')
  }

  /** 그룹 전환에는 탭 정보만 보낸다. 터미널 출력은 다시 전송하거나 재생하지 않는다. */
  layout(): TerminalLayout {
    return {
      tabs: [...this.tabs.values()].map((tab) => this.info(tab)),
      groups: this.groups.map((g) => ({ ...g })), active: this.active, activeGroup: this.activeGroup
    }
  }

  state(): TerminalState { return { ...this.layout(), tabs: [...this.tabs.values()].map((tab) => this.snapshot(tab)) } }

  /** Read the current CLI launch identity without changing the tab or restoring dormant sessions. */
  activeAccountSource(provider: AgentProvider, targetId: string): ActiveAccountSource | null {
    const tab = this.active ? this.tabs.get(this.active) : undefined
    if (!tab || tab.exited !== undefined) return null
    const launch = readCliLaunch(this.integrationDir(tab.id))
    if (launch?.running === false) return null
    const kind = launch?.running ? launch.kind : tab.kind
    if (kind !== provider) return null
    const home = launch?.running ? launch.home : tab.launch?.home ?? tab.accountHome
    const accountId = home && this.accounts.identify ? this.accounts.identify(provider, home) : tab.kind === provider ? this.info(tab).accountId ?? defaultAccountId(provider) : defaultAccountId(provider)
    const pid = this.manager.snapshot(tab.id)?.pid ?? 0
    if (!pid || accountId === targetId) return null
    const launchSequence = launch?.launchSequence ?? (launch?.runId && launch.runId !== launch.generation ? 1 : 0)
    return { id: tab.id, kind: provider, title: tab.kind === provider ? tab.title : AGENT_LABELS[provider], accountId, pid, launchSequence }
  }

  private inActiveGroup(tab: SavedTab): boolean {
    return this.activeGroup === 'all' || (this.activeGroup === 'ungrouped' ? !tab.groupId : tab.groupId === this.activeGroup)
  }

  private reconcileActive(): void {
    const visible = [...this.tabs.values()].filter((tab) => this.inActiveGroup(tab))
    if (!visible.some((tab) => tab.id === this.active)) this.active = visible.at(-1)?.id ?? null
  }

  selectGroup(id: string): TerminalLayout {
    if (id !== 'all' && id !== 'ungrouped' && !this.groups.some((g) => g.id === id)) throw new Error('터미널 그룹을 찾을 수 없습니다')
    this.activeGroup = id
    this.reconcileActive()
    this.save()
    return this.layout()
  }

  private groupTitle(title: string, except?: string): string {
    const trimmed = title.trim()
    if (!trimmed || trimmed.length > 100) throw new Error('그룹 이름은 1~100자로 입력해 주세요')
    if (['전체', '미분류'].includes(trimmed) || this.groups.some((g) => g.id !== except && g.title.toLocaleLowerCase() === trimmed.toLocaleLowerCase())) throw new Error('이미 사용 중인 그룹 이름입니다')
    return trimmed
  }

  createGroup(title: string): TerminalLayout {
    const group = { id: `group-${randomUUID()}`, title: this.groupTitle(title) }
    this.groups.push(group)
    return this.selectGroup(group.id)
  }

  renameGroup(id: string, title: string): TerminalLayout {
    const group = this.groups.find((g) => g.id === id)
    if (!group) throw new Error('터미널 그룹을 찾을 수 없습니다')
    group.title = this.groupTitle(title, id)
    this.save()
    return this.layout()
  }

  deleteGroup(id: string): TerminalLayout {
    if (!this.groups.some((g) => g.id === id)) throw new Error('터미널 그룹을 찾을 수 없습니다')
    this.groups = this.groups.filter((g) => g.id !== id)
    for (const tab of this.tabs.values()) if (tab.groupId === id) delete tab.groupId
    if (this.activeGroup === id) this.activeGroup = 'ungrouped'
    this.reconcileActive()
    this.save()
    return this.layout()
  }

  moveToGroup(id: string, groupId: string | null): TerminalLayout {
    const tab = this.tabs.get(id)
    if (!tab) throw new Error('터미널을 찾을 수 없습니다')
    if (groupId !== null && !this.groups.some((g) => g.id === groupId)) throw new Error('터미널 그룹을 찾을 수 없습니다')
    tab.groupId = groupId ?? undefined
    this.reconcileActive()
    this.save()
    return this.layout()
  }

  /** 표시 순서만 바꾼다. 탭의 그룹·활성 상태와 실행 중인 프로세스는 유지한다. */
  reorderTab(id: string, targetId: string, position: TerminalOrderPosition): TerminalLayout {
    const ordered = reorder([...this.tabs.values()], id, targetId, position)
    this.tabs = new Map(ordered.map((tab) => [tab.id, tab]))
    this.save()
    return this.layout()
  }

  reorderGroup(id: string, targetId: string, position: TerminalOrderPosition): TerminalLayout {
    this.groups = reorder(this.groups, id, targetId, position)
    this.save()
    return this.layout()
  }

  async restart(id: string, settings: ProjectSettings): Promise<TerminalSnapshot> {
    const tab = this.tabs.get(id)
    if (!tab || this.stopped) throw new Error('터미널이 닫혔습니다')
    const release = this.beginTransition(id)
    try {
      await this.bindCodex()
      if (this.stopped || this.tabs.get(id) !== tab) throw new Error('터미널이 닫혔습니다')
      const generation = freezeTerminalIntegration(this.integrationDir(id))
      await this.trackTeardown(Promise.allSettled([this.manager.kill(id), awaitTerminalHelpers(this.integrationDir(id), generation)]).then((results) => {
        const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
        if (failure) throw failure.reason
      }))
      if (this.stopped || this.tabs.get(id) !== tab) throw new Error('터미널이 닫혔습니다')
      if (tab.activity === 'working') this.setActivity(tab, 'idle')
      delete tab.exited
      this.launch(tab, settings, true)
      this.activate(id)
      return this.snapshot(tab)
    } finally { release() }
  }

  private beginTransition(id: string): () => void {
    if (this.transitions.has(id)) throw new Error('터미널을 전환하는 중입니다')
    this.transitions.add(id)
    return () => { this.transitions.delete(id) }
  }

  private trackTeardown(work: Promise<void>): Promise<void> {
    this.teardowns.add(work)
    void work.then(() => { this.teardowns.delete(work) }, (error: unknown) => { this.teardowns.delete(work); this.teardownFailures.push(error) })
    return work
  }

  /** 전역 CLI 설정을 바꾸지 않고 같은 탭·대화를 지정한 모델로 재개한다. */
  async setModel(id: string, model: string, settings: ProjectSettings): Promise<void> {
    if (modelProblem(model) || !model) throw new Error(modelProblem(model) ?? '모델을 입력하세요')
    await this.setAgentOptions(id, { model }, settings)
  }

  /** 생략한 값은 유지한다. 같은 탭에서 모델과 effort를 한 번에 적용하고 대화·출력을 보존한다. */
  async setAgentOptions(id: string, options: AgentOptions, settings: ProjectSettings): Promise<void> {
    const tab = this.tabs.get(id)
    if (!tab || this.stopped) throw new Error('터미널이 닫혔습니다')
    const release = this.beginTransition(id)
    try {
    this.syncLaunch(tab)
    if (tab.kind === 'shell') throw new Error('Claude Code·Codex 터미널에서 모델을 지정할 수 있습니다')
    const kind = tab.kind
    const model = 'model' in options ? options.model?.trim() || undefined : tab.model
    const effort = 'effort' in options ? options.effort || undefined : tab.effort
    if (model && modelProblem(model)) throw new Error(modelProblem(model))
    if (effortProblem(tab.kind, effort)) throw new Error(effortProblem(tab.kind, effort))
    if (tab.model === model && tab.effort === effort) return
    if (tab.activity === 'working') throw new Error('작업 중인 터미널의 모델은 바꿀 수 없습니다')
    const supported = model && (await agentModels(tab.kind)).find((m) => m.id === model)?.efforts
    if (effort && supported && !supported.includes(effort)) throw new Error(`${model}: ${effort} Effort를 지원하지 않습니다`)
    if (this.stopped || this.tabs.get(id) !== tab) throw new Error('터미널이 닫혔습니다')
    if (tab.exited !== undefined) {
      tab.model = model; tab.effort = effort
      this.save(); this.events.onChange?.(this.info(tab)); return
    }
    if (tab.kind === 'codex') await this.bindCodex(true)
    if (this.stopped || !this.manager.has(id) || this.tabs.get(id) !== tab) throw new Error('터미널이 닫혔습니다')
    if (this.get(id)?.activity === 'working') throw new Error('작업 중인 터미널의 모델은 바꿀 수 없습니다')
    if ((!tab.sessionId && (tab.activityRevision ?? 0) > 0) || (tab.codexPrefix && !tab.sessionId?.startsWith(tab.codexPrefix))) throw new Error('대화 ID를 확인한 뒤 모델을 바꿀 수 있습니다. 터미널 준비가 끝난 뒤 다시 실행하세요')
    if (tab.kind === 'claude') {
      const home = tab.launch?.home || tab.accountHome || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')
      const transcript = path.join(home, 'projects', encodeClaudeProjectDir(tab.launch?.cwd ?? this.ctx.projectDir), `${tab.sessionId}.jsonl`)
      if (!existsSync(transcript) && (tab.activityRevision ?? 0) > 0) throw new Error('기존 대화가 아직 저장되지 않았습니다. 대화가 저장된 뒤 모델을 바꿔 주세요')
    }
    terminalCommand(tab.kind, settings, tab.sessionId) // 재개 명령이 잘못됐으면 기존 프로세스를 유지한다.
    const sequence = this.manager.snapshot(id)?.sequence ?? 0
    const generation = freezeTerminalIntegration(this.integrationDir(id))
    await this.trackTeardown(Promise.allSettled([this.manager.kill(id), awaitTerminalHelpers(this.integrationDir(id), generation)]).then((results) => {
      const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
      if (failure) throw failure.reason
    }))
    if (this.stopped || this.tabs.get(id) !== tab) throw new Error('터미널이 닫혔습니다')
    tab.model = model
    tab.effort = effort
    try { this.launch(tab, settings, true, sequence) }
    catch (error) { tab.exited = -1; this.save(); this.events.onChange?.(this.info(tab)); throw error }
    this.save()
    this.events.onChange?.(this.info(tab))
    await this.whenReady(id)
    if (this.get(id)?.kind !== kind) throw new Error('에이전트가 종료되었습니다. 모델·Effort와 CLI 실행 설정을 확인하세요')
    } finally { release() }
  }

  write(id: string, data: string): void {
    const tab = this.tabs.get(id)
    if (tab && this.manager.has(id)) {
      if (data.includes('\x1b[200~')) this.shellPastes.add(id)
      if (tab.kind === 'shell' && !this.shellPastes.has(id) && data.endsWith('\r') && !data.endsWith('\x1b\r')) this.setActivity(tab, 'working')
      if (data.includes('\x1b[201~')) this.shellPastes.delete(id)
      if (data === '\x03' && tab.activity === 'working') {
        this.commands.delete(id)
        this.events.onAgentError?.(id, '터미널에서 작업이 취소되었습니다')
        // 에이전트의 실제 Ready/실패 신호가 오기 전에는 다른 자동화가 입력하지 않는다.
        if (tab.kind === 'shell') this.setActivity(tab, 'idle')
      }
    }
    this.manager.write(id, data)
  }
  /** IN-F11: 작업 그래프가 터미널에 프롬프트·명령을 보낸다 */
  has(id: string): boolean { return this.manager.has(id) }
  get(id: string): TerminalInfo | undefined {
    const tab = this.tabs.get(id)
    if (!tab || !this.manager.has(id)) return undefined
    this.syncLaunch(tab)
    return this.info(tab)
  }
  whenReady(id: string, onChoice?: () => void): Promise<void> { return this.manager.whenReady(id, undefined, undefined, onChoice) }
  submit(id: string, text: string): void {
    const tab = this.tabs.get(id)
    this.manager.submit(id, text, tab?.kind)
    if (tab && tab.kind !== 'shell') this.pendingSubmits.set(id, { at: Date.now(), tries: 0, size: text.length })
    // 보내기 전의 턴 끝 제목(시작 화면 등)으로 이번 요청을 마감하지 않는다. 일을 시작한 뒤 다시 ✳가 와야 한다.
    this.claudeIdleAt.delete(id)
    if (tab) this.setActivity(tab, 'working')
  }
  runCommand(id: string, command: string): void {
    this.commands.add(id)
    try { this.manager.runCommand(id, command) }
    catch (error) { this.commands.delete(id); throw error }
    const tab = this.tabs.get(id)
    if (tab) this.setActivity(tab, 'working')
  }
  resize(id: string, cols: number, rows: number): void {
    this.manager.resize(id, cols, rows)
    const tab = this.tabs.get(id)
    if (tab && cols > 0 && rows > 0) { tab.cols = cols; tab.rows = rows }
  }
  activate(id: string): void {
    const tab = this.tabs.get(id)
    if (!tab) return
    if (!this.inActiveGroup(tab)) this.activeGroup = tab.groupId ?? 'ungrouped'
    this.active = id
    this.save()
  }
  rename(id: string, title: string): TerminalSnapshot {
    const tab = this.tabs.get(id)
    if (!tab) throw new Error('터미널을 찾을 수 없습니다')
    if (!title.trim() || title.trim().length > 100) throw new Error('터미널 이름은 1~100자로 입력해 주세요')
    tab.title = title.trim()
    this.save()
    return this.snapshot(tab)
  }
  async kill(id: string, includeTentative = false): Promise<void> {
    if (!/^term-[a-f0-9-]{36}$/.test(id)) throw new Error('터미널 ID가 올바르지 않습니다')
    if (this.stopped) return this.suspendPromise ?? Promise.resolve()
    let generation: string | undefined
    const failures: unknown[] = []
    const details: string[] = []
    const failed = (stage: string, error: unknown) => { failures.push(error); details.push(`${stage}: ${closeFailure(error)}`) }
    if (this.tabs.has(id) || includeTentative) {
      try { generation = freezeTerminalIntegration(this.integrationDir(id)) }
      catch (error) { failed('상태 동결', error) }
    }
    this.clearMcpPhysicalPending(id)
    this.codexFiles.delete(id)
    this.captures.delete(id)
    this.tabs.delete(id)
    this.titleBuffers.delete(id)
    this.codexStatusTabs.delete(id)
    this.shellPastes.delete(id)
    this.commands.delete(id)
    const closing = this.manager.kill(id)
    this.reconcileActive()
    try { this.save() } catch (error) { failed('탭 저장', error) }
    await this.trackTeardown(Promise.allSettled([closing, awaitTerminalHelpers(this.integrationDir(id), generation)]).then((results) => {
      if (results[0].status === 'rejected') failed('PTY 종료', results[0].reason)
      if (results[1].status === 'rejected') failed('MCP 도우미 종료', results[1].reason)
      if (failures.length) throw closeError(failures, details)
    }))
  }
  suspend(persist = true): Promise<void> {
    if (this.suspendPromise) return this.suspendPromise
    this.stopped = true
    this.suspendPromise = this.finishSuspend(persist)
    return this.suspendPromise
  }
  private async finishSuspend(persist: boolean): Promise<void> {
    clearInterval(this.monitor)
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    const helpers: Promise<void>[] = []
    const failures: unknown[] = []
    for (const tab of this.tabs.values()) {
      const dir = this.integrationDir(tab.id)
      if (persist && !this.restoring) {
        try { this.syncLaunch(tab) } catch (error) { failures.push(error) }
      }
      let generation: string | undefined
      try { generation = freezeTerminalIntegration(dir) } catch (error) { failures.push(error) }
      helpers.push(awaitTerminalHelpers(dir, generation))
    }
    if (persist) {
      if (this.restoring) {
        // 중단된 재접속의 새 generation/종료 훅이 원래 CLI 세션을 셸로 바꾸지 않게 한다.
        for (const [id, launch] of this.restoreLaunches) {
          try {
            const state = path.join(this.integrationDir(id), 'state.json')
            if (launch) writeFileSync(state, JSON.stringify({ ...launch, frozen: true }))
            else rmSync(state, { force: true })
          } catch (error) { failures.push(error) }
        }
      } else {
        try { this.save() } catch (error) { failures.push(error) }
      }
    }
    const results = await Promise.allSettled([this.manager.killAll(), ...helpers, ...this.teardowns])
    failures.push(...this.teardownFailures, ...results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason))
    if (failures.length) throw closeError(failures)
  }
  private save(): void {
    // 복원 중 탭마다 전체 출력 파일을 다시 쓰지 않는다. 중단돼도 원본은 보존한다.
    if (this.restoring) return
    mkdirSync(path.dirname(this.file), { recursive: true })
    const pending = `${this.file}.tmp`
    // 디스크에 내려쓴 뒤 바꾼다. 그렇지 않으면 강제 종료 시 이름만 바뀌고 내용이 NUL로 남을 수 있다.
    const fd = openSync(pending, 'w')
    try {
      writeFileSync(fd, JSON.stringify({ tabs: [...this.tabs.values()], groups: this.groups, active: this.active, activeGroup: this.activeGroup }))
      fsyncSync(fd)
    } finally { closeSync(fd) }
    renameSync(pending, this.file)
  }
}
