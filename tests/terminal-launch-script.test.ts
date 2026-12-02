import { promises as fs } from 'fs'
import path from 'path'
import type { IPty } from 'node-pty'
import { expect, it, vi } from 'vitest'
import { TerminalWorkspace } from '../src/core/terminalWorkspace'
import { tempDir } from './helpers'

it.each([
  { shell: '/bin/bash', source: '.' },
  { shell: '/usr/bin/fish', source: 'source' }
])('POSIX $shell launch sources a private script even when generated arguments exceed the TTY line limit', async ({ shell, source }) => {
  const nativePlatform = process.platform
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!
  if (nativePlatform === 'win32') Object.defineProperty(process, 'platform', { ...platformDescriptor, value: 'linux' })
  vi.stubEnv('SHELL', shell)
  const root = await tempDir('orbit-launch-script-')
  const writes: string[] = []
  let launchPath = ''
  const spawn = vi.fn((_file: string, _args: string[], options: { env: Record<string, string> }): IPty => {
    launchPath = options.env.ORBIT_AGENT_LAUNCH
    let onExit: (event: { exitCode: number }) => void = () => {}
    return { pid: -1, cols: 100, rows: 30, process: 'shell', handleFlowControl: false,
      onData: () => ({ dispose() {} }), onExit: (listener) => { onExit = listener; return { dispose() {} } },
      write(data) { writes.push(String(data)) }, kill() { queueMicrotask(() => onExit({ exitCode: 0 })) }, resize() {}, clear() {}, pause() {}, resume() {} }
  })
  const workspace = new TerminalWorkspace(path.join(root, 'workspace.json'), { projectDir: root, dataRoot: path.join(root, 'docs') }, spawn as typeof import('node-pty').spawn, { onData() {}, onExit() {} })
  const longArgument = 'x'.repeat(1500)
  try {
    workspace.create('codex', { name: 'test', driftIntervalDays: 7, reminderTime: '09:00', codexCommand: `codex --profile ${longArgument}` })
    expect(launchPath).toContain('launch.sh')
    const script = await fs.readFile(launchPath, 'utf8')
    expect(script).toContain(longArgument)
    expect(script).toContain('mcp_servers.orbit')
    if (nativePlatform !== 'win32') expect((await fs.stat(launchPath)).mode & 0o777).toBe(0o600)
    expect(writes).toContain(`${source} "$ORBIT_AGENT_LAUNCH"\r`)
    expect(writes.every(line => line.length < 1024)).toBe(true)
  } finally {
    try { await workspace.suspend(); await fs.rm(root, { recursive: true, force: true }) }
    finally { vi.unstubAllEnvs(); if (nativePlatform === 'win32') Object.defineProperty(process, 'platform', platformDescriptor) }
  }
})
