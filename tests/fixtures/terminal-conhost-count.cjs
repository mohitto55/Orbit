const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const pty = require('node-pty')

require.extensions['.ts'] = (module, file) => module._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText, file)
const { TerminalManager } = require(path.join(process.cwd(), 'src/core/terminal.ts'))
const dir = process.argv[2]
const marker = (name, value = '1') => fs.writeFileSync(path.join(dir, name), value)
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))
const wait = async (name) => {
  for (let i = 0; i < 800 && !fs.existsSync(path.join(dir, name)); i++) await sleep(20)
  if (!fs.existsSync(path.join(dir, name))) throw new Error(`test control timed out: ${name}`)
}
const manager = new TerminalManager((file, args, options) => pty.spawn(file, args, {
  ...options, env: { ...options.env, HOME: dir, USERPROFILE: dir, CODEX_HOME: dir, CLAUDE_CONFIG_DIR: dir,
    OPENAI_API_KEY: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '' }
}), { onData() {}, onExit() {} })
const childProgram = path.join(dir, 'child.cjs')
fs.writeFileSync(childProgram, "require('node:fs').writeFileSync(process.argv[2],String(process.pid));setTimeout(()=>process.exit(0),45000)")
const quote = (value) => `'${value.replaceAll("'", "''")}'`

;(async () => {
  try {
    marker('ready')
    for (let i = 0; i < 3; i++) {
      await wait(`open${i}`)
      const tab = manager.create('shell', dir)
      const childMarker = path.join(dir, `child${i}`)
      manager.write(tab.id, `& ${[process.execPath, childProgram, childMarker].map(quote).join(' ')}\r`)
      await wait(`child${i}`)
      marker(`live${i}`, String(tab.pid))
      await wait(`close${i}`)
      await manager.kill(tab.id)
      marker(`closed${i}`)
    }
    await wait('finish')
  } finally { await manager.killAll().catch(() => {}) }
})().catch(error => { console.error(error); process.exitCode = 1 })
