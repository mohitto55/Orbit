import { promises as fs } from 'fs'
import path from 'path'
import os from 'os'
import { randomUUID } from 'crypto'
import { AGENT_PROVIDERS, AGENT_LABELS, accountBlock, defaultAccountId, type AccountBlock, type AccountObservation, type AccountSelection, type AccountView, type AgentAccount, type AgentAccountInput, type AgentProvider } from '../core/agentAccounts'
import { accountHomeKey, quotaCaptureFile, readCaptureGeneration, rotateCaptureGeneration } from '../core/agentQuotaCapture'
import { claudeQuotaWindows, probeAgentAccount } from './agentAccountProbe'
import { OwnedChildStopError } from './ownedChild'

export class AgentAccountStore {
  readonly quotaDir: string
  private saved: AgentAccount[] = []
  private observations: Record<string, AccountObservation> = {}
  private selected: AccountSelection = {}
  private loading?: Promise<void>
  private queue: Promise<unknown> = Promise.resolve()
  private refreshing = new Map<string, Promise<AccountView>>()
  private refreshControllers = new Map<string, AbortController>()
  private stopped = false
  private disposing?: Promise<void>
  constructor(private root: string, private changed: () => void, private probe: (account: AgentAccount, signal?: AbortSignal) => Promise<AccountObservation> = (account, signal) => probeAgentAccount(account, undefined, undefined, signal)) { this.quotaDir = path.join(root, 'claude-usage') }

  dispose(): Promise<void> {
    if (this.disposing) return this.disposing
    this.stopped = true
    for (const controller of this.refreshControllers.values()) controller.abort()
    this.disposing = Promise.allSettled([...this.refreshing.values()]).then((results) => {
      const failures = results.flatMap((result) => result.status === 'rejected' && result.reason instanceof OwnedChildStopError ? [result.reason] : [])
      if (failures.length === 1) throw failures[0]
      if (failures.length > 1) throw new AggregateError(failures, '계정 조회 프로세스 종료 실패')
    })
    return this.disposing
  }

  private defaults(): AgentAccount[] {
    return AGENT_PROVIDERS.map((provider) => ({ id: defaultAccountId(provider), provider, label: `${AGENT_LABELS[provider]} · 기본 계정`, configDir: path.resolve(provider === 'codex' ? process.env.CODEX_HOME || path.join(os.homedir(), '.codex') : process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')), builtin: true, enabled: true, minimumRemainingPercent: 0, blockWhenUnknown: false }))
  }

  private load(): Promise<void> {
    return this.loading ??= (async () => {
      try {
        const data: { version?: unknown; accounts?: AgentAccount[]; observations?: Record<string, AccountObservation>; selected?: AccountSelection } = JSON.parse(await fs.readFile(path.join(this.root, 'accounts.json'), 'utf8'))
        if (data.version !== 1 || !Array.isArray(data.accounts)) throw new Error('계정 설정 파일 형식을 확인하세요')
        const ids = new Set<string>()
        for (const account of data.accounts) {
          if (!account || typeof account.id !== 'string' || !account.id || ids.has(account.id) || !AGENT_PROVIDERS.includes(account.provider) || typeof account.configDir !== 'string' || typeof account.label !== 'string' || typeof account.enabled !== 'boolean' || typeof account.blockWhenUnknown !== 'boolean' || !Number.isFinite(account.minimumRemainingPercent) || account.minimumRemainingPercent < 0 || account.minimumRemainingPercent > 99) throw new Error('계정 설정 파일 형식을 확인하세요')
          ids.add(account.id)
        }
        if (data.observations !== undefined && (!data.observations || typeof data.observations !== 'object' || Array.isArray(data.observations) || Object.values(data.observations).some((item) => !item || !Number.isFinite(Date.parse(item.checkedAt)) || ![true, false, null].includes(item.loggedIn) || !Array.isArray(item.windows) || item.windows.some((window) => !window || typeof window.id !== 'string' || typeof window.label !== 'string' || !Number.isFinite(window.usedPercent) || window.usedPercent < 0 || window.usedPercent > 100)))) throw new Error('저장된 계정 사용량 형식을 확인하세요')
        this.saved = data.accounts
        this.observations = data.observations ?? {}
        this.selected = Object.fromEntries(AGENT_PROVIDERS.flatMap((kind) => typeof data.selected?.[kind] === 'string' ? [[kind, data.selected[kind]]] : []))
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    })()
  }

  private accounts(): AgentAccount[] {
    const defaults = this.defaults()
    return [...defaults.map((account) => ({ ...account, ...this.saved.find((row) => row.id === account.id), configDir: account.configDir, provider: account.provider, builtin: true })), ...this.saved.filter((row) => !defaults.some((account) => account.id === row.id))]
  }

  identify(provider: AgentProvider, home: string): string {
    const key = accountHomeKey(home)
    return this.accounts().find((row) => row.provider === provider && accountHomeKey(row.configDir) === key)?.id ?? `unregistered-${provider}-${key}`
  }

  private async persist(): Promise<void> {
    await fs.mkdir(this.root, { recursive: true })
    const file = path.join(this.root, 'accounts.json'), temp = `${file}.${randomUUID()}.tmp`
    try { await fs.writeFile(temp, JSON.stringify({ version: 1, accounts: this.saved, observations: this.observations, selected: this.selected })); await fs.rename(temp, file) }
    finally { await fs.rm(temp, { force: true }) }
    this.changed()
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const work = this.queue.then(async () => { await this.load(); return fn() })
    this.queue = work.catch(() => {})
    return work
  }

  private async view(account: AgentAccount): Promise<AccountView> {
    let observation = this.observations[account.id]
    if (account.provider === 'claude' && observation?.loggedIn !== false) {
      try {
        const generation = readCaptureGeneration(account.configDir, this.quotaDir)
        if (generation) {
          const capture: { at: string; generation?: unknown; rate_limits: unknown } = JSON.parse(await fs.readFile(quotaCaptureFile(account.configDir, this.quotaDir, generation), 'utf8'))
          if (capture.generation === generation && Number.isFinite(Date.parse(capture.at)) && (!observation?.quotaCheckedAt || capture.at > observation.quotaCheckedAt)) {
            observation = { ...(observation ?? { checkedAt: capture.at, loggedIn: null }), quotaCheckedAt: capture.at, windows: claudeQuotaWindows(capture.rate_limits), message: undefined }
          }
        }
      } catch { /* 아직 CLI 사용량이 전달되지 않았다. */ }
    }
    return structuredClone({ ...account, observation, selected: account.id === (this.selected[account.provider] ?? defaultAccountId(account.provider)) })
  }

  async list(): Promise<AccountView[]> {
    await this.load(); await this.queue
    return Promise.all(this.accounts().map((account) => this.view(account)))
  }

  async selection(): Promise<AccountSelection> { await this.load(); await this.queue; return { claude: defaultAccountId('claude'), codex: defaultAccountId('codex'), ...this.selected } }

  select(provider: AgentProvider, id: string, expectedSelectedId?: string, validate?: () => void): Promise<void> {
    return this.serial(async () => {
      if (expectedSelectedId && (this.selected[provider] ?? defaultAccountId(provider)) !== expectedSelectedId) throw new Error('다른 창에서 실행 계정이 변경되었습니다. 다시 선택하세요')
      validate?.()
      const account = this.accounts().find((row) => row.id === id && row.provider === provider)
      if (!account || !account.enabled) throw new Error('사용 가능한 계정을 선택하세요')
      const previous = this.selected; this.selected = { ...previous, [provider]: id }
      try { await this.persist() } catch (error) { this.selected = previous; throw error }
    })
  }

  async refreshAll(force = false): Promise<AccountView[]> {
    if (this.stopped) throw new Error('계정 조회가 종료되었습니다')
    const rows = await this.list()
    await Promise.all(AGENT_PROVIDERS.map(async (provider) => {
      for (const account of rows.filter((row) => row.provider === provider && row.enabled)) {
        if (Date.parse(account.observation?.retryAt ?? '') > Date.now()) continue
        if (force || !account.observation || Date.now() - Date.parse(account.observation.checkedAt) >= 60_000) await this.refresh(account.id)
      }
    }))
    return this.list()
  }

  async resolve(provider: AgentProvider, id?: string): Promise<AgentAccount> {
    await this.load(); await this.queue
    id ??= this.selected[provider] ?? defaultAccountId(provider)
    const account = this.accounts().find((row) => row.id === id)
    if (!account || account.provider !== provider) throw new Error(`${AGENT_LABELS[provider]} 계정을 다시 선택하세요`)
    return structuredClone(account)
  }

  /** Admission and terminal creation share the mutation queue, so policy cannot change between them. */
  async launch<T>(provider: AgentProvider, id: string | undefined, create: (account: AgentAccount) => Promise<T> | T): Promise<T> {
    const chosen = await this.resolve(provider, id)
    const observed = await this.view(chosen)
    if (!observed.observation || Date.now() - Date.parse(observed.observation.checkedAt) > 60_000) await this.refresh(chosen.id)
    return this.serial(async () => {
      if (this.stopped) throw new Error('계정 조회가 종료되었습니다')
      const account = this.accounts().find((row) => row.id === chosen.id && row.provider === provider)
      if (!account) throw new Error(`${AGENT_LABELS[provider]} 계정을 다시 선택하세요`)
      const view = await this.view(account)
      const block = accountBlock(view, view.observation)
      if (block) throw new Error(block.message)
      return create(structuredClone(account))
    })
  }

  /** A fresh tab is tentative until the new default is durable. The caller owns exact-tab cleanup on failure. */
  async selectAndLaunch<T>(provider: AgentProvider, id: string, expectedSelectedId: string, validate: () => void, create: (account: AgentAccount) => Promise<T>, undo: (created: T) => Promise<void>): Promise<T> {
    const chosen = await this.resolve(provider, id)
    const observed = await this.view(chosen)
    if (!observed.observation || Date.now() - Date.parse(observed.observation.checkedAt) > 60_000) await this.refresh(chosen.id)
    return this.serial(async () => {
      if (this.stopped) throw new Error('계정 조회가 종료되었습니다')
      if ((this.selected[provider] ?? defaultAccountId(provider)) !== expectedSelectedId) throw new Error('다른 창에서 실행 계정이 변경되었습니다. 다시 선택하세요')
      validate()
      const account = this.accounts().find((row) => row.id === chosen.id && row.provider === provider)
      if (!account) throw new Error(`${AGENT_LABELS[provider]} 계정을 다시 선택하세요`)
      const view = await this.view(account)
      const block = accountBlock(view, view.observation)
      if (block) throw new Error(block.message)
      const created = await create(structuredClone(account))
      const previous = this.selected
      this.selected = { ...previous, [provider]: id }
      try { await this.persist() }
      catch (error) {
        this.selected = previous
        const failures: unknown[] = [error]
        try { await undo(created) } catch (cleanupError) { failures.push(cleanupError) }
        try { await this.persist() } catch (rollbackError) { failures.push(rollbackError) }
        if (failures.length > 1) throw new AggregateError(failures, '계정 선택과 새 터미널 되돌리기에 실패했습니다')
        throw error
      }
      return created
    })
  }

  save(input: AgentAccountInput): Promise<AgentAccount> {
    return this.serial(async () => {
      if (!AGENT_PROVIDERS.includes(input.provider) || typeof input.label !== 'string' || !input.label.trim() || (input.configDir !== undefined && typeof input.configDir !== 'string') || typeof input.enabled !== 'boolean' || typeof input.blockWhenUnknown !== 'boolean' || !Number.isFinite(input.minimumRemainingPercent) || input.minimumRemainingPercent < 0 || input.minimumRemainingPercent > 99) throw new Error('계정 이름과 잔여량 기준(0~99%)을 확인하세요')
      const old = input.id ? this.accounts().find((row) => row.id === input.id) : undefined
      if (input.id && !old) throw new Error('계정을 찾을 수 없습니다')
      if (old && input.provider !== old.provider) throw new Error('기존 계정의 제공자는 변경할 수 없습니다')
      const id = old?.id ?? `account-${randomUUID()}`
      const configDir = old?.configDir ?? (input.configDir?.trim() ? path.resolve(input.configDir.trim().replace(/^~(?=[/\\]|$)/, os.homedir())) : path.join(this.root, 'profiles', id))
      if (!old && this.accounts().some((row) => row.provider === input.provider && accountHomeKey(row.configDir) === accountHomeKey(configDir))) throw new Error('이 설정 폴더는 이미 등록한 계정이 사용하고 있습니다')
      const account: AgentAccount = { id, provider: input.provider, label: input.label.trim().slice(0, 100), configDir, ...(old?.builtin ? { builtin: true } : {}), enabled: input.enabled, minimumRemainingPercent: input.minimumRemainingPercent, blockWhenUnknown: input.blockWhenUnknown }
      if (!old) {
        await fs.mkdir(configDir, { recursive: true })
        if (input.provider === 'claude') rotateCaptureGeneration(configDir, this.quotaDir)
      }
      const previous = this.saved
      this.saved = [...this.saved.filter((row) => row.id !== id), account]
      try { await this.persist() } catch (error) { this.saved = previous; throw error }
      return structuredClone(account)
    })
  }

  remove(id: string): Promise<void> {
    return this.serial(async () => {
      const account = this.accounts().find((row) => row.id === id)
      if (!account || account.builtin) throw new Error('기본 계정은 등록 해제할 수 없습니다. 사용을 중지할 수 있습니다')
      if (this.selected[account.provider] === id) throw new Error('다른 계정으로 전환한 뒤 등록을 해제하세요')
      const old = this.saved; this.saved = this.saved.filter((row) => row.id !== id)
      try { await this.persist() } catch (error) { this.saved = old; throw error }
      // CLI 자격 증명과 세션 폴더는 계정 등록 해제로 지우지 않는다.
    })
  }

  refresh(id: string): Promise<AccountView> {
    if (this.stopped) return Promise.reject(new Error('계정 조회가 종료되었습니다'))
    const current = this.refreshing.get(id)
    if (current) return current
    const controller = new AbortController()
    const work = (async () => {
      await this.load(); await this.queue
      if (this.stopped) throw new Error('계정 조회가 종료되었습니다')
      const account = this.accounts().find((row) => row.id === id)
      if (!account) throw new Error('계정을 찾을 수 없습니다')
      if (Date.parse(this.observations[id]?.retryAt ?? '') > Date.now()) return this.serial(async () => {
        const current = this.accounts().find((row) => row.id === id && row.provider === account.provider)
        if (!current) throw new Error('계정을 찾을 수 없습니다')
        return this.view(current)
      })
      let observation: AccountObservation
      try { observation = await this.probe(account, controller.signal) }
      catch (error) {
        if (this.stopped || controller.signal.aborted) throw error
        observation = { ...(this.observations[id] ?? { loggedIn: null, windows: [] }), checkedAt: new Date().toISOString(), message: error instanceof Error ? error.message : '계정 상태를 조회할 수 없습니다' }
      }
      if (this.stopped) throw new Error('계정 조회가 종료되었습니다')
      await this.serial(async () => {
        if (this.stopped) return
        if (!this.accounts().some((row) => row.id === id)) return
        const previous = this.observations[id]
        const identityChanged = previous?.loggedIn === true && previous.email !== observation.email && observation.loggedIn === true
        const loggedOut = observation.loggedIn === false
        if (account.provider === 'claude' && ((loggedOut && previous?.loggedIn !== false) || identityChanged)) rotateCaptureGeneration(account.configDir, this.quotaDir)
        if (identityChanged || loggedOut) {
          observation = { ...observation, ...(!observation.quotaCheckedAt || loggedOut ? { quotaCheckedAt: undefined, windows: [], ordinaryUsageAllowed: undefined } : {}) }
        }
        if (!identityChanged && !loggedOut && account.provider === 'claude' && !observation.quotaCheckedAt) {
          observation.quotaCheckedAt = previous?.quotaCheckedAt
          observation.windows = previous?.windows ?? []
        } else if (!identityChanged && !loggedOut && !observation.quotaCheckedAt && previous?.quotaCheckedAt) {
          observation = { ...observation, quotaCheckedAt: previous.quotaCheckedAt, windows: previous.windows, ordinaryUsageAllowed: previous.ordinaryUsageAllowed }
        }
        if (!identityChanged && !loggedOut && previous?.ordinaryUsageAllowed === false && observation.ordinaryUsageAllowed !== true) observation.ordinaryUsageAllowed = false
        this.observations[id] = observation
        try { await this.persist() } catch (error) { if (previous) this.observations[id] = previous; else delete this.observations[id]; throw error }
      })
      return this.serial(async () => {
        const current = this.accounts().find((row) => row.id === id && row.provider === account.provider)
        if (!current) throw new Error('계정을 찾을 수 없습니다')
        return this.view(current)
      })
    })().finally(() => { this.refreshing.delete(id); this.refreshControllers.delete(id) })
    this.refreshing.set(id, work)
    this.refreshControllers.set(id, controller)
    return work
  }

  async check(providers: AgentProvider[], selection: AccountSelection = {}, refresh = false): Promise<AccountBlock | undefined> {
    if (this.stopped) throw new Error('계정 조회가 종료되었습니다')
    for (const provider of [...new Set(providers)]) {
      const account = await this.resolve(provider, selection[provider])
      const observed = await this.view(account)
      if (refresh && (!observed.observation || Date.now() - Date.parse(observed.observation.checkedAt) > 60_000)) await this.refresh(account.id)
      const block = await this.serial(async () => {
        const current = this.accounts().find((row) => row.id === account.id && row.provider === provider)
        if (!current) throw new Error(`${AGENT_LABELS[provider]} 계정을 다시 선택하세요`)
        const view = await this.view(current)
        return accountBlock(view, view.observation)
      })
      if (block) return block
    }
  }
}
