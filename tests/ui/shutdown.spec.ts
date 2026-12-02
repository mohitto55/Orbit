import { test, expect, _electron } from '@playwright/test'
import { spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createProject } from '../../src/core/workspace'
import { shellQuote } from '../../src/core/terminalIntegration'
import { stopOwnedChild } from '../../src/main/ownedChild'

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

test('isolated Electron quit waits for its terminal tree and releases its executable', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-quit-'))
  const profile = path.join(root, 'profile'), home = path.join(root, 'home')
  await fs.mkdir(profile); await fs.mkdir(home)
  const project = await createProject(path.join(root, 'project'), 'Shutdown fixture')
  const bootstrap = path.join(root, 'launch.cjs')
  await fs.writeFile(bootstrap, `const { app } = require('electron');\napp.setPath('appData', ${JSON.stringify(profile)});\napp.setPath('userData', ${JSON.stringify(profile)});\napp.setPath('home', ${JSON.stringify(home)});\nrequire(${JSON.stringify(path.resolve('out/main/index.js'))});\n`)
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined && entry[0] !== 'ELECTRON_RUN_AS_NODE' && entry[0] !== 'ELECTRON_RENDERER_URL'))
  const foreign = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  const electron = await _electron.launch({ args: [bootstrap, '--no-sandbox'], env: { ...env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'), OPENAI_API_KEY: '', ANTHROPIC_API_KEY: '', CLAUDE_CODE_OAUTH_TOKEN: '' } })
  let ownedPid = 0
  try {
    const page = await electron.firstWindow()
    await page.evaluate((dir) => window.orbit.invoke('openProject', dir), project.projectDir)
    const tab = await page.evaluate(() => window.orbit.invoke('termCreate', 'shell')) as { id: string }
    const script = "console.log('ORBIT_CHILD:'+process.pid);setInterval(()=>{},1000)"
    const command = `${process.platform === 'win32' ? '& ' : ''}${shellQuote(process.execPath)} -e ${shellQuote(script)}\r`
    await page.evaluate(({ id, command }) => window.orbit.invoke('termWrite', id, command), { id: tab.id, command })
    await expect.poll(async () => {
      const state = await page.evaluate(() => window.orbit.invoke('termState')) as { tabs: { id: string; output: string }[] }
      ownedPid = Number(state.tabs.find((item) => item.id === tab.id)?.output.match(/ORBIT_CHILD:(\d+)/)?.[1] ?? 0)
      return ownedPid
    }, { timeout: 10000 }).toBeGreaterThan(4)
    expect(alive(ownedPid)).toBe(true)
    expect(alive(foreign.pid!)).toBe(true)
    const exe = await electron.evaluate(() => process.execPath)
    const closed = electron.waitForEvent('close')
    await electron.evaluate(({ app }) => { app.quit() })
    await closed
    await expect.poll(() => alive(ownedPid), { timeout: 5000 }).toBe(false)
    expect(alive(foreign.pid!)).toBe(true)
    const renamed = `${exe}.orbit-lock-probe`
    await fs.rename(exe, renamed)
    await fs.rename(renamed, exe)
  } finally {
    await stopOwnedChild(foreign)
    if (ownedPid && alive(ownedPid)) throw new Error(`Owned fixture process survived Electron quit: ${ownedPid}`)
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})
