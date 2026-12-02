import { execFile, type ChildProcess } from 'child_process'

const stopping = new WeakMap<ChildProcess, Promise<void>>()

/** An owned subprocess did not confirm exit after cancellation. */
export class OwnedChildStopError extends Error {
  constructor(pid: number, timeoutMs: number) {
    super(`프로세스 종료 시간이 초과됐습니다: ${pid} (${timeoutMs}ms)`)
    this.name = 'OwnedChildStopError'
  }
}

/** Stop only a child launched by this runtime and wait for its process handle. */
export function stopOwnedChild(child: ChildProcess, timeoutMs = 5000): Promise<void> {
  const existing = stopping.get(child)
  if (existing) return existing
  const work = stop(child, timeoutMs).catch((error: unknown) => {
    if (error instanceof OwnedChildStopError) throw error
    throw new OwnedChildStopError(child.pid ?? 0, timeoutMs)
  })
  stopping.set(child, work)
  return work
}

async function stop(child: ChildProcess, timeoutMs: number): Promise<void> {
  try { child.stdin?.end() } catch { /* a closed stdin does not prevent process exit */ }
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))
  if (process.platform === 'win32') {
    // The captured root PID owns shell/CLI descendants; never select by image name.
    await new Promise<void>((resolve) => {
      execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: timeoutMs }, () => resolve())
    })
  } else child.kill('SIGTERM')
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      closed,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new OwnedChildStopError(child.pid!, timeoutMs)), timeoutMs) })
    ])
  } finally { clearTimeout(timer) }
}
