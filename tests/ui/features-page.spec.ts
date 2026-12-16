import { test, expect } from './fixtures'
import { readMd } from '../../src/core/md'

const shots = process.env.ORBIT_SHOT_DIR

test('기능 명세: 할 일에서 새 기능을 만들고, 기능 페이지에서 상세 동작, 수용 기준, 현재 구현을 쓰고, 모델 페이지와 오간다', async ({ orbit }) => {
  const page = orbit.page
  const invoke = <T>(name: string, ...args: unknown[]) => page.evaluate(([n, a]) => window.orbit.invoke(n as string, ...(a as unknown[])), [name, args] as const) as Promise<T>
  const room = await invoke<{ id: string }>('createDomain', { title: '방 설정', role: '방의 설정과 저장한 버전을 관리한다.' })
  const version = await invoke<{ id: string }>('createDomain', { title: '방 버전과 적용', parent: room.id, role: '저장한 방 버전을 선택해 현재 방에 반영한다.' })
  await invoke('addConcept', room.id, { name: '방 설정 묶음', kind: 'Aggregate' })
  const task = await invoke<{ id: string; file: string }>('createTask', { title: '이전 방 버전 복원', body: '방 관리자가 **선택한 방 버전**을 현재 방에 다시 적용한다.', type: 'feature', horizon: '지금' })
  await page.reload()

  // 왼쪽 메뉴: 할 일, 기능 명세, 도메인 순서이고 작성 메뉴는 없다
  const nav = page.locator('nav')
  await expect(nav.getByRole('button', { name: '작성', exact: true })).toHaveCount(0)
  const labels = await nav.locator('button').allTextContents()
  expect(labels.indexOf('기능 목록')).toBe(labels.findIndex((l) => l.startsWith('할 일')) + 1)

  // 할 일 상세에서 새 기능 명세를 만들면 할 일에 연결되고 기능 페이지가 열린다
  await nav.getByRole('button', { name: /^할 일/ }).click()
  await page.locator('.todo-title', { hasText: '이전 방 버전 복원' }).click()
  await page.locator('.task-detail').getByRole('button', { name: '새 기능 명세' }).click()
  const main = page.locator('.feature-page')
  await expect(main.locator('h1')).toHaveText('새 기능')
  await main.getByLabel('기능이 속한 도메인').selectOption(room.id)
  await main.getByLabel('기능 이름').fill('이전 방 버전 복원')
  await main.getByLabel('한 줄 설명 (선택)').fill('방 관리자가 이전에 저장된 방 버전을 골라 현재 방을 그 상태로 되돌립니다.')
  await main.getByRole('button', { name: '기능 만들기' }).click()
  await expect(main.getByLabel('기능 이름')).toHaveValue('이전 방 버전 복원')
  await expect(main.getByRole('tab', { name: '기능 명세' })).toHaveAttribute('aria-selected', 'true')
  await expect.poll(async () => (await readMd(task.file)).data.links?.length).toBe(1)
  const featureId = ((await readMd(task.file)).data.links as string[])[0]

  // 상세 동작 하나에 수용 기준 여러 개, 모델은 그 자리에서 만든다
  const b1 = main.locator('[data-behavior-row="1"]')
  await b1.getByLabel('동작 이름').fill('선택한 설정을 복원한다')
  await b1.getByLabel('동작 조건').fill('복원할 버전을 확인하고 복원을 요청한 상태')
  await b1.getByLabel('주체').fill('방 관리자')
  await b1.getByLabel('행동').fill('선택한 방 버전 스냅샷의 설정, 프롬프트, 대화 트리거를 현재 방에 적용한다')
  await b1.getByLabel('결과').fill('방이 선택한 버전의 상태로 돌아가고 복원 기록이 남는다')
  await b1.getByRole('button', { name: '새 모델 작성' }).click()
  const modal = page.locator('.modal')
  await modal.getByLabel('소유 경로').selectOption(version.id)
  await modal.getByLabel('모델 이름').fill('방 버전 스냅샷')
  await modal.getByRole('button', { name: '모델 저장' }).click()
  await expect(modal).toHaveCount(0)
  const ref = `${version.id}/방 버전 스냅샷`
  await expect(b1.getByLabel('상세 동작 1의 참조 모델')).toHaveValue(ref)
  await b1.locator('.live-markdown .cm-content').click()
  await page.keyboard.insertText('설정, 프롬프트, 대화 트리거가 [[방 버전 스냅샷]]과 일치한다')
  await page.keyboard.press('Enter')
  await page.keyboard.insertText('같은 요청을 다시 실행해도 새 버전이 생기지 않는다')
  await main.getByRole('button', { name: '+ 상세 동작' }).click()
  const b2 = main.locator('[data-behavior-row="2"]')
  await b2.getByLabel('동작 이름').fill('후속 반영을 재시도한다')
  await b2.locator('.live-markdown .cm-content').click()
  await page.keyboard.insertText('복원에 실패하면 현재 설정이 그대로 유지된다')
  await expect(main.locator('.feature-dirty')).toBeVisible()
  if (shots) await page.screenshot({ path: `${shots}/feature-acs.png`, fullPage: true })
  await main.getByRole('button', { name: '저장', exact: true }).click()
  await expect(main.locator('.feature-dirty')).toHaveCount(0)

  const spec = (await invoke<{ file: string; features: { id: string; purpose: string; acs: { id: string; group?: number }[]; behaviors?: { name?: string; model?: string }[] }[] }[]>('listSpecs'))[0]
  const saved = spec.features.find((f) => f.id === featureId)!
  expect(saved.purpose).toBe('방 관리자가 이전에 저장된 방 버전을 골라 현재 방을 그 상태로 되돌립니다.')
  expect(saved.acs.map((a) => a.group)).toEqual([0, 0, 1])
  expect(saved.behaviors?.map((b) => b.name)).toEqual(['선택한 설정을 복원한다', '후속 반영을 재시도한다'])
  expect(saved.behaviors?.[0].model).toBe(ref)
  await expect.poll(async () => (await readMd(spec.file)).content).toContain('[[방 버전 스냅샷]]과 일치한다<br>AC2: 같은 요청을')

  // 현재 구현 탭: 실행 단계와 모델, 담당 함수
  await main.getByRole('tab', { name: '현재 구현' }).click()
  await main.getByRole('button', { name: '현재 구현 작성' }).click()
  const steps = main.locator('.design-steps')
  await steps.getByLabel('1단계에서 하는 일').fill('선택한 스냅샷을 읽는다')
  await steps.getByLabel('담당 함수 (선택 사항)').fill('RoomConfigService.restore_version()')
  await steps.getByLabel('모델 사용 방식').selectOption('읽기')
  await steps.getByLabel('1단계의 모델').selectOption(ref)
  await steps.getByRole('button', { name: '단계 저장' }).click()
  await expect(steps.getByRole('button', { name: '단계 저장' })).toBeDisabled()
  if (shots) await page.screenshot({ path: `${shots}/feature-impl.png`, fullPage: true })

  // 개요 탭: 이 기능이 닿는 도메인 경로
  await main.getByRole('tab', { name: '개요' }).click()
  const tree = main.locator('.ownership-tree')
  await expect(tree.locator('.tree-domain-name').first()).toContainText('방 설정')
  await expect(tree.locator('.tree-domain .tree-domain .tree-domain-name')).toContainText('방 버전과 적용')
  await expect(tree.locator('.tree-model')).toContainText('방 버전 스냅샷')
  await expect(tree.locator('.tree-model')).toContainText('읽기')
  await expect(main.locator('.feature-context .context-steps')).toContainText('선택한 스냅샷을 읽는다')
  if (shots) await page.screenshot({ path: `${shots}/feature-overview.png`, fullPage: true })

  // 수용 기준 문장의 모델에서 모델 페이지로, 거기서 이 기능으로 돌아온다
  await main.getByRole('tab', { name: '기능 명세' }).click()
  await main.locator('.feature-side').getByRole('button', { name: '방 버전 스냅샷' }).click()
  const model = page.locator('.model-page')
  await expect(model.getByLabel('모델 이름')).toHaveValue('방 버전 스냅샷')
  await expect(model.locator('.crumbs')).toContainText('도메인 › 방 설정 › 방 버전과 적용')
  await expect(model.locator('.model-uses-list li')).toHaveCount(2)
  await model.locator('.live-markdown').first().locator('.cm-content').click()
  await page.keyboard.insertText('특정 버전의 방 설정, 프롬프트, 트리거를 **보존**한다')
  // 다른 모델과의 관계: 모델 페이지에서 보고 고친다
  await model.getByRole('button', { name: '+ 관계' }).click()
  await model.getByLabel('관계 1의 이름').fill('복제한다')
  await model.getByLabel('관계 1의 대상 모델').selectOption('방 설정/방 설정 묶음')
  await model.getByRole('button', { name: '저장', exact: true }).click()
  await expect(model.locator('.feature-dirty')).toHaveCount(0)
  const domains = await invoke<{ id: string; model: { name: string; behavior: string; relations: { type: string; to: string }[] }[] }[]>('listDomains')
  const concept = domains.find((d) => d.id === version.id)!.model.find((c) => c.name === '방 버전 스냅샷')!
  expect(concept.behavior).toBe('특정 버전의 방 설정, 프롬프트, 트리거를 **보존**한다')
  expect(concept.relations).toEqual([{ type: '복제한다', to: '방 설정/방 설정 묶음' }])
  await expect(model.getByLabel('담당 코드')).toHaveCount(0)
  await expect(model.locator('.model-relations')).toContainText('열기')
  if (shots) await page.screenshot({ path: `${shots}/model-page.png`, fullPage: true })
  await model.locator('.model-uses-list').getByRole('button', { name: /이전 방 버전 복원/ }).last().click()
  await expect(main.getByRole('tab', { name: '현재 구현' })).toHaveAttribute('aria-selected', 'true')

  // 뒤로가기: 탭 전환은 기록하지 않고, 지나온 화면으로 돌아간다
  const backBtn = page.locator('.main-back')
  await expect(backBtn).toHaveText('← 모델')
  await backBtn.click()
  await expect(model.getByLabel('모델 이름')).toHaveValue('방 버전 스냅샷')
  await expect(backBtn).toHaveText('← 기능 목록')
  await backBtn.click()
  await expect(main.getByRole('tab', { name: '기능 명세' })).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Alt+ArrowLeft')
  await expect(main.locator('h1')).toHaveText('새 기능')

  // 도메인의 기능 명세 탭도 같은 목록이고, 누르면 같은 기능 페이지가 열린다
  await page.locator('nav').getByRole('button', { name: '기능 목록' }).click()
  await page.locator(`.feature-list-page [data-feature="${featureId}"]`).click()
  await main.locator('.crumbs').getByRole('button', { name: '방 설정' }).click()
  await page.locator(`.domain-features [data-feature="${featureId}"]`).click()
  await expect(main.getByLabel('기능 이름')).toHaveValue('이전 방 버전 복원')
  if (shots) await page.screenshot({ path: `${shots}/feature-back.png` })
  await backBtn.click()
  await expect(page.locator('.domain-features')).toBeVisible()
  if (shots) await page.screenshot({ path: `${shots}/domain-features.png` })

  // 다시 열어도 남아 있고, 목록에서 찾을 수 있다
  await page.reload()
  await nav.getByRole('button', { name: '기능 목록' }).click()
  await page.locator('.feature-list-page').getByLabel('기능 검색').fill('스냅샷')
  await page.locator(`[data-feature="${featureId}"]`).click()
  await expect(main.locator('[data-behavior-row="1"] .behavior-title')).toHaveText('선택한 설정을 복원한다')
  await expect(main.locator('[data-behavior-row="1"] .cm-md-strong, [data-behavior-row="1"] .live-markdown')).not.toHaveCount(0)
  await expect(main.locator('[data-behavior-row="1"] .live-markdown')).toContainText('같은 요청을 다시 실행해도')
  await main.getByRole('tab', { name: '관련 작업' }).click()
  await expect(main.locator('.feature-tasks')).toContainText('이전 방 버전 복원')

  // 할 일 상세의 기능 카드에서 기능 페이지로
  await main.locator('.feature-tasks').getByRole('button', { name: '이전 방 버전 복원' }).click()
  const card = page.locator('.task-doc').first()
  await expect(card.locator('.behavior-title').first()).toHaveText('선택한 설정을 복원한다')
  await card.getByRole('button', { name: '기능 페이지 열기' }).click()
  await expect(main.getByLabel('기능 이름')).toHaveValue('이전 방 버전 복원')

  // 하위 도메인의 규칙은 기능 목록에 나오지 않고, 그 규칙을 쓰는 기능 안에서 본다
  const ruleSpec = await invoke<{ id: string }>('createSpec', version.id)
  const rules = await invoke<{ features: { id: string }[] }>('addFeature', ruleSpec.id, { name: '버전 사본은 원본 수정과 분리된다', purpose: '규칙' })
  const ruleId = rules.features[0].id
  const roomSpec = (await invoke<{ id: string; features: { id: string }[] }[]>('listSpecs')).find((s) => s.features.some((f) => f.id === featureId))!
  await invoke('saveFeatures', roomSpec.id, roomSpec.features.map((f) => (f.id === featureId ? { ...f, uses: [ruleId] } : f)), null)
  await page.reload()
  await nav.getByRole('button', { name: '기능 목록' }).click()
  await expect(page.locator('.feature-list-page')).not.toContainText('버전 사본은 원본 수정과 분리된다')
  await page.locator(`.feature-list-page [data-feature="${featureId}"]`).click()
  const used = main.locator(`.feature-rules [data-rule="${ruleId}"]`)
  await expect(used).toContainText('버전 사본은 원본 수정과 분리된다')
  if (shots) await page.screenshot({ path: `${shots}/feature-rules.png`, fullPage: true })
  await used.getByRole('button', { name: '버전 사본은 원본 수정과 분리된다' }).click()
  await expect(main.getByLabel('기능 이름')).toHaveValue('버전 사본은 원본 수정과 분리된다')
  await expect(main.locator('.feature-rules')).toContainText('이 규칙을 쓰는 기능')
  await main.locator('.feature-rules').getByRole('button', { name: '이전 방 버전 복원' }).click()
  await expect(main.getByLabel('기능 이름')).toHaveValue('이전 방 버전 복원')
})
