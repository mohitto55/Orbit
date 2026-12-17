import { test, expect } from './fixtures'
import { readMd } from '../../src/core/md'

const shots = process.env.ORBIT_SHOT_DIR

test('할 일 상세에서 검수를 실행해 응답을 읽고, 연결 문서를 확인하며, 본문을 제자리에서 고쳐 저장한다', async ({ orbit }) => {
  const page = orbit.page
  const invoke = <T>(name: string, ...args: unknown[]) => page.evaluate(([n, a]) => window.orbit.invoke(n as string, ...(a as unknown[])), [name, args] as const) as Promise<T>
  const domain = await invoke<{ id: string }>('createDomain', { title: '방 설정', role: '방의 설정과 저장한 버전을 관리한다.' })
  const spec = await invoke<{ id: string }>('createSpec', domain.id)
  const withFeature = await invoke<{ features: { id: string }[] }>('addFeature', spec.id, { name: '이전 방 버전 복원', purpose: '방 관리자가 저장된 버전을 골라 현재 방에 다시 적용한다' })
  const featureId = withFeature.features[0].id
  const task = await invoke<{ id: string; file: string }>('createTask', { title: '이전 방 버전 복원', body: '## 목표\n\n선택한 버전의 **설정**과 프롬프트를 복원한다.\n\n- [ ] 트리거도 복원', type: 'feature', horizon: '지금' })
  await invoke('updateTask', task.id, { links: [featureId, domain.id] })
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
  await expect(detail.locator('.task-title-input')).toHaveValue('이전 방 버전 복원')
  const docs = detail.locator('.task-docs')
  await expect(docs.locator('.task-doc').first()).toContainText(`기능 명세 ${featureId}`)
  await expect(docs.locator('.task-doc').nth(1)).toContainText('도메인')

  await detail.locator('.task-actions').getByRole('button', { name: '검수', exact: true }).click()
  const run = detail.locator('.task-run').first()
  await expect(run.locator('summary')).toContainText('검수 응답')
  await expect(run.locator('summary')).toContainText('완료')
  await expect(run.locator('.task-run-body')).toContainText('트리거도 복원')
  if (shots) await page.screenshot({ path: `${shots}/task-detail-wide.png` })

  // 상세 본문을 서식이 보이는 상태에서 바로 고치고 저장한 뒤 다시 열어도 남는다.
  const content = detail.locator('.live-markdown .cm-content')
  await content.click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.insertText('\n- [ ] 이미지도 복원')
  await detail.getByRole('button', { name: '저장', exact: true }).click()
  await expect(detail.getByRole('button', { name: '저장', exact: true })).toBeDisabled()
  await expect.poll(async () => (await readMd(task.file)).content).toContain('- [ ] 이미지도 복원')
  await page.reload()
  await page.locator('.todo-title', { hasText: '이전 방 버전 복원' }).click()
  await expect(page.locator('.task-detail .live-markdown')).toContainText('이미지도 복원')
  await expect(page.locator('.task-detail .cm-md-strong')).toHaveText('설정')

  await page.setViewportSize({ width: 900, height: 900 })
  if (shots) await page.screenshot({ path: `${shots}/task-detail-narrow.png`, fullPage: true })
})
