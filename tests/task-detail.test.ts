// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { EditorView } from '@codemirror/view'
import { Transaction } from '@codemirror/state'
import Tasks from '../src/renderer/src/pages/Tasks'
import type { Task } from '../src/core/task'
import type { LinkedDoc } from '../src/core/taskContext'

let root: Root, host: HTMLDivElement, task: Task, calls: { name: string; args: unknown[] }[]
let bound: Record<string, string>, runs: unknown[], go: ReturnType<typeof vi.fn>

const graph = (id: string, title: string, type = 'task') => ({ id, title, nodes: [{ id: 'in', kind: 'function-input', params: [{ id: 'job', name: '할 일', type }] }], edges: [] })
const feature: LinkedDoc = { kind: 'feature', link: 'RVER-F02', specId: 's', domainId: 'room', path: ['방 설정'], featureId: 'RVER-F02', name: '이전 방 버전 복원', purpose: '저장한 버전을 다시 적용한다', status: '초안', behaviors: [], acs: [{ id: 'RVER-F02-AC1', text: '설정, 프롬프트, 트리거를 복원한다' }], designs: [{ id: 'design-1', title: '복원 흐름' }] }
const model: LinkedDoc = { kind: 'model', link: '방 버전 스냅샷', domainId: 'version', path: ['방 설정', '방 버전과 적용', '방 버전 스냅샷'], name: '방 버전 스냅샷', conceptKind: 'Entity', behavior: '버전별 설정을 담는다', code: ['RoomSnapshot'], uses: [] }

async function click(text: string, scope: ParentNode = host) {
  const button = [...scope.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)
  if (!button) throw new Error(`버튼 없음: ${text}`)
  await act(async () => button.click())
}
async function input(el: HTMLInputElement | HTMLSelectElement, value: string) {
  const prototype = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
  })
}
const called = (name: string) => calls.filter((c) => c.name === name).map((c) => c.args)

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  calls = []; bound = {}; runs = []; go = vi.fn()
  task = { id: 'task-0001', title: '복원 구현', body: '## 목표\n\n스냅샷을 적용한다', type: 'feature', horizon: '지금', priority: '보통', status: '대기', links: ['RVER-F02', '방 버전 스냅샷'], created: '', file: '/tasks/task-0001.md' }
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host)
  window.orbit = {
    getPathForFile: (file: File) => file.name,
    async invoke(name: string, ...args: unknown[]) {
      calls.push({ name, args })
      if (name === 'listTasks') return [structuredClone(task)]
      if (name === 'listInbox' || name === 'dueTasks' || name === 'listDomains' || name === 'snapshotFiles') return []
      if (name === 'updateTask') { task = { ...task, ...args[1] as Partial<Task> }; return structuredClone(task) }
      if (name === 'taskContext') return { docs: [feature, model].filter((d) => task.links.includes(d.link)), options: [{ id: 'room', label: '방 설정', kind: '도메인' }, { id: 'RVER-F02', label: '이전 방 버전 복원', kind: '기능 명세' }, { id: 'TRG-F01', label: '대화 트리거 저장 (트리거)', path: '트리거', kind: '기능 명세', extra: '저장한다\nAC1: 저장한 트리거는 순서를 보존한다' }] }
      if (name === 'getSettings') return { name: 'p', driftIntervalDays: 7, reminderTime: '09:00', taskAutomations: { ...bound } }
      if (name === 'listPipelines') return [graph('g-review', '사전 검수'), graph('g-start', '구현 시작'), graph('g-spec', '명세 검증', 'spec')]
      if (name === 'setTaskAutomation') { bound[args[0] as string] = args[1] as string; return bound }
      if (name === 'runTaskAutomation') {
        runs = [{ runId: 'run-1', pipelineId: bound[args[1] as string], title: '사전 검수', status: 'done', started: new Date().toISOString(), sources: [], stage: '', done: 3, total: 3, waiting: false, role: args[1], response: { node: '결론', text: '통과: 범위가 수용 기준과 일치합니다.\n\n- 설정 확인' } }]
        return { runId: 'run-1' }
      }
      if (name === 'taskRuns') return runs
      throw new Error(`지원하지 않는 API: ${name}`)
    },
    on() { return () => {} }
  }
})
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals() })

async function openDetail() {
  await act(async () => root.render(createElement(Tasks, { refreshKey: 0, reloadBadges() {}, go })))
  await click('복원 구현')
  expect(host.querySelector<HTMLInputElement>('.task-detail .task-title-input')?.value).toBe('복원 구현')
}

it('제목 아래 검수/시작 버튼에 그래프를 연결해 실행하고 실행 기록에서 각 응답을 읽는다', async () => {
  await openDetail()
  const actions = host.querySelector('.task-actions')!
  expect([...actions.querySelectorAll('button')].slice(0, 2).map((b) => b.textContent)).toEqual(['검수', '시작'])
  expect(host.querySelector('.task-runs')?.closest('section')?.textContent).toContain('아직 실행하지 않았습니다')

  // 연결한 그래프가 없으면 먼저 고르게 하고, 할 일 입력이 없는 그래프는 후보에서 뺀다.
  await click('검수', actions)
  expect(called('runTaskAutomation')).toHaveLength(0)
  const select = host.querySelector<HTMLSelectElement>('[aria-label="검수에 연결할 작업 그래프"]')!
  expect([...select.options].map((o) => o.textContent)).toEqual(['연결하지 않음', '사전 검수', '구현 시작'])
  await input(select, 'g-review')
  expect(called('setTaskAutomation')).toEqual([['review', 'g-review']])

  await click('검수', host.querySelector('.task-actions')!)
  expect(called('runTaskAutomation')).toEqual([['task-0001', 'review']])
  const entry = host.querySelector<HTMLDetailsElement>('.task-run')!
  expect(entry.querySelector('summary')?.textContent).toContain('검수 응답')
  expect(entry.querySelector('summary')?.textContent).toContain('통과: 범위가 수용 기준과 일치합니다.')
  expect(entry.open).toBe(true)
  expect(entry.querySelector('.task-run-body li')?.textContent).toBe('설정 확인')
})

it('연결 문서에서 수용 기준과 모델 소유 경로를 읽고 자료를 연결하거나 해제한다', async () => {
  await openDetail()
  const docs = host.querySelector('.task-docs')!
  const cards = [...docs.querySelectorAll<HTMLDetailsElement>('.task-doc')]
  expect(cards.map((c) => c.querySelector('summary')?.textContent)).toEqual(['기능 명세 RVER-F02이전 방 버전 복원', '모델방 버전 스냅샷'])
  expect(cards[0].open).toBe(true)
  expect(cards[0].querySelector('.behavior-list')?.textContent).toContain('설정, 프롬프트, 트리거를 복원한다')
  expect(cards[1].querySelector('.task-doc-path')?.textContent).toBe('방 설정›방 버전과 적용›방 버전 스냅샷')
  await click('모델 열기', cards[1])
  expect(go).toHaveBeenCalledWith('model', 'version/방 버전 스냅샷')

  await input(docs.querySelector<HTMLInputElement>('[aria-label="연결할 자료 찾기"]')!, '방')
  // 이미 연결한 기능은 후보에 다시 나오지 않는다.
  expect([...docs.querySelectorAll('.task-link-options button')].map((b) => b.textContent)).toEqual(['도메인방 설정room'])
  await act(async () => docs.querySelector<HTMLButtonElement>('.task-link-options button')!.click())
  expect(called('updateTask').at(-1)).toEqual(['task-0001', { links: ['RVER-F02', '방 버전 스냅샷', 'room'] }])

  await click('연결 해제', host.querySelectorAll('.task-doc')[0])
  expect(called('updateTask').at(-1)).toEqual(['task-0001', { links: ['방 버전 스냅샷', 'room'] }])

  // 기능 명세는 수용 기준 문장으로도 찾고, 찾은 문장을 함께 보여 준다
  await input(docs.querySelector<HTMLInputElement>('[aria-label="연결할 자료 찾기"]')!, '순서 보존')
  const found = [...docs.querySelectorAll('.task-link-options button')]
  expect(found).toHaveLength(1)
  expect(found[0].querySelector('.task-link-hit')?.textContent).toBe('AC1: 저장한 트리거는 순서를 보존한다')
  expect(found[0].textContent).toContain('대화 트리거 저장')
})

it('상세의 본문을 제자리에서 고쳐 저장하고, 저장 전에는 실행하지 않는다', async () => {
  bound = { start: 'g-start' }
  await openDetail()
  const view = EditorView.findFromDOM(host.querySelector<HTMLElement>('.task-detail .cm-content')!)!
  expect(host.querySelector('.task-detail .cm-md-h2')?.textContent).toBe('목표')
  expect(host.querySelector('.task-detail textarea')).toBeNull()
  const next = '## 목표\n\n스냅샷을 적용한다\n\n- [ ] 이미지도 복원'
  await act(async () => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: next }, annotations: Transaction.userEvent.of('input.paste') }))
  await click('시작', host.querySelector('.task-actions')!)
  expect(called('runTaskAutomation')).toHaveLength(0)
  await click('저장')
  const [id, patch, base] = called('updateTask').at(-1)!
  expect([id, base]).toEqual(['task-0001', '## 목표\n\n스냅샷을 적용한다'])
  expect(patch).toMatchObject({ body: next, title: '복원 구현' })
  expect([...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === '저장')?.disabled).toBe(true)
  await click('시작', host.querySelector('.task-actions')!)
  expect(called('runTaskAutomation')).toEqual([['task-0001', 'start']])
})
