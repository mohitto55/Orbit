// Spawn only test-owned Windows processes. This runs outside Vitest so ConPTY
// worker handles and a detached grandchild cannot keep the test runner alive.
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const cp = require('node:child_process')
const ts = require('typescript')
const { spawn: ptySpawn } = require('node-pty')

require.extensions['.ts'] = (module, file) => module._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText, file)
const { TerminalManager } = require(path.join(process.cwd(), 'src/core/terminal.ts'))
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))
const live = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
const area = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-owned-tree-'))
const key = path.basename(area)
const childProgram = path.join(area, 'children.cjs')
fs.writeFileSync(childProgram, `const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process');
const [role,dir,key]=process.argv.slice(2);
if(role==='attached'){const child=cp.spawn(process.execPath,[__filename,'detached',dir,key],{detached:true,stdio:'ignore',windowsHide:true});child.unref()}
fs.writeFileSync(path.join(dir,role+'.json'),JSON.stringify({pid:process.pid,ppid:process.ppid,key}));
setInterval(()=>{},60000)`)
const foreign = cp.spawn(process.execPath, [childProgram, 'foreign', area, key], { cwd: area, stdio: 'ignore', windowsHide: true })
const caseDir = path.join(area, 'case')
fs.mkdirSync(caseDir)
const readMarker = async (role, dir = caseDir) => {
  const file = path.join(dir, `${role}.json`)
  for (let i = 0; i < 400; i++) {
    try { const value = JSON.parse(fs.readFileSync(file, 'utf8')); if (value.key === key) return value }
    catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error }
    await sleep(25)
  }
  throw new Error(`test child did not start: ${role}`)
}
const quote = (value) => `'${value.replaceAll("'", "''")}'`
let rootPid = 0, treeDoneAt = 0, nativeCloseAt = 0, treeCode
const originalExecFile = cp.execFile
const originalKill = process.kill.bind(process)
let latePidKill = false, recorded
process.kill = (pid, signal) => {
  if (pid === rootPid && treeDoneAt && signal !== 0 && signal !== '0') {
    // Catch node-pty's delayed bare-PID fallback without risking a reused PID.
    latePidKill = true
    throw Object.assign(new Error('retired test PID'), { code: 'ESRCH' })
  }
  return originalKill(pid, signal)
}
process.on('beforeExit', () => { if (recorded) console.log(JSON.stringify({ ...recorded, latePidKill })) })
cp.execFile = (file, args, options, callback) => originalExecFile(file, args, options, (error, stdout, stderr) => {
  if (file === 'taskkill' && args[1] === String(rootPid)) { treeDoneAt = Date.now(); treeCode = error?.code ?? 0 }
  callback(error, stdout, stderr)
})
const manager = new TerminalManager((file, args, options) => {
  const pty = ptySpawn(file, args, { ...options, cwd: caseDir, env: {
    ...options.env, HOME: area, USERPROFILE: area, CODEX_HOME: area, CLAUDE_CONFIG_DIR: area,
    OPENAI_API_KEY: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: ''
  } })
  rootPid = pty.pid
  return {
    pid: pty.pid, onData: pty.onData.bind(pty), onExit: pty.onExit.bind(pty),
    write: pty.write.bind(pty), resize: pty.resize.bind(pty),
    kill() { nativeCloseAt = Date.now(); pty.kill() }
  }
}, { onData() {}, onExit() {} })

;(async () => {
  let attached, detached
  try {
    await readMarker('foreign', area)
    const tab = manager.create('shell', caseDir)
    manager.write(tab.id, `& ${[process.execPath, childProgram, 'attached', caseDir, key].map(quote).join(' ')}\r`)
    attached = await readMarker('attached')
    detached = await readMarker('detached')
    if (attached.ppid !== rootPid || detached.ppid !== attached.pid) throw new Error('child ancestry mismatch')
    const before = [rootPid, attached.pid, detached.pid].map(live)
    await manager.kill(tab.id)
    const after = [rootPid, attached.pid, detached.pid].map(live)
    recorded = { before, after, treeCode, treeDoneAt, nativeCloseAt, foreignAlive: live(foreign.pid) }
  } finally {
    await manager.killAll().catch(() => {})
    if (rootPid && live(rootPid)) await new Promise(resolve => originalExecFile('taskkill', ['/pid', String(rootPid), '/T', '/F'], { windowsHide: true }, () => resolve()))
    for (const marker of [attached, detached]) if (marker?.key === key && live(marker.pid)) process.kill(marker.pid)
    if (foreign.exitCode === null && foreign.signalCode === null) foreign.kill()
    if (foreign.exitCode === null && foreign.signalCode === null) await new Promise(resolve => foreign.once('exit', resolve))
    if (path.dirname(fs.realpathSync(area)).toLowerCase() !== fs.realpathSync(os.tmpdir()).toLowerCase()) throw new Error('unexpected test directory')
    fs.rmSync(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})().catch(error => { console.error(error); process.exitCode = 1 })
