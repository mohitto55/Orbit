import { test, expect } from './fixtures'
import { readMd } from '../../src/core/md'

const shots = process.env.ORBIT_SHOT_DIR

test('검수 응답의 명세 변경안을 연결 문서 카드에서 지금과 나란히 보고 반영하면 명세에 저장된다', async ({ orbit }) => {
  const page = orbit.page
  const invoke = <T>(name: string, ...args: unknown[]) => page.evaluate(([n, a]) => window.orbit.invoke(n as string, ...(a as unknown[])), [name, args] as const) as Promise<T>
  const domain = await invoke<{ id: string }>('createDomain', { title: '방 설정', role: '방의 설정을 관리한다.' })
  const spec = await invoke<{ id: string; file: string }>('createSpec', domain.id)
  const added = await invoke<{ features: { id: string; name: string; purpose: string; status: string; acs: unknown[] }[] }>('addFeature', spec.id, { name: '이전 방 버전 복원' })
  const feature = added.features[0]
  await invoke('saveFeatures', spec.id, [{ ...feature, behaviors: [{ action: '선택한 버전을 복원한다' }], acs: [
    { id: 'a', num: 0, text: '설정이 선택한 버전과 일치한다', group: 0 },
    { id: 'b', num: 0, text: '프롬프트도 복원한다' }
  ] }], null)
  // Print 그래프는 할 일 본문을 그대로 응답으로 남긴다: 본문에 변경안 블록을 넣어 검수 응답처럼 쓴다
  const body = ['검수 결과 수용 기준을 고쳐야 합니다.', '', '```orbit-spec ' + feature.id, 'AC1: 설정이 **선택한 버전**과 일치한다', '- 대화 트리거도 복원한다', '```'].join('\n')
  const task = await invoke<{ id: string }>('createTask', { title: '이전 방 버전 복원', body, type: 'feature', horizon: '지금', links: [feature.id] })
  const graph = await invoke<{ id: string }>('savePipeline', { title: '사전 검수', nodes: [
    { id: 'in', kind: 'function-input', text: '', terminal: 'new', params: [{ id: 'target', name: 'target', type: 'task' }] },
    { id: 'print', kind: 'print', text: '', terminal: 'new' },
    { id: 'out', kind: 'function-output', text: '', terminal: 'new', params: [] }
  ], edges: [{ from: 'in', to: 'print' }, { from: 'print', to: 'out' }, { from: 'in', to: 'print', pin: 'data', fromPort: 'target' }] })
  await invoke('setTaskAutomation', 'review', graph.id)

  await page.reload()
  await page.locator('nav').getByRole('button', { name: '할 일', exact: true }).click()
  await page.locator('.todo-title', { hasText: '이전 방 버전 복원' }).click()
  const detail = page.locator('.task-detail')
  await expect(detail.locator('.spec-change-format summary')).toHaveText('응답으로 명세 변경 받기')
  await detail.locator('.task-actions').getByRole('button', { name: '검수', exact: true }).click()
  await expect(detail.locator('.task-run').first().locator('summary')).toContainText('완료')

  const change = detail.locator('.spec-change')
  await expect(change).toBeVisible()
  await expect(change.locator('.spec-change-cols > div').first()).toContainText('프롬프트도 복원한다')
  await expect(change.locator('.spec-change-cols > div').nth(1).locator('li.added')).toHaveCount(2)
  await expect(change.locator('li.removed')).toContainText('프롬프트도 복원한다')
  if (shots) await page.screenshot({ path: `${shots}/spec-change.png` })
  await change.getByRole('button', { name: '반영', exact: true }).click()
  await expect(detail.locator('.spec-change-done')).toContainText('반영했습니다')

  await expect.poll(async () => (await readMd(spec.file)).content).toContain('AC1: 설정이 **선택한 버전**과 일치한다<br>AC3: 대화 트리거도 복원한다')
  const saved = await readMd(spec.file)
  expect(saved.content).not.toContain('프롬프트도 복원한다')
  // 번호가 같은 수용 기준의 상세 동작은 남는다
  expect(saved.data.behaviors[feature.id]).toEqual([{ action: '선택한 버전을 복원한다', acs: [`${feature.id}-AC1`] }])
  await expect(detail.locator('.task-doc').first().locator('.behavior-list')).toContainText('대화 트리거도 복원한다')
})
