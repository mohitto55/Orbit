import { promises as fs } from 'fs'
import path from 'path'
import { createServer } from 'http'
import type { AddressInfo } from 'net'
import { spawn } from 'node-pty'
import { expect, it, vi } from 'vitest'
import { TerminalWorkspace } from '../src/core/terminalWorkspace'
import { PipelineRunner, taskText } from '../src/core/pipeline'
import type { TerminalActivity } from '../src/core/terminal'
import { tempDir } from './helpers'

it.skipIf(!process.env.ORBIT_ACTIVITY_SMOKE).each([
  { kind: 'codex', mode: 'manual' }, { kind: 'claude', mode: 'manual' }, { kind: 'shell', mode: 'manual' },
  { kind: 'codex', mode: 'automation' }, { kind: 'codex', mode: 'missing-notify' },
  { kind: 'codex', mode: 'task-format' }, { kind: 'claude', mode: 'task-format' }
] as const)('[TE-F03-AC1] 실제 $kind 터미널에서 $mode 작업의 시작·종료·읽음 상태를 감지한다', async ({ kind, mode }) => {
  const root = await tempDir(`orbit-activity-${kind}-`)
  const codexHome = path.join(root, 'codex')
  await fs.mkdir(codexHome)
  const cwd = await fs.realpath(root)
  const requests: unknown[] = []
  const submittedRequests = new Set<string>()
  const texts = (value: unknown): string[] => typeof value === 'string' ? [value] : Array.isArray(value) ? value.flatMap(texts) : value && typeof value === 'object' ? Object.values(value).flatMap(texts) : []
  // 로컬 고정 응답만 사용한다. 실제 모델이나 사용자 계정으로 요청하지 않는다.
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk: Buffer) => { body += chunk.toString() })
    request.on('end', () => {
      if (body) { try { requests.push(JSON.parse(body)) } catch { /* 모델 외의 요청 */ } }
      if (!request.url?.includes('responses') && !request.url?.includes('messages')) {
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end('{}')
        return
      }
      const requestId = mode !== 'manual' ? [...body.matchAll(/<!-- orbit-request:([a-f0-9-]{36}) -->/g)].at(-1)?.[1] : undefined
      // Claude first makes a tool-free warmup request; only the actual turn can call MCP.
      const tools = (JSON.parse(body) as { tools?: unknown[] }).tools
      const complete = !!requestId && !!tools?.length && !submittedRequests.has(requestId)
      if (complete) submittedRequests.add(requestId)
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (request.url.includes('messages')) {
        const emit = (type: string, data: object) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
        emit('message_start', { message: { id: 'msg_orbit', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } })
        setTimeout(() => {
          if (complete) {
            emit('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'tool_orbit_task', name: 'mcp__orbit__complete_task', input: {} } })
            emit('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ request_id: requestId, output: 'Orbit activity complete.' }) } })
          } else {
            emit('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
            emit('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Orbit activity complete.' } })
          }
          emit('content_block_stop', { index: 0 })
          emit('message_delta', { delta: { stop_reason: complete ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } })
          emit('message_stop', {})
          response.end()
        }, 800)
        return
      }
      const message = complete
        ? { id: 'call_orbit_task', type: 'function_call', call_id: 'call_orbit_task', namespace: 'mcp__orbit', name: 'complete_task', arguments: JSON.stringify({ request_id: requestId, output: 'Orbit activity complete.' }), status: 'completed' }
        : { id: 'msg_orbit', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Orbit activity complete.', annotations: [] }] }
      response.write(`data: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_orbit', status: 'in_progress', output: [] } })}\n\n`)
      setTimeout(() => {
        response.write(`data: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: message })}\n\n`)
        response.end(`data: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_orbit', status: 'completed', output: [message], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } })}\n\n`)
      }, 300)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  await fs.writeFile(path.join(codexHome, 'config.toml'), `model = "orbit-probe"\nmodel_provider = "orbit_probe"\n[model_providers.orbit_probe]\nname = "OrbitProbe"\nbase_url = "http://127.0.0.1:${port}"\nwire_api = "responses"\nrequires_openai_auth = false\n[features]\nplugins = false\n[projects.${JSON.stringify(process.platform === 'win32' ? cwd.toLowerCase() : cwd)}]\ntrust_level = "trusted"\n`)
  vi.stubEnv('CODEX_HOME', codexHome)
  const claudeHome = path.join(root, 'claude')
  await fs.mkdir(claudeHome)
  await fs.writeFile(path.join(claudeHome, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, theme: 'dark', projects: { [cwd.replaceAll('\\', '/')]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } }))
  vi.stubEnv('CLAUDE_CONFIG_DIR', claudeHome)
  vi.stubEnv('ANTHROPIC_BASE_URL', `http://127.0.0.1:${port}`)
  vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'orbit-probe')
  vi.stubEnv('ANTHROPIC_API_KEY', '')
  const activity: TerminalActivity[] = []
  const submittedPrompts: string[] = []
  let output = ''
  const settings = { name: 'activity native', driftIntervalDays: 7, reminderTime: '09:00' }
  const workspace = new TerminalWorkspace(path.join(root, 'workspace.json'), { projectDir: cwd, dataRoot: path.join(root, 'docs') }, spawn, {
    onData(id, data) {
      output = (output + data).slice(-200000)
      if (data.includes('\x1b[6n')) workspace.write(id, '\x1b[1;1R')
      if (data.includes('\x1b]10;?')) workspace.write(id, '\x1b]10;rgb:ffff/ffff/ffff\x1b\\')
      if (data.includes('\x1b]11;?')) workspace.write(id, '\x1b]11;rgb:0000/0000/0000\x1b\\')
    },
    onChange(info) { if (info.activity && activity.at(-1) !== info.activity) activity.push(info.activity); queueMicrotask(() => runner.terminalChanged()) },
    onAgentDone: (id, source, requestId) => runner.agentDone(id, false, source === 'mcp' ? requestId : undefined),
    onAgentError: (id, message) => runner.terminalFailed(id, message),
    onExit() {}
  })
  const runner = new PipelineRunner({
    createTerminal: (kind) => workspace.open(kind, settings), hasTerminal: (id) => workspace.has(id), getTerminal: (id) => workspace.get(id),
    whenReady: (id) => workspace.whenReady(id), submit: (id, text) => { submittedPrompts.push(text); workspace.submit(id, text) }, runCommand: (id, text) => workspace.runCommand(id, text),
    beginOutputCapture: (id, text) => workspace.beginOutputCapture(id, text), readAgentOutput: (id) => workspace.readAgentOutput(id), captureRequestId: (id) => workspace.captureRequestId(id), endOutputCapture: (id) => workspace.endOutputCapture(id),
    completeTasks: async () => {}, emit() {}
  })
  try {
    const tab = workspace.create(kind, settings)
    await workspace.whenReady(tab.id)
    expect(workspace.state().tabs[0].activity).toBe('idle')
    activity.length = 0
    if (mode === 'task-format') {
      const prompt = taskText({ id: 'task-format', title: '서식 보존', body: '- 상위 불릿\n\t- 하위 불릿\n\t\t- 손자 불릿\n\n첫 문장\n둘째 문장\n\n\n마지막 문장' })
      runner.start({ id: 'format', title: 'Task 원문 전달', file: '', nodes: [{ id: 'work', kind, text: prompt, terminal: 'new', terminalInput: { tabId: tab.id } }], edges: [] })
      const received = kind === 'claude' ? prompt.replace(/\t/g, '    ') : prompt
      await vi.waitFor(() => expect(texts(requests).some((text) => text.includes(received))).toBe(true), { timeout: 20000 })
      expect(submittedPrompts).toHaveLength(1)
      expect(submittedPrompts[0]).toContain(prompt)
      await vi.waitFor(() => expect(runner.list()[0].status).toBe('done'), { timeout: 15000 })
      expect(submittedRequests.size).toBe(1)
    } else if (mode !== 'manual') {
      await vi.waitFor(() => expect(output).toContain('orbit-probe'), { timeout: 15000 })
      if (mode === 'missing-notify') await fs.writeFile(path.join(`${path.join(root, 'workspace.json')}.sessions`, tab.id, process.platform === 'win32' ? 'notify.ps1' : 'notify.sh'), process.platform === 'win32' ? '# notify intentionally omitted\n' : '#!/bin/sh\nexit 0\n')
      runner.start({ id: 'sequential', title: '연속 실행', file: '', nodes: ['first', 'second'].map((id) => ({ id, kind: 'codex', text: '한글·구현…검증 — 같은 요청', terminal: 'new', terminalInput: { tabId: tab.id } })), edges: [{ from: 'first', to: 'second' }] })
      await vi.waitFor(() => expect(runner.list()[0].status).toBe('done'), { timeout: 25000 })
      expect(Object.values(runner.list()[0].nodes).map((n) => n.output)).toEqual(['Orbit activity complete.', 'Orbit activity complete.'])
      await vi.waitFor(() => expect(activity).toEqual(['working', 'completed', 'working', 'completed']), { timeout: 15000 })
    } else if (kind !== 'shell') {
      if (kind === 'codex') await vi.waitFor(() => expect(output).toContain('orbit-probe'), { timeout: 15000 })
      workspace.write(tab.id, 'OrbitManualActivityProbe')
      await new Promise((resolve) => setTimeout(resolve, 500))
      workspace.write(tab.id, kind === 'codex' ? '\x05\r' : '\r')
    } else {
      workspace.write(tab.id, process.platform === 'win32' ? 'Start-Sleep -Milliseconds 250; echo OrbitManualActivityProbe\r' : 'sleep 0.25; echo OrbitManualActivityProbe\r')
    }
    await vi.waitFor(() => expect(activity).toContain('working'), { timeout: 15000 })
    await vi.waitFor(() => expect(workspace.state().tabs[0].activity).toBe('completed'), { timeout: 20000 })
    if (mode === 'manual') expect(activity).toEqual(['working', 'completed'])
    workspace.acknowledge(tab.id, workspace.state().tabs[0].activityRevision!)
    workspace.resize(tab.id, 101, 30)
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(workspace.state().tabs[0].activity).toBe('idle')
  } finally {
    await fs.writeFile(path.join(root, 'terminal-output.txt'), output)
    await fs.writeFile(path.join(root, 'activity.json'), JSON.stringify(activity))
    await fs.writeFile(path.join(root, 'runs.json'), JSON.stringify(runner.list()))
    if (mode === 'task-format') await fs.writeFile(path.join(root, 'requests.json'), JSON.stringify(requests))
    console.info('Terminal activity diagnostics:', root)
    await workspace.suspend()
    vi.unstubAllEnvs()
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}, 45000)
