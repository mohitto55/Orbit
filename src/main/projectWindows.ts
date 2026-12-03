import { promises as fs } from 'fs'
import path from 'path'
import { createApi, type AccountChangeRequest, type ApiDeps } from './api'
import { createAiCheckApi } from './aiCheckApi'
import type { Ctx } from '../core/workspace'

interface WindowDeps extends Omit<ApiDeps, 'send' | 'onProjectOpened'> {
  send: (windowId: number, channel: string, payload: unknown) => void
  watch: (ctx: Ctx, changed: () => void) => () => Promise<void>
}

/** 같은 프로젝트의 창들은 한 실행기를 공유한다. 마지막 창이 닫힐 때만 종료한다. */
export class ProjectWindows {
  private windows = new Map<number, ReturnType<ProjectWindows['runtime']> | null>()
  private projects = new Map<string, ReturnType<ProjectWindows['runtime']>>()
  private queue: Promise<unknown> = Promise.resolve()
  private closings = new Set<Promise<void>>()
  private closeFailures: unknown[] = []
  private stopped = false
  private shutdownPromise: Promise<void> | null = null
  private empty: ReturnType<ProjectWindows['runtime']>
  constructor(private deps: WindowDeps) { this.empty = this.runtime() }

  private trackCleanup(work: Promise<void>): Promise<void> {
    this.closings.add(work)
    void work.then(() => { this.closings.delete(work) }, (error: unknown) => { this.closings.delete(work); this.closeFailures.push(error) })
    return work
  }

  private runtime() {
    let unwatch: (() => Promise<void>) | undefined
    let closePromise: Promise<void> | null = null
    const members = new Set<number>()
    const send = (channel: string, payload: unknown) => { for (const id of members) this.deps.send(id, channel, payload) }
    const api = createApi({ ...this.deps, send, onProjectOpened: (ctx) => {
      if (unwatch) void this.trackCleanup(Promise.resolve().then(unwatch)).catch((error: unknown) => console.error('Orbit 파일 감시 종료 실패:', error))
      unwatch = this.deps.watch(ctx, () => send('files-changed', null))
    } })
    const ai = createAiCheckApi({ send, getCtx: async () => api.currentProject(), accounts: this.deps.accounts })
    const { dispose: disposeAi, ...aiMethods } = ai
    return { api, methods: { ...api, ...aiMethods }, members, send, close: () => {
      if (!closePromise) {
        try {
          const work = [Promise.resolve().then(() => unwatch?.()), Promise.resolve().then(() => api.killAllTerminals()), Promise.resolve().then(() => disposeAi())]
          closePromise = Promise.allSettled(work).then((results) => {
            const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
            if (failures.length) throw new AggregateError(failures.map((result) => result.reason), '프로젝트 정리 실패')
          })
          this.trackCleanup(closePromise)
        }
        catch (error) { closePromise = Promise.reject(error) }
      }
      return closePromise
    } }
  }

  get methods(): string[] { return Object.keys(this.empty.methods) }
  register(id: number): void { this.windows.set(id, null) }
  current(id: number) { return (this.windows.get(id) ?? this.empty).api.currentProject() }
  all() { return [...this.projects.values()].map((runtime) => runtime.api) }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.queue.then(fn)
    this.queue = result.catch(() => {})
    return result
  }

  private async detach(id: number): Promise<void> {
    const old = this.windows.get(id)
    this.windows.set(id, null)
    if (!old) return
    old.members.delete(id)
    if (!old.members.size) {
      for (const [key, runtime] of this.projects) if (runtime === old) this.projects.delete(key)
      await old.close()
    }
  }

  closeWindow(id: number): Promise<void> {
    return this.serial(async () => { await this.detach(id); this.windows.delete(id) })
  }

  invoke(id: number, name: string, args: unknown[]): Promise<unknown> {
    if (this.stopped || !this.windows.has(id)) return Promise.reject(new Error('창이 닫혔습니다'))
    if (name === 'closeProject') return this.serial(() => this.detach(id))
    if (name === 'openProject' || name === 'createProject') return this.serial(async () => {
      if (this.stopped || !this.windows.has(id)) throw new Error('창이 닫혔습니다')
      const [dir, title] = args
      if (typeof dir !== 'string' || !dir.trim() || (title !== undefined && typeof title !== 'string')) throw new Error('프로젝트 경로를 확인하세요')
      const canonical = await fs.realpath(path.resolve(dir)).catch(() => path.resolve(dir))
      const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical
      let next = this.projects.get(key)
      if (!next) {
        next = this.runtime()
        try {
          if (name === 'createProject') await next.api.createProject(canonical, title)
          else await next.api.openProject(canonical)
          if (this.stopped) throw new Error('앱을 종료하는 중입니다')
          // 새 폴더는 생성 후 실경로가 생긴다. /var 별칭·Windows 짧은 경로도 같은 실행기를 사용한다.
          const createdPath = await fs.realpath(canonical)
          this.projects.set(process.platform === 'win32' ? createdPath.toLowerCase() : createdPath, next)
        } catch (error) { await next.close(); throw error }
      }
      if (this.windows.get(id) !== next) { await this.detach(id); this.windows.set(id, next); next.members.add(id) }
      return next.api.currentProject()
    })
    const runtime = this.windows.get(id) ?? this.empty
    if (!Object.hasOwn(runtime.methods, name)) return Promise.reject(new Error('지원하지 않는 동작입니다'))
    const fn = runtime.methods[name as keyof typeof runtime.methods] as (...args: unknown[]) => unknown
    return Promise.resolve().then(async () => {
      const result = name === 'changeAgentAccount'
        ? await runtime.api.changeAgentAccount(args[0] as AccountChangeRequest, () => this.windows.get(id) === runtime && runtime.members.has(id) && !this.stopped)
        : await fn(...args)
      if (name === 'termRestart') for (const other of runtime.members) if (other !== id) this.deps.send(other, 'term-restarted', result)
      if (/^term(Create|Kill|Activate|Rename|Reorder|Move|Delete|SelectGroup|Restart|SetAgentOptions)/.test(name) || (name === 'changeAgentAccount' && result)) runtime.send('term-layout', await runtime.api.termLayout())
      return result
    })
  }

  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise
    this.stopped = true
    // Begin closing now so in-flight account checks and terminal restores see
    // their runtime's shutdown gate. The serial queue then drains project opens.
    const closing = [...new Set([this.empty, ...this.projects.values()])].map((runtime) => runtime.close())
    this.shutdownPromise = (async () => {
      await this.queue
      const results = await Promise.allSettled([...closing, ...[...new Set(this.projects.values())].map((runtime) => runtime.close()), ...this.closings])
      this.projects.clear()
      this.windows.clear()
      const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      if (failures.length || this.closeFailures.length) throw new AggregateError([...this.closeFailures, ...failures.map((result) => result.reason)], 'Orbit 종료 정리 실패')
    })()
    return this.shutdownPromise
  }
}
