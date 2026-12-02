import { execFileSync, spawn } from 'child_process'
import { promises as fs } from 'fs'
import path from 'path'
import { expect, it, vi } from 'vitest'
import { MCP_COMPLETE_TOOL, MCP_SERVER_NAME, MCP_SUBMIT_TOOL, beginOutputCapture, endOutputCapture, freezeTerminalIntegration, prepareTerminalIntegration, readAgentError, readAgentOutput, readCliLaunch, resumeOptions, shellQuote, takeAgentSignals } from '../src/core/terminalIntegration'
import { tempDir } from './helpers'

it('[TE-F01-AC8] 수동 CLI 실행 인자와 Claude SessionStart의 ID만 기록하고 앱 종료 후 늦게 오는 종료 신호는 무시한다', async () => {
  const dir = await tempDir('orbit-integration-')
  const cwd = await fs.realpath(dir)
  const integration = prepareTerminalIntegration(dir, 'shell', dir)
  const run = (args: string[], input?: string) => execFileSync(process.execPath, [integration.env.ORBIT_BRIDGE, ...args], { cwd: dir, env: { ...process.env, ...integration.env }, input, encoding: 'utf8' })
  run(['start', 'claude', '--model', 'sonnet'])
  expect(readCliLaunch(dir)).toMatchObject({ kind: 'claude', args: ['--model', 'sonnet'], running: true })
  expect(await fs.realpath(readCliLaunch(dir)!.cwd)).toBe(cwd)
  run(['hook'], JSON.stringify({ session_id: '11111111-2222-3333-4444-555555555555', cwd: dir, transcript_path: 'do-not-read.jsonl', source: 'resume' }))
  expect(readCliLaunch(dir)?.sessionId).toBe('11111111-2222-3333-4444-555555555555')
  expect(await fs.readFile(path.join(dir, 'state.json'), 'utf8')).not.toContain('transcript_path')
  freezeTerminalIntegration(dir)
  run(['stop'])
  expect(readCliLaunch(dir)?.running).toBe(true)
  prepareTerminalIntegration(dir, 'shell', dir)
  run(['stop']) // 이전 셸의 지연 콜백은 새 실행 상태도 덮어쓰지 못한다.
  expect(readCliLaunch(dir)).toBeUndefined()
})

it('an old MCP configuration cannot attach to a reopened terminal generation', async () => {
  const dir = await tempDir('orbit-mcp-generation-')
  const first = prepareTerminalIntegration(dir, 'codex', dir)
  const old = JSON.parse(await fs.readFile(first.claudeMcp, 'utf8')) as { mcpServers: { orbit: { args: string[] } } }
  freezeTerminalIntegration(dir)
  const next = prepareTerminalIntegration(dir, 'codex', dir)
  expect(next.env.ORBIT_TERMINAL_GENERATION).not.toBe(first.env.ORBIT_TERMINAL_GENERATION)
  const input = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n'
  const late = execFileSync(process.execPath, old.mcpServers.orbit.args, { input, encoding: 'utf8', timeout: 3000 })
  expect(late).toBe('')
})

it('재개 명령은 사용자 실행 옵션을 보존하되 프롬프트·이전 ID·중복 옵션을 다시 전달하지 않는다', () => {
  expect(resumeOptions(['resume', 'old-id', '--yolo', '--profile', 'work', 'a prompt [', '--model=gpt-test'])).toEqual(['--yolo', '--profile', 'work', '--model=gpt-test'])
  expect(resumeOptions(['--yolo', '--model', 'old-model'], 'codex --yolo --model new-model resume id')).toEqual([])
})

it.skipIf(process.platform !== 'win32').each(['plain', "한글 폴더's"])('[DM-F02-AC15] Windows PowerShell에서 %s 경로의 notify와 Orbit MCP 설정을 큰따옴표 손실 없이 전달한다', async (folder) => {
  const root = await tempDir('orbit-codex-arguments-')
  const dir = path.join(root, folder), bin = path.join(root, 'bin')
  await fs.mkdir(bin)
  const integration = prepareTerminalIntegration(dir, 'shell', root)
  const capture = path.join(root, 'capture.cjs'), result = path.join(root, 'args.json')
  await fs.writeFile(capture, "require('fs').writeFileSync(process.env.ORBIT_ARG_RESULT, JSON.stringify(process.argv.slice(2)))")
  // npm의 codex.ps1처럼 네이티브 실행 파일로 인자를 넘기는 경로를 실제 PowerShell로 검증한다.
  await fs.writeFile(path.join(bin, 'codex.ps1'), '& $env:ORBIT_NODE $env:ORBIT_ARG_CAPTURE @args')
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
  const env = { ...process.env, ...integration.env, [pathKey]: `${bin}${path.delimiter}${process.env[pathKey] ?? ''}`, ORBIT_ARG_CAPTURE: capture, ORBIT_ARG_RESULT: result }
  const script = `${integration.init}\ncodex --no-daemon -c ${shellQuote(integration.codexNotify)} -c ${shellQuote(integration.codexMcp)}`
  // Windows CI에서 첫 PowerShell 기동은 기본 테스트 제한(5초)보다 오래 걸릴 수 있다.
  execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { env, cwd: root, stdio: 'pipe', timeout: 15000 })
  const args = JSON.parse(await fs.readFile(result, 'utf8')) as string[]
  expect(args.filter((arg) => arg.startsWith('notify='))).toEqual([integration.codexNotify, integration.codexNotify])
  expect(args.find((arg) => arg.startsWith('mcp_servers.orbit='))).toBe(integration.codexMcp)
  const manual = `${integration.init}\ncodex --no-daemon`
  execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(manual, 'utf16le').toString('base64')], { env, cwd: root, stdio: 'pipe', timeout: 15000 })
  expect(JSON.parse(await fs.readFile(result, 'utf8'))).toContain(integration.codexMcp)
}, 20000)

it('[TE-F03-AC1] 한 번의 폴링 사이에 끝난 작업과 다음 작업의 시작 신호를 시간순으로 받는다', async () => {
  const dir = await tempDir('orbit-activity-signals-')
  const integration = prepareTerminalIntegration(dir, 'claude', dir)
  const settings = JSON.parse(await fs.readFile(integration.claudeSettings, 'utf8')) as { hooks: Record<string, { hooks: { command: string }[] }[]> }
  expect(settings.hooks.UserPromptSubmit[0].hooks[0].command).toContain('agent.working')
  const failureCommand = settings.hooks.StopFailure[0].hooks[0].command
  const failureScript = process.platform === 'win32' ? Buffer.from(failureCommand.split(' -EncodedCommand ')[1], 'base64').toString('utf16le') : failureCommand
  expect(failureScript).toContain('failed')
  const failed = () => execFileSync(process.execPath, [integration.env.ORBIT_BRIDGE, 'failed'], { cwd: dir, env: { ...process.env, ...integration.env }, input: '{}', encoding: 'utf8' })
  failed()
  expect(takeAgentSignals(dir)).toEqual(['idle']) // 기존 일반 세션은 실패 신호를 유지한다.
  beginOutputCapture(dir, '그래프 작업')
  failed()
  expect(takeAgentSignals(dir)).toEqual([]) // 새 MCP 요청은 StopFailure만으로 끝내지 않는다.
  await fs.writeFile(path.join(dir, 'agent.done'), 'done')
  await fs.writeFile(path.join(dir, 'agent.working'), 'working')
  await fs.utimes(path.join(dir, 'agent.done'), 1, 1)
  await fs.utimes(path.join(dir, 'agent.working'), 2, 2)
  expect(takeAgentSignals(dir)).toEqual(['done', 'working'])
  expect(takeAgentSignals(dir)).toEqual([])
})

interface McpReply { result?: { isError?: boolean; content?: { text: string }[] } }

function callMcp(args: string[], env: NodeJS.ProcessEnv, request: object, timeoutMs = 3000): Promise<McpReply> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env, stdio: ['pipe', 'pipe', 'pipe'] })
    let output = '', error = '', reply: McpReply | undefined
    const timer = setTimeout(() => { child.kill(); reject(new Error(`MCP 응답 시간 초과: ${error}`)) }, timeoutMs)
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk
      const end = output.indexOf('\n')
      if (end < 0 || reply) return
      try { reply = JSON.parse(output.slice(0, end)) as McpReply; child.stdin.end() }
      catch (cause) { child.kill(); reject(cause) }
    })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { error += chunk })
    child.once('error', (cause) => { clearTimeout(timer); reject(cause) })
    child.once('exit', (code) => {
      clearTimeout(timer)
      if (reply) resolve(reply)
      else reject(new Error(`MCP가 응답 없이 종료됐습니다 (${code}): ${error || output}`))
    })
    child.stdin.write(JSON.stringify(request) + '\n')
  })
}

it('그래프 출력 구조는 orbit MCP 서버의 submit_output으로 받고, 틀린 제출은 고칠 곳을 돌려준다', async () => {
  const dir = await tempDir('orbit-mcp-')
  const integration = prepareTerminalIntegration(dir, 'claude', dir)
  const config = JSON.parse(await fs.readFile(integration.claudeMcp, 'utf8'))
  const server = config.mcpServers[MCP_SERVER_NAME]
  expect(JSON.parse(await fs.readFile(integration.claudeSettings, 'utf8')).permissions.allow).toEqual(['submit_output', 'complete_task', 'list_peers', 'send_message', 'receive_messages'].map((tool) => `mcp__${MCP_SERVER_NAME}__${tool}`))
  expect(integration.codexMcp).toMatch(/^mcp_servers\.orbit=\{command=".+",args=\[".+mcp\.cjs",".+","[a-f0-9-]{36}"\],env=\{ELECTRON_RUN_AS_NODE="1"\}\}$/)
  expect(server.args[2]).toBe(integration.env.ORBIT_TERMINAL_GENERATION)
  const schema = JSON.stringify({ type: 'object', properties: { title: { type: 'string', description: '' }, count: { type: 'number', description: '' } }, required: ['title', 'count'], additionalProperties: false })
  let requestId = 'missing'
  const call = (id: number, result: unknown, request_id = requestId) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: MCP_SUBMIT_TOOL, arguments: { request_id, result } } })
  const rpc = (messages: object[]) => execFileSync(process.execPath, server.args, { env: { ...process.env, ...server.env }, input: messages.map((m) => JSON.stringify(m)).join('\n') + '\n', encoding: 'utf8' })
    .trim().split('\n').map((line) => JSON.parse(line))

  // 수집 중인 요청이 없으면 제출을 받지 않는다
  expect(rpc([call(1, { title: 'a', count: 1 })])[0].result.isError).toBe(true)
  beginOutputCapture(dir, '할 일', undefined, undefined, schema)
  requestId = JSON.parse(await fs.readFile(path.join(dir, 'capture.json'), 'utf8')).requestId
  const [init, list, wrong, extra, ok] = rpc([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    call(3, { title: 'a', count: '1' }),
    call(4, { title: 'a', count: 1, more: true }),
    call(5, JSON.stringify({ title: '완료', count: 2 }))
  ])
  expect(init.result.capabilities.tools).toEqual({})
  expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual([MCP_SUBMIT_TOOL, MCP_COMPLETE_TOOL, 'list_peers', 'send_message', 'receive_messages'])
  expect(wrong.result).toMatchObject({ isError: true })
  expect(wrong.result.content[0].text).toContain('필드 "count": Number이 필요하지만 String입니다')
  expect(extra.result.content[0].text).toContain('정의하지 않은 필드 "more"')
  expect(ok.result.isError).toBeUndefined()

  // 성공한 MCP 제출만으로 논리 작업이 완료된다. 최종 메시지·Stop 훅은 선택적이다.
  expect(JSON.parse(readAgentOutput(dir)!)).toEqual({ title: '완료', count: 2 })
  await fs.writeFile(path.join(dir, 'agent-output.json'), JSON.stringify({ requestId, error: '최종 응답을 수집하지 못했습니다' }))
  expect(readAgentError(dir)).toBeUndefined()
  expect(JSON.parse(readAgentOutput(dir)!)).toEqual({ title: '완료', count: 2 })
  // 다음 요청에는 지난 제출이 남지 않는다
  beginOutputCapture(dir, '다음', undefined, undefined, schema)
  const next = JSON.parse(await fs.readFile(path.join(dir, 'capture.json'), 'utf8')).requestId
  expect(rpc([call(6, { title: '늦음', count: 8 }, requestId)])[0].result.isError).toBe(true)
  expect(readAgentOutput(dir)).toBeUndefined()
  await fs.writeFile(path.join(dir, 'agent-output.json'), JSON.stringify({ requestId: next, output: '{"title":"b","count":3}' }))
  expect(readAgentOutput(dir)).toBeUndefined() // 새 그래프 요청은 Stop/notify 본문으로 끝내지 않는다.
  const legacy = JSON.parse(await fs.readFile(path.join(dir, 'capture.json'), 'utf8')) as Record<string, unknown>
  delete legacy.protocol
  await fs.writeFile(path.join(dir, 'capture.json'), JSON.stringify(legacy))
  expect(readAgentOutput(dir)).toBe('{"title":"b","count":3}')
})

it('같은 터미널의 이전 요청과 중복 제출은 새 요청을 끝내지 못하며 동시 제출은 하나만 채택한다', async () => {
  const dir = await tempDir('orbit-mcp-request-race-')
  const integration = prepareTerminalIntegration(dir, 'codex', dir)
  const server = (JSON.parse(await fs.readFile(integration.claudeMcp, 'utf8')) as { mcpServers: { orbit: { args: string[]; env: NodeJS.ProcessEnv } } }).mcpServers.orbit
  const env = { ...process.env, ...server.env }
  const schema = JSON.stringify({ type: 'object', properties: { title: { type: 'string' } }, required: ['title'], additionalProperties: false })
  const id = async () => (JSON.parse(await fs.readFile(path.join(dir, 'capture.json'), 'utf8')) as { requestId: string }).requestId
  const submit = (request_id: string, title: string) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: MCP_SUBMIT_TOOL, arguments: { request_id, result: { title } } } })
  beginOutputCapture(dir, '첫 작업', undefined, undefined, schema)
  const first = await id()
  expect((await callMcp(server.args, env, submit('wrong-id', '잘못된 요청'))).result?.isError).toBe(true)
  expect((await callMcp(server.args, env, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: MCP_COMPLETE_TOOL, arguments: { request_id: first, output: '구조 우회' } } })).result?.isError).toBe(true)
  expect(readAgentOutput(dir)).toBeUndefined()
  beginOutputCapture(dir, '둘째 작업', undefined, undefined, schema)
  const second = await id()
  expect(second).not.toBe(first)
  expect((await callMcp(server.args, env, submit(first, '늦은 첫 작업'))).result?.isError).toBe(true)
  const replies = await Promise.all([
    callMcp(server.args, env, submit(second, '첫 제출자')),
    callMcp(server.args, env, submit(second, '둘째 제출자'))
  ])
  expect(replies.filter((reply) => reply.result?.isError !== true)).toHaveLength(1)
  expect(replies.filter((reply) => reply.result?.isError === true)).toHaveLength(1)
  const winner = replies[0].result?.isError ? '둘째 제출자' : '첫 제출자'
  expect(JSON.parse(readAgentOutput(dir)!)).toEqual({ title: winner })
  expect((await callMcp(server.args, env, submit(first, '더 늦은 첫 작업'))).result?.isError).toBe(true)
  expect((await callMcp(server.args, env, submit(second, '중복'))).result?.isError).toBe(true)
  expect(JSON.parse(readAgentOutput(dir)!)).toEqual({ title: winner })
  endOutputCapture(dir)
  expect((await callMcp(server.args, env, submit(second, '취소 뒤 제출'))).result?.isError).toBe(true)
  expect(readAgentOutput(dir)).toBeUndefined()
})

it('출력 구조가 없는 작업은 complete_task의 문자열 응답으로 완료하고 submit_output 우회를 거부한다', async () => {
  const dir = await tempDir('orbit-mcp-plain-')
  const integration = prepareTerminalIntegration(dir, 'claude', dir)
  const server = (JSON.parse(await fs.readFile(integration.claudeMcp, 'utf8')) as { mcpServers: { orbit: { args: string[]; env: NodeJS.ProcessEnv } } }).mcpServers.orbit
  const env = { ...process.env, ...server.env }
  const id = async () => (JSON.parse(await fs.readFile(path.join(dir, 'capture.json'), 'utf8')) as { requestId: string }).requestId
  const call = (name: string, args: object) => callMcp(server.args, env, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  beginOutputCapture(dir, '평문 작업')
  const first = await id()
  expect((await call(MCP_SUBMIT_TOOL, { request_id: first, result: { text: '우회' } })).result?.isError).toBe(true)
  expect((await call(MCP_COMPLETE_TOOL, { request_id: first, output: 1 })).result?.isError).toBe(true)
  expect((await call(MCP_COMPLETE_TOOL, { request_id: first, output: '완료한 내용' })).result?.isError).toBeUndefined()
  expect(readAgentOutput(dir)).toBe('완료한 내용')
  beginOutputCapture(dir, '출력이 없는 작업')
  const second = await id()
  expect((await call(MCP_COMPLETE_TOOL, { request_id: first, output: '늦은 내용' })).result?.isError).toBe(true)
  expect((await call(MCP_COMPLETE_TOOL, { request_id: second, output: '' })).result?.isError).toBeUndefined()
  expect(readAgentOutput(dir)).toBe('')
})

it('숫자 범위를 넘는 JSON 결과는 완료하지 않고 같은 요청의 올바른 재제출을 받는다', async () => {
  const dir = await tempDir('orbit-mcp-number-')
  const integration = prepareTerminalIntegration(dir, 'codex', dir)
  const server = (JSON.parse(await fs.readFile(integration.claudeMcp, 'utf8')) as { mcpServers: { orbit: { args: string[]; env: NodeJS.ProcessEnv } } }).mcpServers.orbit
  const schema = JSON.stringify({ type: 'object', properties: { value: { type: 'number' } }, required: ['value'], additionalProperties: false })
  beginOutputCapture(dir, '숫자를 내세요', undefined, undefined, schema)
  const request_id = (JSON.parse(await fs.readFile(path.join(dir, 'capture.json'), 'utf8')) as { requestId: string }).requestId
  const call = (result: string) => callMcp(server.args, { ...process.env, ...server.env }, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: MCP_SUBMIT_TOOL, arguments: { request_id, result } } })
  expect((await call('{"value":1e309}')).result?.isError).toBe(true)
  expect(readAgentOutput(dir)).toBeUndefined()
  expect((await call('{"value":42}')).result?.isError).toBeUndefined()
  expect(JSON.parse(readAgentOutput(dir)!)).toEqual({ value: 42 })
})

it.each(['consumed', 'cancelled'] as const)('a prevalidated MCP caller loses its atomic link after the request is %s', async (retirement) => {
  const dir = await tempDir('orbit-mcp-retire-')
  const integration = prepareTerminalIntegration(dir, 'codex', dir)
  const server = (JSON.parse(await fs.readFile(integration.claudeMcp, 'utf8')) as { mcpServers: { orbit: { args: string[]; env: NodeJS.ProcessEnv } } }).mcpServers.orbit
  beginOutputCapture(dir, '작업')
  const request_id = (JSON.parse(await fs.readFile(path.join(dir, 'capture.json'), 'utf8')) as { requestId: string }).requestId
  const gate = path.join(dir, 'link-gate')
  const preload = path.join(dir, 'delay-link.cjs')
  await fs.writeFile(preload, `const fs=require('node:fs'); const link=fs.linkSync; fs.linkSync=function(from,to) { if (to.endsWith('mcp-output.'+process.env.ORBIT_TEST_REQUEST+'.json')) { fs.writeFileSync(process.env.ORBIT_TEST_GATE+'.ready','1'); const until=Date.now()+9000; while(Date.now()<until&&!fs.existsSync(process.env.ORBIT_TEST_GATE+'.release')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,8); } return link.call(this,from,to); };`)
  const request = (output: string) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: MCP_COMPLETE_TOOL, arguments: { request_id, output } } })
  const env = { ...process.env, ...server.env }
  const delayed = callMcp(server.args, { ...env, NODE_OPTIONS: `--require ${JSON.stringify(preload)}`, ORBIT_TEST_GATE: gate, ORBIT_TEST_REQUEST: request_id }, request('late'), 12000)
  try {
    await vi.waitFor(async () => expect(await fs.stat(`${gate}.ready`)).toBeDefined(), { timeout: 5000 })
    if (retirement === 'consumed') {
      expect((await callMcp(server.args, env, request('winner'), 10000)).result?.isError).toBeUndefined()
      expect(readAgentOutput(dir)).toBe('winner')
    }
    endOutputCapture(dir)
    await fs.writeFile(`${gate}.release`, '1')
    expect((await delayed).result?.isError).toBe(true)
    expect(readAgentOutput(dir)).toBeUndefined()
  } finally {
    await fs.writeFile(`${gate}.release`, '1')
  }
})
