import { test, expect } from './fixtures'
import { readMd } from '../../src/core/md'

const shots = process.env.ORBIT_SHOT_DIR

test('작성 흐름: 할 일에서 명세로 가서 상세 동작을 쓰고, 그 자리에서 모델을 만들어 잇고, 실행 단계와 역링크까지 확인한다', async ({ orbit }) => {
  const page = orbit.page
  const invoke = <T>(name: string, ...args: unknown[]) => page.evaluate(([n, a]) => window.orbit.invoke(n as string, ...(a as unknown[])), [name, args] as const) as Promise<T>
  const room = await invoke<{ id: string }>('createDomain', { title: '방 설정', role: '방의 설정과 저장한 버전을 관리한다.' })
  const version = await invoke<{ id: string }>('createDomain', { title: '방 버전과 적용', parent: room.id, role: '저장한 방 버전을 선택해 현재 방에 반영한다.' })
  const spec = await invoke<{ id: string; file: string }>('createSpec', room.id)
  const withFeature = await invoke<{ features: { id: string }[] }>('addFeature', spec.id, { name: '이전 방 버전 복원', purpose: '방 관리자가 저장된 버전을 골라 현재 방에 다시 적용한다' })
  const featureId = withFeature.features[0].id
  await invoke('createDesign', spec.id, featureId)
  const task = await invoke<{ id: string }>('createTask', { title: '이전 방 버전 복원', body: '방 관리자가 **선택한 방 버전**을 현재 방에 다시 적용한다.', type: 'feature', horizon: '지금' })
  await invoke('updateTask', task.id, { links: [featureId] })

  await page.reload()
  await page.locator('nav').getByRole('button', { name: '할 일', exact: true }).click()
  await expect(page.locator('.author-guide summary')).toHaveText('작성 안내')
  await page.locator('.author-guide summary').click()
  await expect(page.locator('.author-routes')).toContainText('세부 구현 작성')
  if (shots) await page.screenshot({ path: `${shots}/authoring-guide.png` })

  // 할 일 상세에서 명세로 이동해 상세 동작을 쓴다
  await page.locator('.todo-title', { hasText: '이전 방 버전 복원' }).click()
  await page.locator('.task-doc').first().getByRole('button', { name: '명세 열기' }).click()
  const row = page.locator(`[data-feature-id="${featureId}"]`)
  await row.getByRole('button', { name: /상세 동작 0개 펼치기/ }).click()
  const panel = page.locator(`#behaviors-${featureId}`)
  await panel.getByRole('button', { name: '+ 상세 동작' }).click()
  const behavior = panel.locator('fieldset.behavior').first()
  await behavior.getByLabel('언제').fill('저장된 방 버전이 있을 때')
  await behavior.getByLabel('누가').fill('방 관리자')
  await behavior.getByLabel('무엇을 하면').fill('선택한 버전을 복원한다')
  await behavior.getByLabel('어떤 결과가 생기나요').fill('현재 방에 선택한 버전의 설정이 적용된다')
  await behavior.locator('.live-markdown .cm-content').click()
  await page.keyboard.insertText('설정이 **선택한 버전**과 일치한다')
  await expect(behavior.locator('.cm-md-strong')).toHaveText('선택한 버전')

  // 찾는 모델이 없으면 그 자리에서 만들고 이 동작에 바로 잇는다
  await behavior.getByRole('button', { name: '새 모델 작성' }).click()
  const modal = page.locator('.modal')
  await modal.getByLabel('소유 경로').selectOption(version.id)
  await modal.getByLabel('모델 이름').fill('방 버전 스냅샷')
  await modal.locator('.live-markdown .cm-content').click()
  await page.keyboard.insertText('특정 버전의 설정, 프롬프트, 대화 트리거를 함께 보관한다.')
  await modal.getByRole('button', { name: '모델 저장' }).click()
  await expect(modal).toHaveCount(0)
  const ref = `${version.id}/방 버전 스냅샷`
  await expect(behavior.getByLabel('상세 동작 1에서 참조하는 모델')).toHaveValue(ref)
  if (shots) await page.screenshot({ path: `${shots}/authoring-behaviors.png`, fullPage: true })
  await row.scrollIntoViewIfNeeded()
  const acBox = await row.locator('[data-ac-id]').first().boundingBox()
  expect(acBox!.width).toBeGreaterThan(260)
  if (shots) await page.screenshot({ path: `${shots}/authoring-table.png` })

  await page.getByRole('button', { name: '표 저장' }).click()
  await expect.poll(async () => (await readMd(spec.file)).data.behaviors?.[`${featureId}-AC1`]).toEqual({
    condition: '저장된 방 버전이 있을 때', actor: '방 관리자', action: '선택한 버전을 복원한다', result: '현재 방에 선택한 버전의 설정이 적용된다', model: ref
  })
  await expect.poll(async () => (await readMd(spec.file)).content).toContain('AC1: 설정이 **선택한 버전**과 일치한다')

  // 세부 구현에 실행 단계를 적고 모델을 잇는다
  await page.locator('.tabs').getByRole('button', { name: '설계 (3층)' }).click()
  const steps = page.locator('.design-steps')
  await steps.getByLabel('1단계에서 하는 일').fill('선택한 스냅샷을 읽는다')
  await steps.getByLabel('담당 함수 (선택 사항)').fill('RoomConfigService.restore_version()')
  await steps.getByLabel('모델 사용 방식').selectOption('읽기')
  await steps.getByLabel('1단계의 모델').selectOption(ref)
  await steps.getByRole('button', { name: '단계 저장' }).click()
  await expect(steps.getByRole('button', { name: '단계 저장' })).toBeDisabled()
  if (shots) await page.screenshot({ path: `${shots}/authoring-steps.png`, fullPage: true })

  // 다시 열어도 남아 있고, 모델에서 참조하는 곳으로 돌아갈 수 있다
  await page.reload()
  await page.locator('nav').getByRole('button', { name: '할 일', exact: true }).click()
  await page.locator('.todo-title', { hasText: '이전 방 버전 복원' }).click()
  const card = page.locator('.task-doc').first()
  await expect(card.locator('.task-behavior-action')).toHaveText('선택한 버전을 복원한다')
  await expect(card.locator('dl.task-behavior')).toContainText('방 관리자')
  await expect(card.locator('.task-ac-text strong')).toHaveText('선택한 버전')
  if (shots) await page.screenshot({ path: `${shots}/authoring-task-card.png` })
  await card.locator('dl.task-behavior').getByRole('button', { name: '방 버전 스냅샷' }).click()
  const concept = page.locator('.concept[data-concept="방 버전 스냅샷"]')
  await expect(concept).toContainText('방 설정 › 방 버전과 적용 › 방 버전 스냅샷')
  await expect(concept.locator('.model-uses li')).toHaveCount(2)
  await expect(concept.locator('.model-uses')).toContainText('선택한 버전을 복원한다')
  await expect(concept.locator('.model-uses')).toContainText('1단계: 선택한 스냅샷을 읽는다')
  if (shots) await page.screenshot({ path: `${shots}/authoring-model.png`, fullPage: true })
  await concept.locator('.model-uses').getByRole('button', { name: /세부 구현/ }).click()
  await expect(page.locator('.design-steps').getByLabel('1단계에서 하는 일')).toHaveValue('선택한 스냅샷을 읽는다')
})
