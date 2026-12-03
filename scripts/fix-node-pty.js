// node-pty 1.1.0의 macOS 미리 빌드된 spawn-helper가 실행 권한 없이 배포된다.
// 그대로 두면 macOS에서 터미널을 열 때 "posix_spawnp failed"로 실패하므로, 설치 후 권한을 준다.
const fs = require('fs')
const path = require('path')

// node-pty 1.1.0 can query a dead ConPTY shell by bare PID five seconds after
// kill(). Orbit already stops its owned Windows process tree first. Keep the
// native handle cleanup, but never signal a PID after node-pty observed exit.
const ptyRoot = path.join(__dirname, '..', 'node_modules', 'node-pty')
const version = JSON.parse(fs.readFileSync(path.join(ptyRoot, 'package.json'), 'utf8')).version
if (version !== '1.1.0') throw new Error(`node-pty lifecycle patch needs review for version ${version}`)
const agent = path.join(ptyRoot, 'lib', 'windowsPtyAgent.js')
let source = fs.readFileSync(agent, 'utf8')
function replaceExact(before, after, label) {
  if (source.includes(after)) return
  if (source.split(before).length !== 2) throw new Error(`node-pty lifecycle patch signature changed: ${label}`)
  source = source.replace(before, after)
}
replaceExact(
  `                this._getConsoleProcessList().then(function (consoleProcessList) {
                    consoleProcessList.forEach(function (pid) {`,
  `                if (this._exitCode === undefined) this._getConsoleProcessList().then(function (consoleProcessList) {
                    if (_this._exitCode !== undefined) return;
                    consoleProcessList.forEach(function (pid) {`,
  'retired PID guard'
)
replaceExact(
  `        this._outSocket.destroy();
    };
    return WindowsPtyAgent;`,
  `        this._outSocket.destroy();
        this._conoutSocketWorker.dispose();
    };
    return WindowsPtyAgent;`,
  'natural-exit worker disposal'
)
replaceExact(
  `                // Something went wrong, just send back the shell PID
                agent.kill();
                resolve([_this._innerPid]);`,
  `                // The console query timed out; a bare PID may now belong to someone else.
                agent.kill();
                resolve([]);`,
  'console query timeout'
)
replaceExact(
  `        this._conoutSocketWorker = new windowsConoutConnection_1.ConoutConnection(term.conout, this._useConptyDll);`,
  `        this._conoutSocketWorker = new windowsConoutConnection_1.ConoutConnection(term.conout, this._useConptyDll);
        if (this._useConptyDll) this._outSocket.once('close', function () { _this._conoutSocketWorker.dispose(); });`,
  'bundled ConPTY output worker disposal'
)
fs.writeFileSync(agent, source)

for (const arch of ['darwin-arm64', 'darwin-x64']) {
  const file = path.join(__dirname, '..', 'node_modules', 'node-pty', 'prebuilds', arch, 'spawn-helper')
  try {
    fs.chmodSync(file, 0o755)
  } catch {
    // 없는 플랫폼은 건너뛴다
  }
}
