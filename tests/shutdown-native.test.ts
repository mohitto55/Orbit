import { spawn as childSpawn, type ChildProcess } from 'child_process'
import { promises as fs, readFileSync } from 'fs'
import path from 'path'
import { expect, it, vi } from 'vitest'
import { spawn as ptySpawn } from 'node-pty'
import type { IPty } from 'node-pty'
import { TerminalManager } from '../src/core/terminal'
import { beginOutputCapture, freezeTerminalIntegration, prepareTerminalIntegration, readAgentOutput } from '../src/core/terminalIntegration'
import { TerminalWorkspace } from '../src/core/terminalWorkspace'
import { stopOwnedChild } from '../src/main/ownedChild'
import { tempDir } from './helpers'

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

function rpc(child: ChildProcess, id: number, method: string, supplied?: unknown): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let buffer = ''
    const timer = setTimeout(() => finish(new Error(`MCP ${method} response timed out`)), 3000)
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      let at: number
      while ((at = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, at); buffer = buffer.slice(at + 1)
        try {
          const response = JSON.parse(line) as Record<string, unknown>
          if (response.id === id) { finish(undefined, response); return }
        } catch { /* wait for the JSON-RPC response */ }
      }
    }
    const onClose = () => finish(new Error(`MCP exited before ${method}`))
    function finish(error?: Error, response?: Record<string, unknown>) {
      clearTimeout(timer)
      child.stdout?.off('data', onData)
      child.off('close', onClose)
      if (error) reject(error)
      else resolve(response!)
    }
    child.stdout?.on('data', onData)
    child.once('close', onClose)
    child.stdin?.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: supplied ?? (method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } } : {}) }) + '\n')
  })
}

it.skipIf(process.platform !== 'win32')('closing a real PTY ends its nested Node child and leaves a foreign child alive', async () => {
  const dir = await tempDir('orbit-shutdown-')
  const foreign = childSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: dir, stdio: 'ignore' })
  let childPid = 0
  const manager = new TerminalManager(ptySpawn, {
    onData(_id, data) { childPid = Number(data.match(/ORBIT_CHILD:(\d+)/)?.[1] ?? childPid) },
    onExit() {}
  })
  const tab = manager.create('shell', dir)
  try {
    const node = process.execPath.replaceAll("'", "''")
    manager.write(tab.id, `& '${node}' -e "console.log('ORBIT_CHILD:'+process.pid);setInterval(()=>{},1000)"\r`)
    await vi.waitFor(() => expect(childPid).toBeGreaterThan(4), { timeout: 10000 })
    expect(alive(childPid)).toBe(true)
    await manager.kill(tab.id)
    await vi.waitFor(() => expect(alive(childPid)).toBe(false), { timeout: 5000 })
    expect(alive(foreign.pid!)).toBe(true)
  } finally {
    await manager.killAll()
    await stopOwnedChild(foreign)
    await fs.rm(dir, { recursive: true, force: true })
  }
}, 30000)

it('a live MCP helper exits when its Orbit generation freezes, while another generation survives', async () => {
  const root = await tempDir('orbit-mcp-owner-')
  const first = path.join(root, 'first'), second = path.join(root, 'second')
  prepareTerminalIntegration(first, 'codex', root)
  prepareTerminalIntegration(second, 'codex', root)
  const start = (dir: string) => childSpawn(process.execPath, [path.join(dir, 'mcp.cjs'), dir, (JSON.parse(readFileSync(path.join(dir, 'state.json'), 'utf8')) as { generation: string }).generation], { stdio: ['pipe', 'pipe', 'pipe'] })
  const owned = start(first), foreign = start(second)
  try {
    for (const child of [owned, foreign]) {
      expect((await rpc(child, 1, 'initialize')).result).toBeTruthy()
      const tools = (await rpc(child, 2, 'tools/list')).result as { tools: { name: string }[] }
      expect(tools.tools.map((tool) => tool.name)).toContain('submit_output')
    }
    freezeTerminalIntegration(first)
    await vi.waitFor(() => expect(alive(owned.pid!)).toBe(false), { timeout: 4000 })
    expect((await rpc(foreign, 3, 'ping')).result).toEqual({})
  } finally {
    await Promise.all([stopOwnedChild(owned), stopOwnedChild(foreign)])
    await fs.rm(root, { recursive: true, force: true })
  }
}, 10000)

it('suspend waits for an externally parented MCP helper and fences a replaced generation', async () => {
  const root = await tempDir('orbit-mcp-shutdown-')
  const file = path.join(root, 'workspace.json')
  const spawn = vi.fn((): IPty => {
    let exit: (event: { exitCode: number }) => void = () => {}
    return { pid: -1, cols: 100, rows: 30, process: 'shell', handleFlowControl: false,
      onData: () => ({ dispose() {} }), onExit: (listener) => { exit = listener; return { dispose() {} } },
      write() {}, kill() { queueMicrotask(() => exit({ exitCode: 0 })) }, resize() {}, clear() {}, pause() {}, resume() {} }
  })
  const workspace = new TerminalWorkspace(file, { projectDir: root, dataRoot: path.join(root, 'docs') }, spawn, { onData() {}, onExit() {} })
  const tab = workspace.create('shell', { name: 'test', driftIntervalDays: 7, reminderTime: '09:00' })
  const dir = path.join(`${file}.sessions`, tab.id)
  const config = JSON.parse(readFileSync(path.join(dir, 'claude-mcp.json'), 'utf8')) as { mcpServers: { orbit: { command: string; args: string[]; env: Record<string, string> } } }
  const server = config.mcpServers.orbit
  const owned = childSpawn(server.command, server.args, { env: { ...process.env, ...server.env }, stdio: ['pipe', 'pipe', 'pipe'] })
  const second = path.join(root, 'foreign')
  prepareTerminalIntegration(second, 'shell', root)
  const foreignGeneration = (JSON.parse(readFileSync(path.join(second, 'state.json'), 'utf8')) as { generation: string }).generation
  const foreign = childSpawn(process.execPath, [path.join(second, 'mcp.cjs'), second, foreignGeneration], { stdio: ['pipe', 'pipe', 'pipe'] })
  let current: ChildProcess | undefined
  try {
    expect((await rpc(owned, 1, 'initialize')).result).toBeTruthy()
    expect((await rpc(foreign, 1, 'initialize')).result).toBeTruthy()
    await workspace.suspend()
    expect(alive(owned.pid!)).toBe(false)
    expect((await rpc(foreign, 2, 'ping')).result).toEqual({})
    const replacement = prepareTerminalIntegration(dir, 'shell', root)
    const schema = JSON.stringify({ type: 'object', properties: { result: { type: 'string' } }, required: ['result'], additionalProperties: false })
    beginOutputCapture(dir, 'new generation', undefined, undefined, schema)
    const request_id = (JSON.parse(readFileSync(path.join(dir, 'capture.json'), 'utf8')) as { requestId: string }).requestId
    const receipt = path.join(dir, `mcp-output.${request_id}.json`)
    expect(await fs.stat(receipt).then(() => true, () => false)).toBe(false)
    // A stale configuration started after replacement must fail closed before initialize.
    const stale = childSpawn(server.command, server.args, { env: { ...process.env, ...server.env }, stdio: ['pipe', 'pipe', 'pipe'] })
    try { await expect(rpc(stale, 3, 'initialize')).rejects.toThrow(); expect(alive(stale.pid!)).toBe(false) }
    finally { await stopOwnedChild(stale) }
    expect(await fs.stat(receipt).then(() => true, () => false)).toBe(false)
    const freshServer = (JSON.parse(readFileSync(replacement.claudeMcp, 'utf8')) as { mcpServers: { orbit: { command: string; args: string[]; env: Record<string, string> } } }).mcpServers.orbit
    current = childSpawn(freshServer.command, freshServer.args, { env: { ...process.env, ...freshServer.env }, stdio: ['pipe', 'pipe', 'pipe'] })
    expect((await rpc(current, 4, 'initialize')).result).toBeTruthy()
    const accepted = await rpc(current, 5, 'tools/call', { name: 'submit_output', arguments: { request_id, result: { result: 'current write' } } })
    expect((accepted.result as { isError?: boolean }).isError).toBeUndefined()
    expect(JSON.parse(readAgentOutput(dir)!)).toEqual({ result: 'current write' })
  } finally {
    await Promise.all([workspace.suspend(), stopOwnedChild(owned), stopOwnedChild(foreign), ...(current ? [stopOwnedChild(current)] : [])])
    await fs.rm(root, { recursive: true, force: true })
  }
}, 15000)

it('an already initialized old MCP helper cannot write a new generation capture', async () => {
  const dir = await tempDir('orbit-mcp-fence-')
  prepareTerminalIntegration(dir, 'codex', dir)
  const oldGeneration = (JSON.parse(readFileSync(path.join(dir, 'state.json'), 'utf8')) as { generation: string }).generation
  const stale = childSpawn(process.execPath, [path.join(dir, 'mcp.cjs'), dir, oldGeneration], { stdio: ['pipe', 'pipe', 'pipe'] })
  let current: ChildProcess | undefined
  try {
    expect((await rpc(stale, 1, 'initialize')).result).toBeTruthy()
    const replacement = prepareTerminalIntegration(dir, 'codex', dir)
    const schema = JSON.stringify({ type: 'object', properties: { result: { type: 'string' } }, required: ['result'], additionalProperties: false })
    beginOutputCapture(dir, 'new generation', undefined, undefined, schema)
    const request_id = (JSON.parse(readFileSync(path.join(dir, 'capture.json'), 'utf8')) as { requestId: string }).requestId
    await rpc(stale, 2, 'tools/call', { name: 'submit_output', arguments: { request_id, result: { result: 'stale write' } } }).catch(() => {})
    expect(readAgentOutput(dir)).toBeUndefined()
    expect(await fs.stat(path.join(dir, `mcp-output.${request_id}.json`)).then(() => true, () => false)).toBe(false)
    const server = (JSON.parse(readFileSync(replacement.claudeMcp, 'utf8')) as { mcpServers: { orbit: { command: string; args: string[]; env: Record<string, string> } } }).mcpServers.orbit
    current = childSpawn(server.command, server.args, { env: { ...process.env, ...server.env }, stdio: ['pipe', 'pipe', 'pipe'] })
    expect((await rpc(current, 3, 'initialize')).result).toBeTruthy()
    const accepted = await rpc(current, 4, 'tools/call', { name: 'submit_output', arguments: { request_id, result: { result: 'current write' } } })
    expect((accepted.result as { isError?: boolean }).isError).toBeUndefined()
    expect(JSON.parse(readAgentOutput(dir)!)).toEqual({ result: 'current write' })
  } finally { await Promise.all([stopOwnedChild(stale), ...(current ? [stopOwnedChild(current)] : [])]); await fs.rm(dir, { recursive: true, force: true }) }
}, 10000)

it('suspend waits for an already closing tab and its externally parented MCP helper', async () => {
  const root = await tempDir('orbit-mcp-close-race-')
  const file = path.join(root, 'workspace.json')
  const spawn = vi.fn((): IPty => {
    let exit: (event: { exitCode: number }) => void = () => {}
    return { pid: -1, cols: 100, rows: 30, process: 'shell', handleFlowControl: false,
      onData: () => ({ dispose() {} }), onExit: (listener) => { exit = listener; return { dispose() {} } },
      write() {}, kill() { queueMicrotask(() => exit({ exitCode: 0 })) }, resize() {}, clear() {}, pause() {}, resume() {} }
  })
  const workspace = new TerminalWorkspace(file, { projectDir: root, dataRoot: path.join(root, 'docs') }, spawn, { onData() {}, onExit() {} })
  const tab = workspace.create('shell', { name: 'test', driftIntervalDays: 7, reminderTime: '09:00' })
  const dir = path.join(`${file}.sessions`, tab.id)
  const server = (JSON.parse(readFileSync(path.join(dir, 'claude-mcp.json'), 'utf8')) as { mcpServers: { orbit: { command: string; args: string[]; env: Record<string, string> } } }).mcpServers.orbit
  const helper = childSpawn(server.command, server.args, { env: { ...process.env, ...server.env }, stdio: ['pipe', 'pipe', 'pipe'] })
  try {
    expect((await rpc(helper, 1, 'initialize')).result).toBeTruthy()
    const closing = workspace.kill(tab.id)
    await workspace.suspend()
    expect(alive(helper.pid!)).toBe(false)
    await closing
  } finally {
    await Promise.all([workspace.suspend().catch(() => {}), stopOwnedChild(helper)])
    await fs.rm(root, { recursive: true, force: true })
  }
}, 10000)

it('a corrupt tab state does not prevent another tab helper from retiring', async () => {
  const root = await tempDir('orbit-mcp-corrupt-')
  const file = path.join(root, 'workspace.json')
  const spawn = vi.fn((): IPty => {
    let exit: (event: { exitCode: number }) => void = () => {}
    return { pid: -1, cols: 100, rows: 30, process: 'shell', handleFlowControl: false,
      onData: () => ({ dispose() {} }), onExit: (listener) => { exit = listener; return { dispose() {} } },
      write() {}, kill() { queueMicrotask(() => exit({ exitCode: 0 })) }, resize() {}, clear() {}, pause() {}, resume() {} }
  })
  const workspace = new TerminalWorkspace(file, { projectDir: root, dataRoot: path.join(root, 'docs') }, spawn, { onData() {}, onExit() {} })
  const settings = { name: 'test', driftIntervalDays: 7, reminderTime: '09:00' }
  const first = workspace.create('shell', settings), second = workspace.create('shell', settings)
  const secondDir = path.join(`${file}.sessions`, second.id)
  const server = (JSON.parse(readFileSync(path.join(secondDir, 'claude-mcp.json'), 'utf8')) as { mcpServers: { orbit: { command: string; args: string[]; env: Record<string, string> } } }).mcpServers.orbit
  const helper = childSpawn(server.command, server.args, { env: { ...process.env, ...server.env }, stdio: ['pipe', 'pipe', 'pipe'] })
  try {
    expect((await rpc(helper, 1, 'initialize')).result).toBeTruthy()
    await fs.writeFile(path.join(`${file}.sessions`, first.id, 'state.json'), '{bad')
    await expect(workspace.suspend()).rejects.toThrow('터미널 종료 정리 실패')
    expect(alive(helper.pid!)).toBe(false)
    const state = JSON.parse(readFileSync(path.join(secondDir, 'state.json'), 'utf8')) as { frozen?: boolean }
    expect(state.frozen).toBe(true)
  } finally {
    await Promise.all([workspace.suspend().catch(() => {}), stopOwnedChild(helper)])
    await fs.rm(root, { recursive: true, force: true })
  }
}, 10000)
