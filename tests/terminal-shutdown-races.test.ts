import { promises as fs } from 'fs'
import path from 'path'
import type { IPty } from 'node-pty'
import { expect, it, vi } from 'vitest'
import { TerminalWorkspace } from '../src/core/terminalWorkspace'
import { tempDir } from './helpers'

async function fixture() {
  const root = await tempDir('orbit-transition-')
  const settings = { name: 'race', driftIntervalDays: 7, reminderTime: '09:00', claudeCommand: 'claude' }
  vi.stubEnv('CODEX_HOME', path.join(root, 'codex'))
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(root, 'claude'))
  const ptys: { kill: ReturnType<typeof vi.fn>; exit: () => void }[] = []
  const spawn = vi.fn((): IPty => {
    let onExit: (event: { exitCode: number }) => void = () => {}
    const index = ptys.length
    const exit = () => onExit({ exitCode: 0 })
    const kill = vi.fn(() => { if (index > 0) queueMicrotask(exit) })
    ptys.push({ kill, exit })
    return { pid: -(index + 1), cols: 100, rows: 30, process: 'shell', handleFlowControl: false,
      onData: () => ({ dispose() {} }), onExit: (listener) => { onExit = listener; return { dispose() {} } },
      write() {}, kill, resize() {}, clear() {}, pause() {}, resume() {} }
  })
  const workspace = new TerminalWorkspace(path.join(root, 'workspace.json'), { projectDir: root, dataRoot: path.join(root, 'docs') }, spawn, { onData() {}, onExit() {} })
  return { root, settings, workspace, ptys, spawn, async dispose() { await workspace.suspend().catch(() => {}); await fs.rm(root, { recursive: true, force: true }); vi.unstubAllEnvs() } }
}

it.each(['suspend', 'close'] as const)('restart cannot resurrect a tab after %s begins during held PTY exit', async (action) => {
  const f = await fixture()
  try {
    const tab = f.workspace.create('shell', f.settings)
    const restart = f.workspace.restart(tab.id, f.settings)
    await vi.waitFor(() => expect(f.ptys[0].kill).toHaveBeenCalledTimes(1))
    const closing = action === 'suspend' ? f.workspace.suspend() : f.workspace.kill(tab.id)
    if (action === 'suspend') expect(f.workspace.suspend()).toBe(closing)
    f.ptys[0].exit()
    await expect(restart).rejects.toThrow('닫혔습니다')
    await closing
    expect(f.spawn).toHaveBeenCalledTimes(1)
    expect(f.workspace.has(tab.id)).toBe(false)
  } finally { await f.dispose() }
})

it('model change cannot resurrect a tab closed during held PTY exit', async () => {
  const f = await fixture()
  try {
    const tab = f.workspace.create('claude', f.settings)
    const change = f.workspace.setModel(tab.id, 'sonnet', f.settings)
    await vi.waitFor(() => expect(f.ptys[0].kill).toHaveBeenCalledTimes(1))
    const closing = f.workspace.kill(tab.id)
    f.ptys[0].exit()
    await expect(change).rejects.toThrow('닫혔습니다')
    await closing
    expect(f.spawn).toHaveBeenCalledTimes(1)
  } finally { await f.dispose() }
})

it('duplicate restart admits one replacement PTY', async () => {
  const f = await fixture()
  try {
    const tab = f.workspace.create('shell', f.settings)
    const first = f.workspace.restart(tab.id, f.settings)
    await vi.waitFor(() => expect(f.ptys[0].kill).toHaveBeenCalledTimes(1))
    await expect(f.workspace.restart(tab.id, f.settings)).rejects.toThrow('전환하는 중')
    f.ptys[0].exit()
    await first
    expect(f.spawn).toHaveBeenCalledTimes(2)
    expect(f.workspace.has(tab.id)).toBe(true)
  } finally { await f.dispose() }
})

it('suspend retains a concurrent tab-close failure after the tab leaves the layout', async () => {
  const f = await fixture()
  try {
    const tab = f.workspace.create('shell', f.settings)
    f.ptys[0].kill.mockImplementation(() => { throw new Error('owned PTY termination failed') })
    const closing = f.workspace.kill(tab.id)
    const shutdown = f.workspace.suspend()
    const closeFailure = expect(closing).rejects.toMatchObject({ errors: [expect.objectContaining({ message: 'owned PTY termination failed' })] })
    const shutdownFailure = expect(shutdown).rejects.toThrow('터미널 종료 정리 실패')
    f.ptys[0].exit() // Deliver the failed PTY's actual exit; the close barrier must wait for it.
    await Promise.all([closeFailure, shutdownFailure])
    expect(f.workspace.state().tabs).toHaveLength(0)
  } finally { await f.dispose() }
})
