import { test, expect } from './fixtures'
import { readMd } from '../../src/core/md'

const shots = process.env.ORBIT_SHOT_DIR

test('작성 화면: 할 일을 쓰고, 명세, 모델, 세부 구현을 작성하면 할 일에 연결되고, 다시 열어 고칠 수 있다', async ({ orbit }) => {
  const page = orbit.page
  const invoke = <T>(name: string, ...args: unknown[]) => page.evaluate(([n, a]) => window.orbit.invoke(n as string, ...(a as unknown[])), [name, args] as const) as Promise<T>
  const room = await invoke<{ id: string }>('createDomain', { title: '방 설정', role: '방의 설정과 저장한 버전을 관리한다.' })
  const version = await invoke<{ id: string }>('createDomain', { title: '방 버전과 적용', parent: room.id, role: '저장한 방 버전을 선택해 현재 방에 반영한다.' })
  await page.reload()

  // 작성 안내
  await page.locator('nav').getByRole('button', { name: '작성', exact: true }).click()
  const main = page.locator('.author-page')
  await expect(main.locator('h1')).toHaveText('작성 안내')
  if (shots) await page.screenshot({ path: `${shots}/author-guide.png` })

  // 복원 예시로 따라 하기: 예시가 채워진 할 일 작성 화면
  await main.getByRole('button', { name: '복원 예시로 따라 하기' }).click()
  await expect(main.locator('h1')).toHaveText('할 일 작성')
  await expect(main.getByLabel('제목')).toHaveValue('이전 방 버전 복원')
  await expect(main.locator('.live-markdown')).toContainText('대화 트리거도 함께 복원한다')
  await expect(main.locator('.author-notice')).toContainText('복원 예시를 채워 두었어요')
  await page.locator('.author-nav').getByRole('button', { name: '작성 안내' }).click()

  // 할 일 작성
  await main.getByRole('button', { name: '할 일 작성하기' }).click()
  await expect(main.locator('h1')).toHaveText('할 일 작성')
  await main.getByLabel('제목').fill('이전 방 버전 복원')
  await main.locator('.live-markdown .cm-content').click()
  await page.keyboard.insertText('방 관리자가 **선택한 방 버전**을 현재 방에 다시 적용한다.')
  if (shots) await page.screenshot({ path: `${shots}/author-task.png` })
  await main.getByRole('button', { name: '할 일 저장' }).click()

  // 자료 연결: 저장한 할 일이 작성 중인 할 일이 된다
  await expect(main.locator('h1')).toHaveText('자료 연결')
  await expect(main.locator('.author-notice')).toContainText('할 일을 저장했어요')
  const tasks = await invoke<{ id: string; title: string; file: string; body: string; links: string[] }[]>('listTasks')
  const task = tasks.find((t) => t.title === '이전 방 버전 복원')!
  expect(task.body).toBe('방 관리자가 **선택한 방 버전**을 현재 방에 다시 적용한다.')
  await expect(page.getByLabel('작성 중인 할 일')).toHaveValue(task.id)
  await main.getByLabel('자료 검색').fill('스냅샷')
  await expect(main.locator('.author-sources').first()).toContainText('일치하는 자료가 없어요')

  // 기능 명세 작성: 상세 동작을 쓰고 모델은 그 자리에서 만든다
  await main.getByRole('button', { name: '기능 명세 작성' }).click()
  await expect(main.locator('h1')).toHaveText('기능 명세 작성')
  await main.getByLabel('기능이 속한 도메인').selectOption(room.id)
  await main.getByLabel('기능 이름').fill('이전 방 버전 복원')
  await main.getByLabel('목적').fill('방 관리자가 저장된 버전을 골라 현재 방에 다시 적용한다')
  const row1 = main.locator('fieldset[data-behavior-row="1"]')
  await row1.getByLabel('언제').fill('저장된 방 버전이 있을 때')
  await row1.getByLabel('누가').fill('방 관리자')
  await row1.getByLabel('무엇을 하면').fill('선택한 버전을 복원한다')
  await row1.getByLabel('어떤 결과가 생기나요?').fill('현재 방에 선택한 버전의 설정이 적용된다')
  await row1.locator('.live-markdown .cm-content').click()
  await page.keyboard.insertText('설정이 **선택한 버전**과 일치한다')
  await row1.getByRole('button', { name: '새 모델 작성' }).click()
  const modal = page.locator('.modal')
  await modal.getByLabel('소유 경로').selectOption(version.id)
  await modal.getByLabel('모델 이름').fill('방 버전 스냅샷')
  await modal.getByRole('button', { name: '모델 저장' }).click()
  await expect(modal).toHaveCount(0)
  const ref = `${version.id}/방 버전 스냅샷`
  await expect(row1.getByLabel('상세 동작 1에서 참조하는 모델')).toHaveValue(ref)
  await main.getByRole('button', { name: '상세 동작 추가' }).click()
  const row2 = main.locator('fieldset[data-behavior-row="2"]')
  await row2.getByLabel('누가').fill('시스템')
  await row2.getByLabel('무엇을 하면').fill('후속 반영을 재시도한다')
  await row2.locator('.live-markdown .cm-content').click()
  await page.keyboard.insertText('같은 작업을 재시도해도 새 버전이 추가되지 않는다')
  if (shots) await page.screenshot({ path: `${shots}/author-spec.png`, fullPage: true })
  await main.getByRole('button', { name: '명세 저장' }).click()
  await expect(main.locator('h1')).toHaveText('자료 연결')
  await expect(main.locator('.author-notice')).toContainText('기능 명세를 저장하고 할 일에 연결했어요')

  const spec = (await invoke<{ id: string; file: string; features: { id: string; acs: { text: string; behavior?: Record<string, string> }[] }[] }[]>('listSpecs')).find((s) => s.features.length)!
  const featureId = spec.features[0].id
  expect(spec.features[0].acs.map((a) => a.text)).toEqual(['설정이 **선택한 버전**과 일치한다', '같은 작업을 재시도해도 새 버전이 추가되지 않는다'])
  expect(spec.features[0].acs[0].behavior).toEqual({ condition: '저장된 방 버전이 있을 때', actor: '방 관리자', action: '선택한 버전을 복원한다', result: '현재 방에 선택한 버전의 설정이 적용된다', model: ref })
  await expect.poll(async () => (await invoke<{ links: string[] }[]>('listTasks')).find((t) => t.links.includes(featureId))).toBeTruthy()

  // 세부 구현 작성: 연결한 기능이 미리 골라져 있다
  await main.getByRole('button', { name: '세부 구현 작성' }).click()
  await expect(main.getByLabel('구현할 기능')).toHaveValue(featureId)
  await main.getByLabel('구현 흐름 이름').fill('복원 흐름')
  const step1 = main.locator('fieldset[data-step-row="1"]')
  await step1.getByLabel('이 단계에서 하는 일').fill('선택한 스냅샷을 읽는다')
  await step1.getByLabel('담당 함수 (선택 사항)').fill('RoomConfigService.restore_version()')
  await step1.getByLabel('모델 사용 방식').selectOption('읽기')
  await step1.getByLabel('실행 단계 1의 모델').selectOption(ref)
  await main.getByRole('button', { name: '구현 단계 추가' }).click()
  await main.locator('fieldset[data-step-row="2"]').getByLabel('이 단계에서 하는 일').fill('복원한 버전을 저장하고 조회 데이터에 반영한다')
  if (shots) await page.screenshot({ path: `${shots}/author-implementation.png`, fullPage: true })
  await main.getByRole('button', { name: '구현 흐름 저장' }).click()
  await expect(main.locator('.author-notice')).toContainText('복원 흐름 구현 흐름을 저장하고 할 일에 연결했어요')
  const design = (await invoke<{ id: string; title: string; steps: unknown[] }[]>('listDesigns')).find((d) => d.title === '복원 흐름')!
  expect(design.steps).toEqual([
    { action: '선택한 스냅샷을 읽는다', handler: 'RoomConfigService.restore_version()', model: ref, operation: '읽기' },
    { action: '복원한 버전을 저장하고 조회 데이터에 반영한다' }
  ])

  // 도메인, 모델 작성: 새 모델을 쓰면 할 일에 연결된다
  await main.getByRole('button', { name: '도메인, 모델 작성' }).click()
  await expect(main.locator('h1')).toHaveText('도메인, 모델 작성')
  await main.getByLabel('소유 경로').selectOption(version.id)
  await main.getByLabel('모델 이름').fill('복원 이력')
  await main.getByLabel('종류').selectOption('Event')
  await main.locator('.live-markdown .cm-content').first().click()
  await page.keyboard.insertText('누가 **어느 버전**으로 복원했는지 남긴다')
  if (shots) await page.screenshot({ path: `${shots}/author-model.png`, fullPage: true })
  await main.getByRole('button', { name: '모델 저장' }).click()
  await expect(main.locator('.author-notice')).toContainText('복원 이력 모델을 저장하고 할 일에 연결했어요')

  // 자료 연결에서 찾아 연 모델에는 참조하는 곳이 보이고, 고칠 수 있다
  await expect(main.locator('h2', { hasText: '이 할 일에 연결한 자료' })).toContainText('3개')
  await main.getByLabel('자료 검색').fill('스냅샷')
  const found = main.locator('.author-source', { hasText: '방 버전 스냅샷' }).first()
  await expect(found.getByRole('button', { name: /방 버전 스냅샷 연결/ })).toBeVisible()
  if (shots) await page.screenshot({ path: `${shots}/author-link.png`, fullPage: true })
  await found.getByRole('button', { name: '내용 보기, 수정' }).click()
  await expect(main.locator('h1')).toHaveText('모델 수정')
  await expect(main.locator('.author-uses li')).toHaveCount(2)
  await main.getByLabel('담당 코드 (선택 사항, 쉼표로 구분)').fill('RoomVersionSnapshot')
  await main.getByRole('button', { name: '모델 저장' }).click()
  await expect(main.locator('.author-notice')).toContainText('방 버전 스냅샷 모델을 저장하고 할 일에 연결했어요')
  const domains = await invoke<{ id: string; model: { name: string; code: string[] }[] }[]>('listDomains')
  expect(domains.find((d) => d.id === version.id)!.model.find((c) => c.name === '방 버전 스냅샷')!.code).toEqual(['RoomVersionSnapshot'])

  // 다시 열어 고칠 수 있다
  await page.reload()
  await page.locator('nav').getByRole('button', { name: '작성', exact: true }).click()
  await page.getByLabel('작성 중인 할 일').selectOption(task.id)
  await page.locator('.author-nav').getByRole('button', { name: '자료 연결' }).click()
  await main.locator('.author-source', { hasText: '이전 방 버전 복원' }).getByRole('button', { name: '내용 보기, 수정' }).click()
  await expect(main.locator('h1')).toHaveText('기능 명세 수정')
  await expect(main.locator('fieldset[data-behavior-row="1"]').getByLabel('언제')).toHaveValue('저장된 방 버전이 있을 때')
  await expect(main.locator('fieldset[data-behavior-row="1"] .cm-md-strong')).toHaveText('선택한 버전')

  // 작성한 할 일 보기: 연결 문서에 명세, 구현, 모델이 모두 있다
  await page.locator('.author-nav').getByRole('button', { name: '작성한 할 일' }).click()
  const detail = page.locator('.task-detail')
  await expect(detail.locator('h2')).toHaveText('이전 방 버전 복원')
  await expect(detail.locator('.task-doc')).toHaveCount(4)
  await expect(detail.locator('.task-behavior-action').first()).toHaveText('선택한 버전을 복원한다')
  await expect(detail.locator('.task-steps')).toContainText('선택한 스냅샷을 읽는다')
  if (shots) await page.screenshot({ path: `${shots}/author-task-detail.png` })
  await expect.poll(async () => (await readMd(task.file)).data.links).toEqual([featureId, design.id, `${version.id}/복원 이력`, ref])
})
