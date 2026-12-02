import { spawn } from 'child_process'
import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, expect, it, vi } from 'vitest'
import { createAiCheckApi, runAgent } from '../src/main/aiCheckApi'
import { probeAgentAccount } from '../src/main/agentAccountProbe'
import { stopOwnedChild } from '../src/main/ownedChild'
import type { AgentAccountStore } from '../src/main/agentAccountStore'
import type { AgentAccount } from '../src/core/agentAccounts'
import { newProject, tempDir } from './helpers'

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })
function alive(pid: number): boolean { try { process.kill(pid, 0); return true } catch { return false } }

it.skipIf(process.platform !== 'win32')('aborting a real account probe closes its nested child and preserves a foreign process', async () => {
  const dir = await tempDir('orbit-probe-close-'), pidFile = path.join(dir, 'child.pid'), script = path.join(dir, 'probe.cjs')
  await fs.writeFile(script, `const { spawn } = require('child_process'); const fs = require('fs'); const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); fs.writeFileSync(process.argv[2], String(child.pid)); setInterval(() => {}, 1000);`)
  const foreign = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  const account: AgentAccount = { id: 'probe-fixture', provider: 'codex', label: 'fixture', configDir: dir, enabled: true, minimumRemainingPercent: 0, blockWhenUnknown: false }
  const controller = new AbortController()
  const work = probeAgentAccount(account, { file: process.execPath, args: [script, pidFile] }, fetch, controller.signal)
  let ownedPid = 0
  try {
    await vi.waitFor(async () => { ownedPid = Number(await fs.readFile(pidFile, 'utf8')); expect(ownedPid).toBeGreaterThan(4) }, { timeout: 5000 })
    controller.abort()
    await expect(work).rejects.toThrow()
    await vi.waitFor(() => expect(alive(ownedPid)).toBe(false), { timeout: 5000 })
    expect(alive(foreign.pid!)).toBe(true)
  } finally {
    controller.abort()
    await work.catch(() => {})
    await stopOwnedChild(foreign)
    await fs.rm(dir, { recursive: true, force: true })
  }
}, 15000)

it.skipIf(process.platform !== 'win32')('aborting a non-PTY AI runner closes its fake CLI tree without a model request', async () => {
  const dir = await tempDir('orbit-ai-child-'), pidFile = path.join(dir, 'child.pid')
  await fs.writeFile(path.join(dir, 'codex.cmd'), `@echo off\r\n"${process.execPath}" "%~dp0fake.cjs"\r\n`)
  await fs.writeFile(path.join(dir, 'fake.cjs'), `const { spawn } = require('child_process'); const fs = require('fs'); const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); fs.writeFileSync(process.env.ORBIT_FIXTURE_PID_FILE, String(child.pid)); setInterval(() => {}, 1000);`)
  const foreign = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  const controller = new AbortController()
  const run = runAgent('codex', 'fixture only', dir, () => {}, { ...process.env, PATH: dir, ORBIT_FIXTURE_PID_FILE: pidFile }, controller.signal)
  let ownedPid = 0
  try {
    await vi.waitFor(async () => { ownedPid = Number(await fs.readFile(pidFile, 'utf8')); expect(ownedPid).toBeGreaterThan(4) }, { timeout: 5000 })
    controller.abort()
    await expect(run).rejects.toThrow('취소')
    await vi.waitFor(() => expect(alive(ownedPid)).toBe(false), { timeout: 5000 })
    expect(alive(foreign.pid!)).toBe(true)
  } finally {
    controller.abort()
    await run.catch(() => {})
    await stopOwnedChild(foreign)
    await fs.rm(dir, { recursive: true, force: true })
  }
}, 15000)

it('an AI account gate that settles after project disposal cannot launch a model', async () => {
  const dir = await tempDir('orbit-ai-gate-')
  vi.spyOn(os, 'homedir').mockReturnValue(dir)
  vi.stubEnv('PATH', dir) // Even a broken late-spawn path cannot reach a real model CLI.
  const ctx = await newProject()
  let release: (() => void) | undefined
  const gate = new Promise<void>((resolve) => { release = resolve })
  const check = vi.fn(async () => { await gate; return undefined })
  const account: AgentAccount = { id: 'fixture', provider: 'claude', label: 'fixture', configDir: dir, enabled: true, minimumRemainingPercent: 0, blockWhenUnknown: false }
  const api = createAiCheckApi({ send() {}, getCtx: async () => ctx, accounts: { resolve: async () => account, check } as unknown as AgentAccountStore })
  const run = api.aiCheckRun('claude')
  try {
    await vi.waitFor(() => expect(check).toHaveBeenCalledOnce(), { timeout: 5000 })
    const disposal = api.dispose()
    release?.()
    await disposal
    const result = await run
    expect(result.error).toContain('프로젝트가 닫혔습니다')
  } finally { release?.(); await api.dispose(); await fs.rm(dir, { recursive: true, force: true }) }
}, 15000)
