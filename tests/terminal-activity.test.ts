import { promises as fs, readFileSync } from 'fs'
import path from 'path'
import type { IPty } from 'node-pty'
import { afterEach, expect, it, vi } from 'vitest'
import { TerminalWorkspace } from '../src/core/terminalWorkspace'
import { encodeClaudeProjectDir } from '../src/core/drift'
import { tempDir } from './helpers'

const workspaces: TerminalWorkspace[] = []
afterEach(() => {
  for (const workspace of workspaces.splice(0)) workspace.suspend()
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

async function setup() {
  vi.useFakeTimers()
  const dir = await tempDir('terminal-activity-')
  vi.stubEnv('CODEX_HOME', path.join(dir, 'codex'))
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(dir, 'claude'))
  const file = path.join(dir, 'workspace.json')
  const ptys: (IPty & { emit: (data: string) => void; exit: () => void; launchCommand?: string })[] = []
  const spawn = vi.fn((...args: Parameters<typeof import('node-pty').spawn>) => {
    let onData: (data: string) => void = () => {}
    let onExit: (event: { exitCode: number }) => void = () => {}
    const launchPath = args[2].env?.ORBIT_AGENT_LAUNCH
    const pty = {
      pid: ptys.length + 1, cols: 100, rows: 30, process: 'shell', handleFlowControl: false,
      launchCommand: launchPath ? readFileSync(launchPath, 'utf8') : undefined,
      onData: (fn: typeof onData) => { onData = fn; return { dispose() {} } },
      onExit: (fn: typeof onExit) => { onExit = fn; return { dispose() {} } },
      emit: (data: string) => onData(data), exit: () => onExit({ exitCode: 0 }),
      write: vi.fn(), resize() {}, clear() {}, kill() {}, pause() {}, resume() {}
    }
    ptys.push(pty)
    return pty
  })
  const events = { onData() {}, onExit() {}, onChange: vi.fn(), onAgentDone: vi.fn(), onAgentError: vi.fn(), onCommandDone: vi.fn() }
  const create = () => {
    const workspace = new TerminalWorkspace(file, { projectDir: dir, dataRoot: path.join(dir, 'docs') }, spawn, events)
    workspaces.push(workspace)
    return workspace
  }
  const workspace = create()
  const settings = { name: 'activity', driftIntervalDays: 7, reminderTime: '09:00' }
  const state = (id: string) => workspace.state().tabs.find((tab) => tab.id === id)!
  const signal = async (id: string, name: string) => fs.writeFile(path.join(`${file}.sessions`, id, `agent.${name}`), 'signal\n')
  return { workspace, create, file, settings, ptys, state, signal, events, dir }
}

it('[TE-F03-AC1] [TE-F03-AC2] Codex의 상태 제목을 조각별로 받아 작업 중·완료를 알리고 일반 출력이나 중복 알림은 무시한다', async () => {
  const { workspace, settings, ptys, state, signal } = await setup()
  const tab = workspace.create('codex', settings, undefined, undefined, { title: '고정된 방 이름' })
  const emit = ptys[0].emit
  const title = (value: string) => `\x1b]0;11111111-2222-3333-4444-555555555555 | ${value}\x1b\\`
  emit(title('Ready'))
  expect(state(tab.id).activity).toBe('idle')
  const working = title('Working')
  for (const character of working) emit(character)
  expect(state(tab.id).activity).toBe('working')
  workspace.acknowledge(tab.id, state(tab.id).activityRevision!)
  expect(state(tab.id).activity).toBe('working')
  emit('일반 출력: Ready\r\n')
  expect(state(tab.id).activity).toBe('working')
  emit(title('Ready'))
  const completed = state(tab.id)
  expect(completed).toMatchObject({ activity: 'completed', title: '고정된 방 이름' })
  workspace.activate(tab.id)
  expect(state(tab.id).activity).toBe('completed') // 선택 상태 자체는 읽음 표시가 아니다.
  workspace.acknowledge(tab.id, completed.activityRevision!)
  emit('화면 다시 그리기')
  emit(title('Ready'))
  await signal(tab.id, 'done')
  await vi.advanceTimersByTimeAsync(500)
  expect(state(tab.id).activity).toBe('idle')
  emit(title('Thinking'))
  await signal(tab.id, 'done') // 앞 응답의 늦은 notify가 새 작업을 지우지 않는다.
  await vi.advanceTimersByTimeAsync(500)
  expect(state(tab.id).activity).toBe('working')
  emit(title('Ready'))
  workspace.acknowledge(tab.id, completed.activityRevision!)
  expect(state(tab.id).activity).toBe('completed')
  workspace.acknowledge(tab.id, state(tab.id).activityRevision!)
  expect(state(tab.id).activity).toBe('idle')
})

it('[TE-F03-AC1] Claude의 직접 입력과 작업 그래프 요청은 시작·완료·실패 신호에 따라 바뀐다', async () => {
  const { workspace, settings, state, signal, events } = await setup()
  const tab = workspace.create('claude', settings)
  await signal(tab.id, 'ready')
  await vi.advanceTimersByTimeAsync(500)
  expect(state(tab.id).activity).toBe('idle')
  await signal(tab.id, 'working')
  await vi.advanceTimersByTimeAsync(500)
  expect(state(tab.id).activity).toBe('working')
  await signal(tab.id, 'done')
  await vi.advanceTimersByTimeAsync(500)
  expect(state(tab.id).activity).toBe('completed')
  expect(events.onAgentDone).toHaveBeenCalledWith(tab.id)
  workspace.submit(tab.id, '다음 작업')
  expect(state(tab.id).activity).toBe('working')
  await signal(tab.id, 'idle')
  await vi.advanceTimersByTimeAsync(500)
  expect(state(tab.id).activity).toBe('idle')
  expect(events.onAgentDone).toHaveBeenCalledTimes(1)
  expect(events.onAgentError).toHaveBeenCalledWith(tab.id, expect.stringContaining('실패'))
})

it('자동화 요청 뒤 늦은 Ready 제목이 와도 최종 응답 전에는 작업 중 색상을 유지한다', async () => {
  const { workspace, settings, ptys, state } = await setup()
  const tab = workspace.create('codex', settings)
  workspace.beginOutputCapture(tab.id, '다음 작업')
  workspace.submit(tab.id, '다음 작업')
  ptys[0].emit('\x1b]0;Ready\x07')
  expect(state(tab.id).activity).toBe('working')
})

it('전송 대기 중 취소하면 예약된 Enter를 보내지 않는다', async () => {
  const { workspace, settings, ptys, events } = await setup()
  const tab = workspace.create('codex', settings)
  workspace.submit(tab.id, '취소할 작업')
  workspace.write(tab.id, '\x03')
  await vi.advanceTimersByTimeAsync(500)
  expect(ptys[0].write).not.toHaveBeenCalledWith('\x05\r')
  expect(events.onAgentError).toHaveBeenCalledWith(tab.id, expect.stringContaining('취소'))
})

it('CLI가 셸로 돌아오면 준비 중·실행 중인 자동화에 종료를 알린다', async () => {
  const { workspace, settings, file, state, events } = await setup()
  const tab = workspace.create('codex', settings)
  workspace.submit(tab.id, '작업')
  const stateFile = path.join(`${file}.sessions`, tab.id, 'state.json')
  const launch = JSON.parse(await fs.readFile(stateFile, 'utf8')) as Record<string, unknown>
  await fs.writeFile(stateFile, JSON.stringify({ ...launch, running: false }))
  await vi.advanceTimersByTimeAsync(500)
  expect(state(tab.id)).toMatchObject({ kind: 'shell', activity: 'idle' })
  expect(events.onAgentError).toHaveBeenCalledWith(tab.id, '에이전트가 종료되었습니다')
})

it('이전 요청에서 남은 실패 신호가 다음 자동화의 색상·실행을 바꾸지 않는다', async () => {
  const { workspace, settings, state, signal, events } = await setup()
  const tab = workspace.create('codex', settings)
  await signal(tab.id, 'idle')
  workspace.beginOutputCapture(tab.id, '새 요청')
  workspace.submit(tab.id, '새 요청')
  await vi.advanceTimersByTimeAsync(500)
  expect(state(tab.id).activity).toBe('working')
  expect(events.onAgentError).not.toHaveBeenCalled()
})

it.each(['codex', 'claude'] as const)('[TE-F03-AC1] 셸에서 %s를 직접 켠 것만으로 작업 중·완료로 표시하지 않는다', async (kind) => {
  const { workspace, file, settings, state } = await setup()
  const tab = workspace.create('shell', settings)
  workspace.write(tab.id, `${kind}\r`)
  const launchFile = path.join(`${file}.sessions`, tab.id, 'state.json')
  const launch = JSON.parse(await fs.readFile(launchFile, 'utf8')) as Record<string, unknown>
  await fs.writeFile(launchFile, JSON.stringify({ ...launch, kind, runId: 'manual-agent', running: true }))
  await vi.advanceTimersByTimeAsync(500)
  expect(state(tab.id)).toMatchObject({ kind, activity: 'idle' })
})

it('[TE-F03-AC1] 셸은 입력 전송부터 프롬프트 복귀까지 작업 중이고 붙여넣기·일반 출력만으로 바뀌지 않는다', async () => {
  const { workspace, settings, state, ptys, events } = await setup()
  const tab = workspace.create('shell', settings)
  const emit = ptys[0].emit
  emit('\x1b]0;orbit:shell:ready\x07')
  workspace.write(tab.id, '\x1b[200~echo one\r')
  workspace.write(tab.id, 'echo two\r\x1b[201~')
  expect(state(tab.id).activity).toBe('idle')
  workspace.write(tab.id, '\r')
  expect(state(tab.id).activity).toBe('working')
  emit('일반 출력')
  expect(state(tab.id).activity).toBe('working')
  emit('\x1b]0;orbit:shell:ready\x07')
  expect(state(tab.id).activity).toBe('completed')
  workspace.runCommand(tab.id, 'echo graph')
  expect(state(tab.id).activity).toBe('working')
  emit('__ORBIT_BEGIN__\r\ngraph\r\n__ORBIT_DONE__:0\r\n')
  expect(state(tab.id).activity).toBe('completed')
  expect(events.onCommandDone).toHaveBeenCalledWith(tab.id, 0, 'graph')
  workspace.runCommand(tab.id, 'echo next')
  events.onCommandDone.mockImplementationOnce(() => workspace.runCommand(tab.id, 'echo last'))
  emit('__ORBIT_BEGIN__\r\nnext\r\n__ORBIT_DONE__:0\r\n')
  emit('\x1b]0;orbit:shell:ready:2\x07') // 앞 명령의 프롬프트가 다음 명령을 완료 처리하지 않는다.
  expect(state(tab.id).activity).toBe('working')
  emit('__ORBIT_BEGIN__\r\nlast\r\n__ORBIT_DONE__:0\r\n')
  expect(state(tab.id).activity).toBe('completed')
  workspace.write(tab.id, 'sleep 10\r')
  workspace.write(tab.id, '\x03')
  expect(state(tab.id).activity).toBe('idle')
  workspace.runCommand(tab.id, 'sleep 10')
  ptys[0].exit()
  expect(state(tab.id)).toMatchObject({ activity: 'idle', exited: 0 })
})

it('[TE-F03-AC3] 재시작하면 미확인 완료를 유지하고 중단된 작업 중 표시는 기본 상태로 복원한다', async () => {
  const { workspace, create, settings, ptys } = await setup()
  const completed = workspace.create('shell', settings)
  workspace.runCommand(completed.id, 'echo done')
  ptys[0].emit('__ORBIT_BEGIN__\r\ndone\r\n__ORBIT_DONE__:0\r\n')
  const working = workspace.create('shell', settings)
  workspace.runCommand(working.id, 'sleep 10')
  workspace.suspend()
  vi.useRealTimers()
  const restored = create()
  await restored.restore(settings)
  expect(restored.state().tabs.find((tab) => tab.id === completed.id)?.activity).toBe('completed')
  expect(restored.state().tabs.find((tab) => tab.id === working.id)?.activity).toBe('idle')
})

it('Codex는 출력이 멈춰도 입력창 준비 제목이 오기 전에는 준비로 보지 않고, 시작 업데이트 안내를 끈다', async () => {
  const { workspace, settings, ptys } = await setup()
  const tab = workspace.create('codex', settings)
  expect(ptys[0].launchCommand ?? vi.mocked(ptys[0].write).mock.calls.flat().join('')).toContain('check_for_update_on_startup=false')
  let ready = false
  void workspace.whenReady(tab.id).then(() => { ready = true })
  ptys[0].emit('Update available! 0.169.0 -> 0.172.0\r\n> 1. Update now\r\n  2. Skip\r\n')
  await vi.advanceTimersByTimeAsync(10000)
  expect(ready).toBe(false)
  ptys[0].emit('\x1b]0;Ready\x07')
  await vi.advanceTimersByTimeAsync(1000)
  expect(ready).toBe(true)
})

it('보낸 프롬프트의 작업 시작 신호가 없으면 Enter만 다시 보내고, 끝내 시작하지 않으면 실패로 알린다', async () => {
  const { workspace, settings, ptys, signal, events } = await setup()
  const claude = workspace.create('claude', settings)
  const enters = () => vi.mocked(ptys[0].write).mock.calls.filter(([data]: unknown[]) => data === '\r').length
  workspace.submit(claude.id, 'PROMPT')
  await vi.advanceTimersByTimeAsync(500)
  expect(enters()).toBe(1)
  await vi.advanceTimersByTimeAsync(4000)
  expect(enters()).toBe(2)
  await signal(claude.id, 'working')
  await vi.advanceTimersByTimeAsync(30000)
  expect(enters()).toBe(2)
  expect(events.onAgentError).not.toHaveBeenCalled()

  const stuck = workspace.create('codex', settings)
  workspace.submit(stuck.id, 'PROMPT')
  await vi.advanceTimersByTimeAsync(19000)
  expect(vi.mocked(ptys[1].write).mock.calls.filter(([data]: unknown[]) => data === '\x05\r').length).toBe(4)
  await vi.advanceTimersByTimeAsync(40000)
  expect(events.onAgentError).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(3000)
  expect(events.onAgentError).toHaveBeenCalledWith(stuck.id, expect.stringContaining('작업을 시작하지 않았습니다'))
})

it('수백 KB 프롬프트는 CLI가 붙여넣기를 처리하는 동안(화면이 바뀌는 동안) 실패로 닫지 않고 Enter도 다시 보내지 않는다', async () => {
  const { workspace, settings, ptys, events } = await setup()
  const codex = workspace.create('codex', settings)
  const enters = () => vi.mocked(ptys[0].write).mock.calls.filter(([data]: unknown[]) => data === '\x05\r').length
  workspace.submit(codex.id, 'x'.repeat(320_000))
  await vi.advanceTimersByTimeAsync(500)
  const first = enters()
  // 실제 사례: 320KB 프롬프트를 보낸 뒤 약 2분 동안 붙여넣기를 처리하며 화면을 그렸다
  for (let t = 0; t < 120_000; t += 1500) {
    ptys[0].emit('\x1b[2K pasting')
    await vi.advanceTimersByTimeAsync(1500)
  }
  expect(enters()).toBe(first)
  expect(events.onAgentError).not.toHaveBeenCalled()
  // 화면이 멈춘 뒤에도 프롬프트 길이에 맞춘 시간(60초 + 1KB당 1초)까지는 기다린다
  await vi.advanceTimersByTimeAsync(200_000)
  expect(events.onAgentError).not.toHaveBeenCalled()
  ptys[0].emit('\x1b]0;Working\x07')
  await vi.advanceTimersByTimeAsync(100_000)
  expect(events.onAgentError).not.toHaveBeenCalled()
}, 30_000)

it('Claude 승인 알림과 Codex Waiting 제목을 승인 대기로 알리고, 다시 일하면 해제한다', async () => {
  const { workspace, settings, ptys, signal, events } = await setup()
  const waiting = vi.fn()
  Object.assign(events, { onAgentWaiting: waiting })
  const claude = workspace.create('claude', settings), codex = workspace.create('codex', settings)
  await signal(claude.id, 'waiting')
  await vi.advanceTimersByTimeAsync(600)
  expect(waiting).toHaveBeenLastCalledWith(claude.id, true)
  await signal(claude.id, 'working')
  await vi.advanceTimersByTimeAsync(600)
  expect(waiting).toHaveBeenLastCalledWith(claude.id, false)
  const title = (value: string) => `\x1b]0;11111111-2222-3333-4444-555555555555 | ${value}\x07`
  ptys[1].emit(title('Working')); ptys[1].emit(title('Waiting'))
  expect(waiting).toHaveBeenLastCalledWith(codex.id, true)
  ptys[1].emit(title('Working'))
  expect(waiting).toHaveBeenLastCalledWith(codex.id, false)
  expect(waiting).toHaveBeenCalledTimes(4)
})

it('새 MCP 요청은 Claude 제목·대화 기록만으로 완료하지 않고 승인 대기 중에도 기다린다', async () => {
  const { workspace, settings, ptys, events, file, dir, signal } = await setup()
  const tab = workspace.create('claude', settings)
  const session = workspace.state().tabs[0].sessionId!
  const integration = path.join(`${file}.sessions`, tab.id)
  const transcript = path.join(dir, 'claude', 'projects', encodeClaudeProjectDir(dir), `${session}.jsonl`)
  await fs.mkdir(path.dirname(transcript), { recursive: true })
  const title = (value: string) => ptys[0].emit(`\x1b]0;${value} Claude Code\x07`)
  const run = async (answer: string) => {
    title('✳')
    const prompt = workspace.beginOutputCapture(tab.id, 'TASK')
    workspace.submit(tab.id, prompt)
    const capture = JSON.parse(await fs.readFile(path.join(integration, 'capture.json'), 'utf8')) as Record<string, unknown>
    await fs.writeFile(path.join(integration, 'capture.json'), JSON.stringify({ ...capture, submitted: session }))
    await signal(tab.id, 'working')
    const row = (value: object) => JSON.stringify(value) + '\n'
    await fs.appendFile(transcript, row({ type: 'user', message: { content: prompt } }) + row({ type: 'assistant', message: { content: [{ type: 'text', text: answer }, { type: 'tool_use', id: 't', name: 'Read', input: {} }] } }) + row({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'x' }] } }) + row({ type: 'last-prompt', lastPrompt: prompt }))
    title('◐'); title('✳')
  }
  await run('FIRST_ANSWER')
  await vi.advanceTimersByTimeAsync(5000)
  expect(events.onAgentDone).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(5000)
  expect(events.onAgentDone).not.toHaveBeenCalled()
  expect(workspace.readAgentOutput(tab.id)).toBeUndefined()
  workspace.endOutputCapture(tab.id)

  events.onAgentDone.mockClear()
  await run('SECOND_ANSWER')
  await signal(tab.id, 'waiting')
  await vi.advanceTimersByTimeAsync(20000)
  expect(events.onAgentDone).not.toHaveBeenCalled()
  title('◑'); title('✳')
  await signal(tab.id, 'working')
  await vi.advanceTimersByTimeAsync(10000)
  expect(events.onAgentDone).not.toHaveBeenCalled()
  expect(workspace.readAgentOutput(tab.id)).toBeUndefined()
})
