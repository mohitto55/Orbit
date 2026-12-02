import { execFileSync } from 'child_process'
import { promises as fs, readFileSync } from 'fs'
import path from 'path'
import type { IPty } from 'node-pty'
import { afterEach, expect, it, vi } from 'vitest'
import { PipelineRunner, outputToken, type PipeNode, type Pipeline } from '../src/core/pipeline'
import { TerminalWorkspace } from '../src/core/terminalWorkspace'
import { tempDir } from './helpers'

const workspaces: TerminalWorkspace[] = []
afterEach(async () => {
  for (const workspace of workspaces.splice(0)) await workspace.suspend()
})

const readyTitle = '\x1b]0;11111111-2222-3333-4444-555555555555 | Ready\x1b\\'
const claudeReadyTitle = '\x1b]0;✳ finished\x07'
async function setup(continuation = false, third = false, kind: 'codex' | 'claude' = 'codex') {
  const root = await tempDir('orbit-mcp-handoff-')
  const file = path.join(root, 'workspace.json')
  const settings = { name: 'MCP handoff', driftIntervalDays: 7, reminderTime: '09:00' }
  const ptys = new Map<number, { emit: (data: string) => void }>()
  const spawn = vi.fn(() => {
    let data = (_value: string) => {}
    let exit = (_event: { exitCode: number }) => {}
    const pid = ptys.size + 1
    const pty = {
      pid, cols: 100, rows: 30, process: 'shell', handleFlowControl: false,
      write() {}, resize() {}, clear() {}, pause() {}, resume() {},
      kill() { queueMicrotask(() => exit({ exitCode: 0 })) },
      onData(listener: typeof data) { data = listener; return { dispose() {} } },
      onExit(listener: typeof exit) { exit = listener; return { dispose() {} } }
    }
    ptys.set(pid, { emit: (value) => data(value) })
    return pty as unknown as IPty
  }) as typeof import('node-pty').spawn
  let runner: PipelineRunner
  const workspace = new TerminalWorkspace(file, { projectDir: root, dataRoot: path.join(root, 'docs') }, spawn, {
    onData() {}, onExit(id) { runner?.terminalExit(id) },
    onChange() { queueMicrotask(() => runner?.terminalChanged()) },
    onAgentDone(id, source, requestId) { runner?.agentDone(id, false, source === 'mcp' ? requestId : undefined) }
  })
  workspaces.push(workspace)
  const sent: { id: string; text: string }[] = []
  runner = new PipelineRunner({
    createTerminal: async (kind, title) => ({ ...workspace.create(kind, settings, 100, 30, { title }), reused: false }),
    hasTerminal: (id) => workspace.has(id), getTerminal: (id) => workspace.get(id),
    whenReady: async () => {}, submit: (id, text) => { sent.push({ id, text }); workspace.submit(id, text) },
    runCommand: (id, command) => workspace.runCommand(id, command),
    beginOutputCapture: (id, prompt, schema, messages) => workspace.beginOutputCapture(id, prompt, schema, messages),
    readAgentOutput: (id) => workspace.readAgentOutput(id), captureRequestId: (id) => workspace.captureRequestId(id),
    endOutputCapture: (id) => workspace.endOutputCapture(id), completeTasks: async () => {}, emit() {}
  })
  const schema = JSON.stringify({ type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false })
  const graph: Pipeline = { id: 'handoff', title: 'MCP handoff', file: '', nodes: [
    { id: 'a', kind, text: '첫 작업', terminal: 'new', outputSchema: schema },
    { id: 'b', kind, text: '다음 작업', terminal: continuation ? 'continue' : 'new' },
    ...(third ? [{ id: 'c', kind, text: '마지막 작업', terminal: 'continue' } as PipeNode] : []),
    { id: 'print', kind: 'print', text: outputToken('a'), terminal: 'new' }
  ], edges: [{ from: 'a', to: 'b' }, ...(third ? [{ from: 'b', to: 'c' }] : []), { from: 'a', to: 'print' }] }
  const run = runner.start(graph)
  const request = (id: string) => workspace.captureRequestId(id)!
  const submit = (id: string, name: string, args: object) => {
    const config = JSON.parse(readFileSync(path.join(`${file}.sessions`, id, 'claude-mcp.json'), 'utf8')) as {
      mcpServers: { orbit: { command: string; args: string[]; env: Record<string, string> } }
    }
    const server = config.mcpServers.orbit
    const messages = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name, arguments: args } }
    ]
    const replies = execFileSync(server.command, server.args, {
      env: { ...process.env, ...server.env }, input: messages.map((message) => JSON.stringify(message)).join('\n') + '\n', encoding: 'utf8', timeout: 5000
    }).trim().split('\n').map((line) => JSON.parse(line))
    expect(replies[0].result.serverInfo.name).toBe('orbit')
    expect(replies[1].result.tools.some((tool: { name: string }) => tool.name === name)).toBe(true)
    return replies[2]
  }
  const bridge = (id: string, action: string, event: object) => {
    const dir = path.join(`${file}.sessions`, id)
    const state = JSON.parse(readFileSync(path.join(dir, 'state.json'), 'utf8')) as { generation: string }
    execFileSync(process.execPath, [path.join(dir, 'bridge.cjs'), action], {
      env: { ...process.env, ORBIT_TERMINAL_STATE: path.join(dir, 'state.json'), ORBIT_TERMINAL_GENERATION: state.generation },
      input: JSON.stringify(event), encoding: 'utf8', timeout: 5000
    })
  }
  return { root, file, workspace, runner, run, sent, ptys, request, submit, bridge }
}

it('generated MCP completes structured then plain pipeline nodes without Stop or notify hooks', async () => {
  const s = await setup()
  await vi.waitFor(() => expect(s.sent).toHaveLength(1))
  const first = s.sent[0], firstRequest = s.request(first.id)
  expect(s.submit(first.id, 'submit_output', { request_id: firstRequest, result: { answer: 'yes' } }).result.isError).toBeUndefined()
  await vi.waitFor(() => expect(s.sent).toHaveLength(2), { timeout: 2500 })
  expect(s.runner.list()[0].nodes.a).toMatchObject({ status: 'done', structuredOutput: { answer: 'yes' } })
  expect(s.runner.list()[0].nodes.print).toMatchObject({ status: 'done', output: JSON.stringify({ answer: 'yes' }, null, 2) })
  expect(s.workspace.get(first.id)?.activity).toBe('working')
  const second = s.sent[1]
  expect(second.id).not.toBe(first.id)
  expect(s.submit(second.id, 'complete_task', { request_id: s.request(second.id), output: 'plain answer' }).result.isError).toBeUndefined()
  await vi.waitFor(() => expect(s.runner.list()[0].status).toBe('done'), { timeout: 2500 })
  expect(s.runner.list()[0].nodes.b).toMatchObject({ status: 'done', output: 'plain answer' })
  for (const id of [first.id, second.id]) {
    const dir = path.join(`${s.file}.sessions`, id)
    expect(() => readFileSync(path.join(dir, 'agent-output.json'))).toThrow()
    expect(() => readFileSync(path.join(dir, 'agent.done'))).toThrow()
  }
})

it('early MCP completion waits for real CLI Ready before continuing on the same tab', async () => {
  const s = await setup(true)
  await vi.waitFor(() => expect(s.sent).toHaveLength(1))
  const first = s.sent[0], firstRequest = s.request(first.id)
  expect(s.submit(first.id, 'submit_output', { request_id: firstRequest, result: { answer: 'yes' } }).result.isError).toBeUndefined()
  await vi.waitFor(() => expect(s.runner.list()[0].nodes.a.status).toBe('done'), { timeout: 2500 })
  expect(s.sent).toHaveLength(1)
  expect(s.runner.list()[0].nodes.b.status).toBe('waiting')
  expect(s.runner.agentDone(first.id, false, firstRequest)).toBeNull() // stale callback after capture A ended
  s.ptys.get(1)!.emit(readyTitle)
  await vi.waitFor(() => expect(s.sent).toHaveLength(2), { timeout: 2500 })
  expect(s.sent[1].id).toBe(first.id)
  expect(s.request(first.id)).not.toBe(firstRequest)
  expect(s.runner.agentDone(first.id, false, firstRequest)).toBeNull() // delayed A callback cannot finish B
  expect(s.runner.list()[0].nodes.b.status).toBe('running')
  s.bridge(first.id, 'notify', { type: 'agent-turn-complete', 'thread-id': '11111111-2222-3333-4444-555555555555', 'input-messages': [first.text], 'last-assistant-message': 'old A' })
  s.bridge(first.id, 'failed', { hook_event_name: 'StopFailure', session_id: '11111111-2222-3333-4444-555555555555' })
  await new Promise((resolve) => setTimeout(resolve, 550))
  expect(s.runner.list()[0].nodes.b.status).toBe('running')
  expect(s.workspace.get(first.id)?.activity).toBe('working')
  expect(s.submit(first.id, 'complete_task', { request_id: firstRequest, output: 'late A' }).result.isError).toBe(true)
  expect(s.submit(first.id, 'complete_task', { request_id: s.request(first.id), output: 'B' }).result.isError).toBeUndefined()
  await vi.waitFor(() => expect(s.runner.list()[0].status).toBe('done'), { timeout: 2500 })
})

it('hooks before and after MCP cannot complete another request; cancellation retires its ID', async () => {
  const s = await setup()
  await vi.waitFor(() => expect(s.sent).toHaveLength(1))
  const first = s.sent[0], requestId = s.request(first.id)
  const dir = path.join(`${s.file}.sessions`, first.id)
  await fs.writeFile(path.join(dir, 'agent-output.json'), JSON.stringify({ requestId, output: '{"answer":"hook"}' }))
  await fs.writeFile(path.join(dir, 'agent.done'), 'done\n')
  await new Promise((resolve) => setTimeout(resolve, 550))
  expect(s.sent).toHaveLength(1)
  expect(s.runner.list()[0].nodes.a.status).toBe('running')
  expect(s.submit(first.id, 'submit_output', { request_id: requestId, result: { answer: 'mcp' } }).result.isError).toBeUndefined()
  await vi.waitFor(() => expect(s.sent).toHaveLength(2), { timeout: 2500 })
  expect(s.runner.list()[0].nodes.a).toMatchObject({ status: 'done', structuredOutput: { answer: 'mcp' } })
  expect(s.submit(first.id, 'submit_output', { request_id: requestId, result: { answer: 'late' } }).result.isError).toBe(true)
  await fs.writeFile(path.join(dir, 'agent.done'), 'done\n')
  await new Promise((resolve) => setTimeout(resolve, 550))
  expect(s.sent).toHaveLength(2)
  const second = s.sent[1], secondId = s.request(second.id)
  s.runner.stop(s.run.runId)
  expect(s.submit(second.id, 'complete_task', { request_id: secondId, output: 'late' }).result.isError).toBe(true)
  expect(s.runner.list()[0].status).toBe('stopped')
  expect(s.sent).toHaveLength(2)
})

it('late hooks after B receipt cannot release C until B reports its own Ready', async () => {
  const s = await setup(true, true)
  await vi.waitFor(() => expect(s.sent).toHaveLength(1))
  const id = s.sent[0].id
  expect(s.submit(id, 'submit_output', { request_id: s.request(id), result: { answer: 'A' } }).result.isError).toBeUndefined()
  await vi.waitFor(() => expect(s.runner.list()[0].nodes.a.status).toBe('done'), { timeout: 2500 })
  s.ptys.get(1)!.emit(readyTitle)
  await vi.waitFor(() => expect(s.sent).toHaveLength(2), { timeout: 2500 })
  expect(s.submit(id, 'complete_task', { request_id: s.request(id), output: 'B' }).result.isError).toBeUndefined()
  await vi.waitFor(() => expect(s.runner.list()[0].nodes.b.status).toBe('done'), { timeout: 2500 })
  expect(s.sent).toHaveLength(2)
  expect(s.runner.list()[0].nodes.c.status).toBe('waiting')
  s.bridge(id, 'notify', { type: 'agent-turn-complete', 'thread-id': '11111111-2222-3333-4444-555555555555', 'input-messages': [s.sent[0].text], 'last-assistant-message': 'old A' })
  s.bridge(id, 'failed', { hook_event_name: 'StopFailure', session_id: '11111111-2222-3333-4444-555555555555' })
  await new Promise((resolve) => setTimeout(resolve, 550))
  expect(s.sent).toHaveLength(2)
  expect(s.workspace.get(id)?.activity).toBe('working')
  s.ptys.get(1)!.emit(readyTitle)
  await vi.waitFor(() => expect(s.sent).toHaveLength(3), { timeout: 2500 })
  expect(s.sent[2].id).toBe(id)
})

it('a real Ready after the receipt but before its monitor poll does not leave the tab blocked', async () => {
  const s = await setup(true)
  await vi.waitFor(() => expect(s.sent).toHaveLength(1))
  const id = s.sent[0].id
  s.ptys.get(1)!.emit(readyTitle) // old initial idle is not this turn's completion
  expect(s.workspace.get(id)?.activity).toBe('working')
  expect(s.submit(id, 'submit_output', { request_id: s.request(id), result: { answer: 'A' } }).result.isError).toBeUndefined()
  s.ptys.get(1)!.emit(readyTitle) // arrives before the 500 ms receipt poll
  await vi.waitFor(() => expect(s.sent).toHaveLength(2), { timeout: 2500 })
  expect(s.sent[1].id).toBe(id)
  expect(s.runner.list()[0].nodes.b.status).toBe('running')
})

it('Claude ignores an old idle title before the MCP receipt and waits for a fresh idle', async () => {
  const s = await setup(true, false, 'claude')
  await vi.waitFor(() => expect(s.sent).toHaveLength(1))
  const id = s.sent[0].id
  s.ptys.get(1)!.emit(claudeReadyTitle) // startup/previous-turn title, before this receipt
  expect(s.workspace.get(id)?.activity).toBe('working')
  expect(s.submit(id, 'submit_output', { request_id: s.request(id), result: { answer: 'A' } }).result.isError).toBeUndefined()
  await vi.waitFor(() => expect(s.runner.list()[0].nodes.a.status).toBe('done'), { timeout: 2500 })
  expect(s.sent).toHaveLength(1)
  expect(s.runner.list()[0].nodes.b.status).toBe('waiting')
  s.ptys.get(1)!.emit(claudeReadyTitle)
  await vi.waitFor(() => expect(s.sent).toHaveLength(2), { timeout: 2500 })
})

it('Claude accepts a real idle after receipt even if it precedes the monitor poll', async () => {
  const s = await setup(true, false, 'claude')
  await vi.waitFor(() => expect(s.sent).toHaveLength(1))
  const id = s.sent[0].id
  expect(s.submit(id, 'submit_output', { request_id: s.request(id), result: { answer: 'A' } }).result.isError).toBeUndefined()
  s.ptys.get(1)!.emit(claudeReadyTitle)
  await vi.waitFor(() => expect(s.sent).toHaveLength(2), { timeout: 2500 })
  expect(s.sent[1].id).toBe(id)
})
