import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { IPty } from 'node-pty'
import { describe, expect, it } from 'vitest'
import { TerminalWorkspace } from '../src/core/terminalWorkspace'

// Use real, isolated OS children while replacing only the taskkill result.
// The failure is delivered before the PTY's owned process exits.
const fixture = String.raw`
const cp = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const ts = require('typescript')
require.extensions['.ts'] = (module, file) => module._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText, file)

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-owned-pty-'))
const run = () => cp.spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { cwd: dir, stdio: 'ignore', windowsHide: true })
const owned = run()
const foreign = run()
const live = (child) => { try { process.kill(child.pid, 0); return true } catch { return false } }
const originalExecFile = cp.execFile
cp.execFile = (file, args, options, callback) => {
  if (file === 'taskkill' && args[1] === String(owned.pid)) {
    queueMicrotask(() => callback(Object.assign(new Error('owned tree stop failed'), { code: 1 })))
    return
  }
  return originalExecFile(file, args, options, callback)
}

const { TerminalManager } = require('./src/core/terminal.ts')
const manager = new TerminalManager(() => ({
  pid: owned.pid,
  onExit(callback) { owned.once('exit', () => callback({ exitCode: 0 })); return { dispose() {} } },
  onData() { return { dispose() {} } },
  write() {}, resize() {}, kill() {
    if (process.argv[1] === 'throw') throw new Error('PTY native close failed')
  } // The PTY exit is released below.
}), { onData() {}, onExit() {} })

const messages = (error) => error instanceof AggregateError
  ? [error.message, ...error.errors.flatMap(messages)] : [error instanceof Error ? error.message : String(error)]
const settled = (promise, mark) => promise.then(() => mark('resolved'), (error) => mark(messages(error).join(': ')))
;(async () => {
  try {
    const tab = manager.create('shell', dir)
    let firstState = 'pending', drainState = 'pending'
    const first = settled(manager.kill(tab.id), (state) => { firstState = state })
    const drain = settled(manager.killAll(), (state) => { drainState = state })
    await new Promise((resolve) => setImmediate(resolve)) // taskkill has already rejected.
    const before = { firstState, drainState, ownedAlive: live(owned), foreignAlive: live(foreign) }
    owned.kill()
    await Promise.all([first, drain])
    console.log(JSON.stringify({ before, after: { firstState, drainState, ownedAlive: live(owned), foreignAlive: live(foreign) } }))
  } finally {
    if (live(owned)) owned.kill()
    if (live(foreign)) foreign.kill()
    await Promise.all([owned, foreign].map((child) => child.exitCode === null && child.signalCode === null
      ? new Promise((resolve) => child.once('exit', resolve)) : Promise.resolve()))
    fs.rmdirSync(dir)
  }
})().catch((error) => { console.error(error); process.exitCode = 1 })
`

describe.skipIf(process.platform !== 'win32')('Windows owned terminal close barrier', () => {
  it.each(['normal', 'throw'])('waits for the owned PTY exit after taskkill or PTY kill fails (%s)', (mode) => {
    const output = execFileSync(process.execPath, ['-e', fixture, mode], { cwd: process.cwd(), encoding: 'utf8', timeout: 15_000 })
    const result = JSON.parse(output.trim()) as {
      before: { firstState: string; drainState: string; ownedAlive: boolean; foreignAlive: boolean }
      after: { firstState: string; drainState: string; ownedAlive: boolean; foreignAlive: boolean }
    }
    expect(result.before).toEqual({ firstState: 'pending', drainState: 'pending', ownedAlive: true, foreignAlive: true })
    expect(result.after.firstState).toContain('owned tree stop failed')
    expect(result.after.drainState).toContain('owned tree stop failed')
    if (mode === 'throw') expect(result.after.firstState).toContain('PTY native close failed')
    expect(result.after.ownedAlive).toBe(false)
    expect(result.after.foreignAlive).toBe(true)
  })
})

it('keeps a corrupt state error inside AggregateError without exposing its contents in the cleanup message', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-close-message-'))
  const file = path.join(dir, 'tabs.json')
  let exit: (event: { exitCode: number }) => void = () => {}
  const spawn = (() => ({
    pid: 1, cols: 100, rows: 30, process: 'shell', handleFlowControl: false,
    onData: () => ({ dispose() {} }),
    onExit: (callback: typeof exit) => { exit = callback; return { dispose() {} } },
    write() {}, resize() {}, clear() {}, kill() { queueMicrotask(() => exit({ exitCode: 0 })) }, pause() {}, resume() {}
  } satisfies IPty)) as typeof import('node-pty').spawn
  const workspace = new TerminalWorkspace(file, { projectDir: dir, dataRoot: path.join(dir, 'docs') }, spawn, { onData() {}, onExit() {} })
  try {
    const tab = workspace.create('shell', { name: 'test', driftIntervalDays: 7, reminderTime: '09:00' })
    await fs.writeFile(path.join(`${file}.sessions`, tab.id, 'state.json'), '{"secret":"PRIVATE_MARKER"')
    const error = await workspace.kill(tab.id).then(() => undefined, (failure: unknown) => failure)
    expect(error).toBeInstanceOf(AggregateError)
    expect((error as AggregateError).errors[0]).toBeInstanceOf(SyntaxError)
    expect((error as AggregateError).message).toContain('상태 동결: 터미널 상태 JSON 구문 오류')
    expect((error as AggregateError).message).not.toContain('PRIVATE_MARKER')
  } finally {
    await workspace.suspend().catch(() => {})
    if (!path.resolve(dir).startsWith(`${path.resolve(os.tmpdir())}${path.sep}`)) throw new Error('테스트 임시 경로가 아닙니다')
    await fs.rm(dir, { recursive: true, force: true })
  }
})
