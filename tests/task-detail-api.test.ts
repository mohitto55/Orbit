import path from 'path'
import { expect, it, vi } from 'vitest'
import { createApi } from '../src/main/api'
import { tempDir } from './helpers'

vi.mock('node-pty', () => ({ spawn: vi.fn(() => { throw new Error('Print 실행에는 터미널을 만들면 안 됩니다') }) }))

const graph = (title: string) => ({ title, nodes: [
  { id: 'in', kind: 'function-input' as const, text: '', terminal: 'new' as const, params: [{ id: 'target', name: 'target', type: 'task' as const }] },
  { id: 'print', kind: 'print' as const, text: '', terminal: 'new' as const },
  { id: 'out', kind: 'function-output' as const, text: '', terminal: 'new' as const, params: [] }
], edges: [{ from: 'in', to: 'print' }, { from: 'print', to: 'out' }, { from: 'in', to: 'print', pin: 'data' as const, fromPort: 'target' }] })

it('할 일 상세: 검수/시작 그래프 연결을 저장하고 각 실행의 응답을 구분해 돌려주며 연결 문서를 읽는다', async () => {
  const dir = await tempDir('orbit-task-detail-')
  const deps = { send() {}, pickFolder: async () => null, recentFile: path.join(dir, 'recent.json'), onProjectOpened() {} }
  const api = createApi(deps)
  const project = await api.createProject(path.join(dir, 'project'))
  try {
    const domain = await api.createDomain({ title: '방 설정', role: '방의 설정과 버전을 관리한다.' })
    const spec = await api.createSpec(domain.id)
    const withFeature = await api.addFeature(spec.id, { name: '이전 방 버전 복원', purpose: '저장된 버전을 다시 적용한다' })
    const feature = withFeature.features[0]
    const task = await api.createTask({ title: '복원 구현', body: '스냅샷을 적용한다', type: 'research', horizon: '지금' })
    await api.updateTask(task.id, { links: [feature.id, domain.id, '없는-문서'] })

    const { docs, options } = await api.taskContext(task.id)
    expect(docs.map((d) => d.kind)).toEqual(['feature', 'domain', 'missing'])
    expect(docs[0]).toMatchObject({ name: '이전 방 버전 복원', path: ['방 설정'] })
    expect(options.some((o) => o.id === feature.id && o.kind === '기능 명세')).toBe(true)

    const noInput = await api.savePipeline({ ...graph('입력 없음'), nodes: graph('입력 없음').nodes.map((n) => n.id === 'in' ? { ...n, params: [] } : n), edges: [{ from: 'in', to: 'print' }, { from: 'print', to: 'out' }] })
    await expect(api.setTaskAutomation('review', noInput.id)).rejects.toThrow('할 일(Task) 입력이 없습니다')
    await expect(api.runTaskAutomation(task.id, 'review')).rejects.toThrow('검수에 연결한 작업 그래프가 없습니다')

    const review = await api.savePipeline(graph('사전 검수'))
    const start = await api.savePipeline(graph('구현 시작'))
    expect(await api.setTaskAutomation('review', review.id)).toEqual({ review: review.id })
    expect(await api.setTaskAutomation('start', start.id)).toEqual({ review: review.id, start: start.id })

    expect((await api.runTaskAutomation(task.id, 'review')).status).toBe('done')
    expect((await api.runTaskAutomation(task.id, 'start')).status).toBe('done')
    const runs = await api.taskRuns(task.id)
    expect(runs.map((r) => r.role)).toEqual(['start', 'review'])
    expect(runs[1].response?.text).toContain('스냅샷을 적용한다')

    await api.updateTask(task.id, { status: '완료' })
    await expect(api.runTaskAutomation(task.id, 'start')).rejects.toThrow('실행할 수 없습니다')

    // 연결은 프로젝트 설정에 저장되어 다시 열어도 남는다. 다른 설정은 그대로 둔다.
    await api.setTaskAutomation('start', null)
    await api.closeProject()
    const reopened = createApi(deps)
    await reopened.openProject(project.projectDir)
    try {
      const settings = await reopened.getSettings()
      expect(settings.taskAutomations).toEqual({ review: review.id })
      expect(settings.driftIntervalDays).toBe(7)
      expect((await reopened.taskRuns(task.id)).map((r) => r.role)).toEqual([undefined, 'review'])
    } finally { await reopened.closeProject() }
  } finally { await api.closeProject().catch(() => {}) }
})
