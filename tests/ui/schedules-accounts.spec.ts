import { test, expect, type Orbit } from './fixtures'
import { savePipeline } from '../../src/core/pipelineStore'
import { readSettings, saveSettings } from '../../src/core/workspace'
import { localDateTime } from '../../src/core/automationSchedule'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import type { Page } from '@playwright/test'

async function openTab(orbit: Orbit, name: string) {
  await orbit.page.locator('nav').getByRole('button', { name: '자동화', exact: true }).click()
  const tabs = orbit.page.locator('.automation-page > .row .seg')
  await expect(tabs.getByRole('button')).toHaveText(['실행', '그래프', '예약'])
  await tabs.getByRole('button', { name, exact: true }).click()
}
async function openAccounts(orbit: Orbit) {
  await orbit.page.getByRole('button', { name: '계정 사용량 상세' }).click()
  await orbit.page.getByRole('button', { name: '계정 관리 및 사용량 세부 정보' }).click()
}
async function accountSelect(page: Page, provider: 'Codex' | 'Claude Code') {
  const select = page.getByLabel(`${provider} 현재 계정`, { exact: true })
  if (!await select.isVisible()) {
    await page.getByRole('button', { name: '계정 사용량 상세' }).click()
    const summary = page.getByRole('button', { name: `${provider} 계정 상세` })
    if (await summary.getAttribute('aria-expanded') !== 'true') await summary.click()
  }
  return select
}
async function graph(orbit: Orbit) {
  return savePipeline(orbit.ctx, { title: '예약 검증 그래프', nodes: [
    { id: 'start', kind: 'start', terminal: 'new', text: '' },
    { id: 'text', kind: 'text', terminal: 'new', text: '예약 출력' },
    { id: 'print', kind: 'print', terminal: 'new', text: '' }
  ], edges: [{ from: 'start', to: 'print' }, { from: 'text', to: 'print' }] })
}

test('세 예약 방식을 저장하고 다시 열며 일시정지·재개·삭제한다', async ({ orbit }) => {
  await graph(orbit); await openTab(orbit, '예약')
  for (const kind of ['daily', 'interval', 'once']) {
    await orbit.page.getByRole('button', { name: '새 예약', exact: true }).click()
    await orbit.page.getByLabel('예약 이름', { exact: true }).fill(`예약 ${kind}`)
    await orbit.page.getByLabel('예약 방식', { exact: true }).selectOption(kind)
    if (kind === 'daily') await orbit.page.getByLabel('매일 실행 시각').fill('23:58')
    if (kind === 'interval') { await orbit.page.getByLabel('반복 간격').fill('4'); await orbit.page.getByLabel('간격 단위').selectOption('hours') }
    if (kind === 'once') await orbit.page.getByLabel('실행 날짜와 시각').fill(localDateTime(Date.now() + 86400_000))
    await orbit.page.getByRole('button', { name: '예약 저장', exact: true }).click()
    await expect(orbit.page.getByRole('article', { name: `예약 ${kind}`, exact: true })).toBeVisible()
  }
  const row = orbit.page.getByRole('article', { name: '예약 interval', exact: true })
  await row.getByRole('button', { name: '일시정지', exact: true }).click(); await expect(row).toContainText('꺼짐')
  await row.getByRole('button', { name: '다시 켜기', exact: true }).click(); await expect(row).toContainText('예약 켜짐')
  await orbit.page.evaluate(async (dir) => { await window.orbit.invoke('closeProject'); await window.orbit.invoke('openProject', dir) }, orbit.ctx.projectDir)
  await orbit.page.reload(); await openTab(orbit, '예약')
  await expect(orbit.page.locator('.schedule-card')).toHaveCount(3)
  await row.getByRole('button', { name: '편집', exact: true }).click(); await expect(orbit.page.getByLabel('반복 간격')).toHaveValue('4')
  await orbit.page.getByRole('button', { name: '취소', exact: true }).click()
  await orbit.app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }) })
  await row.getByRole('button', { name: '삭제', exact: true }).click()
  await expect(row).toHaveCount(0)
})

test.describe('다른 계정으로 새 터미널', () => {
test.use({ accountState: async ({}, use: (state: unknown | ((directory: string) => unknown | Promise<unknown>)) => Promise<void>) => { await use(async (directory: string) => {
  await Promise.all(['account-a', 'account-b'].map((id) => fs.mkdir(path.join(directory, id))))
  const now = new Date().toISOString()
  const account = (id: string) => ({ id, provider: 'codex', label: id === 'account-a' ? '계정 A' : '계정 B', configDir: path.join(directory, id), enabled: true, minimumRemainingPercent: 10, blockWhenUnknown: true })
  const observation = (usedPercent: number) => ({ checkedAt: now, quotaCheckedAt: now, loggedIn: true, windows: [{ id: 'week', label: '7일', usedPercent, resetsAt: new Date(Date.now() + 3600_000).toISOString() }] })
  return { version: 1, accounts: [account('account-a'), account('account-b')], observations: { 'default-codex': observation(10), 'account-a': observation(20), 'account-b': observation(95) }, selected: { codex: 'account-a' } }
}) } })

async function installLocalCodex(orbit: Orbit) {
  // Keep a real local child alive without reading credentials or making model requests.
  const cli = path.join(orbit.directory, 'busy-codex.cjs')
  await fs.writeFile(cli, `const fs = require('node:fs');\nconst path = require('node:path');\nfs.writeFileSync(path.join(process.env.CODEX_HOME, 'fixture-cli-running.json'), JSON.stringify({ pid: process.pid, home: process.env.CODEX_HOME }));\nprocess.stdin.resume();\nsetInterval(() => {}, 60_000);\n`)
  await fs.mkdir(path.join(orbit.isolatedHome, '.codex'), { recursive: true })
  const quote = (value: string) => process.platform === 'win32' ? `"${value.replaceAll('"', '`"')}"` : `'${value.replaceAll("'", "'\\''")}'`
  const settings = await readSettings(orbit.ctx)
  await saveSettings(orbit.ctx, { ...settings, codexCommand: `${process.platform === 'win32' ? '& ' : ''}${quote(process.execPath)} ${quote(cli)}` })
}

async function runningCli(home: string) {
  const state = JSON.parse(await fs.readFile(path.join(home, 'fixture-cli-running.json'), 'utf8')) as { pid: number; home: string }
  process.kill(state.pid, 0)
  return state
}

async function waitForCli(home: string) {
  await expect.poll(async () => runningCli(home).then((state) => state.home).catch(() => undefined)).toBe(home)
}

test('기존 대화를 유지한 채 선택한 계정의 새 탭을 열고 재열기에도 계정을 보존한다', async ({ orbit }, testInfo) => {
  await installLocalCodex(orbit)
  await orbit.page.locator('nav').getByRole('button', { name: '터미널', exact: true }).click()
  const source = await orbit.page.evaluate(() => window.orbit.invoke('termCreate', 'codex', undefined, undefined, 'account-a')) as { id: string; accountId: string; sessionId?: string; pid: number }
  await expect(orbit.page.getByRole('tab', { name: /Codex/ })).toBeVisible()
  const sourceHome = path.join(orbit.directory, 'account-a')
  await waitForCli(sourceHome)
  // Resolve the integration directory Orbit generated for this tab. Windows may
  // canonicalize the project path differently (for example RUNNER~1 vs RunnerAdmin).
  const terminalRoot = path.join(orbit.directory, 'profile', 'terminals')
  const sessions = (await fs.readdir(terminalRoot, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && entry.name.endsWith('.json.sessions'))
    .map((entry) => path.join(terminalRoot, entry.name, source.id))
  const sourceSessions = (await Promise.all(sessions.map(async (directory) =>
    fs.stat(path.join(directory, 'state.json')).then(() => directory, () => undefined)
  ))).filter((directory): directory is string => directory !== undefined)
  expect(sourceSessions).toHaveLength(1)
  await fs.writeFile(path.join(sourceSessions[0], 'agent.working'), 'working\n')
  await expect.poll(async () => (await orbit.page.evaluate(() => window.orbit.invoke('termState')) as { tabs: { id: string; activity?: string }[] }).tabs.find((tab) => tab.id === source.id)?.activity).toBe('working')
  await orbit.page.getByRole('button', { name: '새 계정으로 새 터미널', exact: true }).click()
  await expect(orbit.page.getByText('기존 대화와 터미널은 그대로 유지합니다. 선택한 계정으로 새 대화를 시작합니다.')).toBeVisible()
  await orbit.page.getByLabel('새 터미널 계정').selectOption('account-b')
  const launch = orbit.page.getByRole('button', { name: '새 터미널 열기' })
  await expect(orbit.page.getByRole('alert')).toContainText('잔여 사용량이 설정한 10% 이하')
  await expect(launch).toBeDisabled()
  const setTarget = async (enabled: boolean) => orbit.page.evaluate((input) => window.orbit.invoke('saveAgentAccount', input), { id: 'account-b', provider: 'codex', label: '계정 B', enabled, minimumRemainingPercent: 0, blockWhenUnknown: true })
  await setTarget(false)
  await expect(orbit.page.getByRole('alert')).toContainText('사용 중지한 계정')
  await expect(launch).toBeDisabled()
  await setTarget(true)
  await expect(launch).toBeEnabled()
  await launch.click()
  const state = await orbit.page.evaluate(() => window.orbit.invoke('termState')) as { tabs: { id: string; accountId?: string; sessionId?: string; activity?: string; pid?: number; exited?: number }[]; active: string }
  expect(state.tabs).toHaveLength(2)
  expect(state.tabs.find((tab) => tab.id === source.id)).toMatchObject({ accountId: 'account-a', sessionId: source.sessionId, pid: source.pid, activity: 'working' })
  expect(state.tabs.find((tab) => tab.id === source.id)?.exited).toBeUndefined()
  await runningCli(sourceHome)
  expect(state.tabs.find((tab) => tab.id === state.active)?.accountId).toBe('account-b')
  await waitForCli(path.join(orbit.directory, 'account-b'))
  const screenshot = testInfo.outputPath('busy-source-new-account.png')
  await orbit.page.screenshot({ path: screenshot })
  await testInfo.attach('busy source and new account', { path: screenshot, contentType: 'image/png' })
  await orbit.page.reload()
  const reopened = await orbit.page.evaluate(() => window.orbit.invoke('termState')) as { tabs: { id: string; accountId?: string; sessionId?: string; pid?: number; activity?: string; exited?: number }[] }
  expect(reopened.tabs.map((tab) => tab.accountId).sort()).toEqual(['account-a', 'account-b'])
  expect(reopened.tabs.find((tab) => tab.id === source.id)).toMatchObject({ accountId: 'account-a', sessionId: source.sessionId, pid: source.pid, activity: 'working' })
  expect(reopened.tabs.find((tab) => tab.id === source.id)?.exited).toBeUndefined()
  await runningCli(sourceHome)
  const ids = await orbit.page.evaluate(() => window.orbit.invoke('termState')) as { tabs: { id: string }[] }
  for (const tab of ids.tabs) await orbit.page.evaluate((id) => window.orbit.invoke('termKill', id), tab.id)
})

test('선택한 대상 계정이 사용 중지·등록 해제돼도 보이는 계정과 실행 대상이 일치한다', async ({ orbit }) => {
  await installLocalCodex(orbit)
  await orbit.page.locator('nav').getByRole('button', { name: '터미널', exact: true }).click()
  await orbit.page.evaluate(() => window.orbit.invoke('termCreate', 'codex', undefined, undefined, 'account-a'))
  await waitForCli(path.join(orbit.directory, 'account-a'))
  await orbit.page.getByRole('button', { name: '새 계정으로 새 터미널', exact: true }).click()
  const selector = orbit.page.getByLabel('새 터미널 계정')
  await selector.selectOption('account-b')
  await expect(selector).toHaveValue('account-b')
  const update = (enabled: boolean) => orbit.page.evaluate((input) => window.orbit.invoke('saveAgentAccount', input), { id: 'account-b', provider: 'codex', label: '계정 B', enabled, minimumRemainingPercent: 10, blockWhenUnknown: true })
  await update(false)
  await expect(selector).toHaveValue('account-b')
  await expect(selector.locator('option:checked')).toContainText('사용 중지')
  await expect(orbit.page.getByRole('button', { name: '새 터미널 열기' })).toBeDisabled()
  await update(true)
  await orbit.page.evaluate(() => window.orbit.invoke('removeAgentAccount', 'account-b'))
  await expect(selector).toHaveValue('account-b')
  await expect(selector.locator('option:checked')).toContainText('등록 해제된 계정')
  await selector.selectOption('default-codex')
  await expect(orbit.page.getByRole('button', { name: '새 터미널 열기' })).toBeEnabled()
  await orbit.page.getByRole('button', { name: '새 터미널 열기' }).click()
  await waitForCli(path.join(orbit.isolatedHome, '.codex'))
  const state = await orbit.page.evaluate(() => window.orbit.invoke('termState')) as { tabs: { id: string; accountId?: string }[]; active: string }
  expect(state.tabs.find((tab) => tab.id === state.active)?.accountId).toBe('default-codex')
  expect(state.tabs.some((tab) => tab.accountId === 'account-a')).toBe(true)
  for (const tab of state.tabs) await orbit.page.evaluate((id) => window.orbit.invoke('termKill', id), tab.id)
})

test('기본 계정 변경에서 취소·기존 세션 유지·새 세션 시작을 고르고 작업 중인 원래 대화를 보존한다', async ({ orbit }, testInfo) => {
  await installLocalCodex(orbit)
  await orbit.page.locator('nav').getByRole('button', { name: '터미널', exact: true }).click()
  const source = await orbit.page.evaluate(() => window.orbit.invoke('termCreate', 'codex', undefined, undefined, 'account-a')) as { id: string; accountId: string; sessionId?: string; pid: number }
  await waitForCli(path.join(orbit.directory, 'account-a'))
  const terminalRoot = path.join(orbit.directory, 'profile', 'terminals')
  const candidates = (await fs.readdir(terminalRoot, { withFileTypes: true })).filter((entry) => entry.isDirectory() && entry.name.endsWith('.json.sessions')).map((entry) => path.join(terminalRoot, entry.name, source.id))
  const sessions = (await Promise.all(candidates.map(async (directory) => fs.stat(path.join(directory, 'state.json')).then(() => directory, () => undefined)))).filter((directory): directory is string => directory !== undefined)
  expect(sessions).toHaveLength(1)
  await fs.writeFile(path.join(sessions[0], 'agent.working'), 'working\n')
  await expect.poll(async () => (await orbit.page.evaluate(() => window.orbit.invoke('termPeekAccountSource', 'codex', 'account-b')) as { id: string } | null)?.id).toBe(source.id)
  const selected = await accountSelect(orbit.page, 'Codex')
  await selected.selectOption('account-b')
  const dialog = orbit.page.locator('.modal').filter({ has: orbit.page.getByRole('heading', { name: '계정 변경' }) })
  await expect(dialog).toContainText('현재 “Codex” 대화는 계정 A 계정으로 계속 실행됩니다')
  await expect(dialog.getByRole('button', { name: '기존 세션 유지' })).toBeVisible()
  await expect(dialog.getByRole('button', { name: '새 계정으로 새 세션 시작' })).toBeDisabled()
  await expect(dialog.getByRole('button', { name: '취소' })).toBeVisible()
  const screenshot = testInfo.outputPath('account-choice-busy.png')
  await orbit.page.screenshot({ path: screenshot })
  await testInfo.attach('busy account choice', { path: screenshot, contentType: 'image/png' })
  await dialog.getByRole('button', { name: '취소' }).click()
  await expect(await accountSelect(orbit.page, 'Codex')).toHaveValue('account-a')
  expect((await orbit.page.evaluate(() => window.orbit.invoke('termState')) as { tabs: { id: string }[] }).tabs).toHaveLength(1)

  await (await accountSelect(orbit.page, 'Codex')).selectOption('account-b')
  await dialog.getByRole('button', { name: '기존 세션 유지' }).click()
  await expect(await accountSelect(orbit.page, 'Codex')).toHaveValue('account-b')
  const kept = await orbit.page.evaluate(() => window.orbit.invoke('termState')) as { active: string; tabs: { id: string; pid: number; accountId?: string; sessionId?: string; activity?: string }[] }
  expect(kept.active).toBe(source.id)
  expect(kept.tabs).toHaveLength(1)
  expect(kept.tabs[0]).toMatchObject({ id: source.id, pid: source.pid, accountId: 'account-a', sessionId: source.sessionId, activity: 'working' })
  await runningCli(path.join(orbit.directory, 'account-a'))

  await openAccounts(orbit)
  await orbit.page.getByRole('article', { name: 'Codex 기본 계정' }).getByRole('button', { name: '이 계정으로 전환' }).click()
  await expect(dialog).toContainText('계정 A 계정으로 계속 실행됩니다')
  await dialog.getByRole('button', { name: '새 계정으로 새 세션 시작' }).click()
  await expect(orbit.page.locator('nav').getByRole('button', { name: '터미널', exact: true })).toHaveClass(/on/)
  const fresh = await orbit.page.evaluate(() => window.orbit.invoke('termState')) as { active: string; tabs: { id: string; accountId?: string; sessionId?: string; pid: number; activity?: string; exited?: number }[] }
  expect(fresh.tabs).toHaveLength(2)
  expect(fresh.tabs.find((tab) => tab.id === source.id)).toMatchObject({ pid: source.pid, accountId: 'account-a', sessionId: source.sessionId, activity: 'working' })
  expect(fresh.tabs.find((tab) => tab.id === source.id)?.exited).toBeUndefined()
  expect(fresh.tabs.find((tab) => tab.id === fresh.active)?.accountId).toBe('default-codex')
  await waitForCli(path.join(orbit.isolatedHome, '.codex'))
  await orbit.page.reload()
  const reopened = await orbit.page.evaluate(() => window.orbit.invoke('termState')) as { tabs: { id: string; accountId?: string; pid: number }[] }
  expect(reopened.tabs.map((tab) => tab.accountId).sort()).toEqual(['account-a', 'default-codex'])
  expect(reopened.tabs.find((tab) => tab.id === source.id)?.pid).toBe(source.pid)
  await runningCli(path.join(orbit.directory, 'account-a'))
  for (const tab of reopened.tabs) await orbit.page.evaluate((id) => window.orbit.invoke('termKill', id), tab.id)
})

test('쉬는 세션의 계정 선택 중 다른 창에서 기본 계정을 바꾸면 재확인을 요구하고 새 세션은 별도로 연다', async ({ orbit }) => {
  await installLocalCodex(orbit)
  await orbit.page.locator('nav').getByRole('button', { name: '터미널', exact: true }).click()
  const source = await orbit.page.evaluate(() => window.orbit.invoke('termCreate', 'codex', undefined, undefined, 'account-a')) as { id: string; pid: number; sessionId?: string }
  await waitForCli(path.join(orbit.directory, 'account-a'))
  await expect.poll(async () => (await orbit.page.evaluate(() => window.orbit.invoke('termState')) as { tabs: { id: string; activity?: string }[] }).tabs.find((tab) => tab.id === source.id)?.activity).toBe('idle')
  const selected = await accountSelect(orbit.page, 'Codex')
  await selected.selectOption('default-codex')
  const dialog = orbit.page.locator('.modal').filter({ has: orbit.page.getByRole('heading', { name: '계정 변경' }) })
  await expect(dialog.getByRole('button', { name: '새 계정으로 새 세션 시작' })).toBeEnabled()
  await orbit.page.evaluate(() => window.orbit.invoke('selectAgentAccount', 'codex', 'account-b'))
  await dialog.getByRole('button', { name: '기존 세션 유지' }).click()
  await expect(dialog.getByRole('alert')).toContainText('다른 창에서 실행 계정이 변경되었습니다')
  expect((await orbit.page.evaluate(() => window.orbit.invoke('termState')) as { tabs: { id: string }[] }).tabs.map((tab) => tab.id)).toEqual([source.id])
  await dialog.getByRole('button', { name: '취소' }).click()
  await expect(await accountSelect(orbit.page, 'Codex')).toHaveValue('account-b')
  await orbit.page.evaluate(() => window.orbit.invoke('selectAgentAccount', 'codex', 'account-a'))
  await expect(await accountSelect(orbit.page, 'Codex')).toHaveValue('account-a')
  await (await accountSelect(orbit.page, 'Codex')).selectOption('default-codex')
  await dialog.getByRole('button', { name: '새 계정으로 새 세션 시작' }).click()
  await waitForCli(path.join(orbit.isolatedHome, '.codex'))
  const result = await orbit.page.evaluate(() => window.orbit.invoke('termState')) as { active: string; tabs: { id: string; accountId?: string; pid: number; sessionId?: string }[] }
  expect(result.tabs).toHaveLength(2)
  expect(result.tabs.find((tab) => tab.id === source.id)).toMatchObject({ accountId: 'account-a', pid: source.pid, sessionId: source.sessionId })
  expect(result.tabs.find((tab) => tab.id === result.active)?.accountId).toBe('default-codex')
  await runningCli(path.join(orbit.directory, 'account-a'))
  await expect(await accountSelect(orbit.page, 'Codex')).toHaveValue('default-codex')
  for (const tab of result.tabs) await orbit.page.evaluate((id) => window.orbit.invoke('termKill', id), tab.id)
})

test('같은 프로젝트의 두 창은 활성 탭을 공유해 보이는 세션의 계정으로 선택 창을 연다', async ({ orbit }) => {
  await installLocalCodex(orbit)
  await orbit.page.locator('nav').getByRole('button', { name: '터미널', exact: true }).click()
  const a = await orbit.page.evaluate(() => window.orbit.invoke('termCreate', 'codex', undefined, undefined, 'account-a')) as { id: string }
  await waitForCli(path.join(orbit.directory, 'account-a'))
  const opening = orbit.app.waitForEvent('window')
  await orbit.page.getByRole('button', { name: '새 창', exact: true }).click()
  const second = await opening
  await second.evaluate((dir) => window.orbit.invoke('openProject', dir), orbit.ctx.projectDir)
  await second.reload()
  await expect(second.locator('.brand-name')).toContainText('Markdown UI QA')
  await second.locator('nav').getByRole('button', { name: '터미널', exact: true }).click()
  const b = await second.evaluate(() => window.orbit.invoke('openAgentAccount', 'account-b')) as { id: string }
  await waitForCli(path.join(orbit.directory, 'account-b'))
  await second.evaluate((id) => window.orbit.invoke('termActivate', id), a.id)
  await expect(orbit.page.getByRole('tab', { name: /Codex$/ })).toHaveAttribute('aria-selected', 'true')
  await second.evaluate((id) => window.orbit.invoke('termActivate', id), b.id)
  await expect(orbit.page.getByRole('tab', { name: /계정 B$/ })).toHaveAttribute('aria-selected', 'true')
  await (await accountSelect(orbit.page, 'Codex')).selectOption('default-codex')
  const dialog = orbit.page.locator('.modal').filter({ has: orbit.page.getByRole('heading', { name: '계정 변경' }) })
  await expect(dialog).toContainText('“계정 B” 대화는 계정 B 계정으로 계속 실행됩니다')
  await dialog.getByRole('button', { name: '취소' }).click()
  await orbit.page.evaluate((id) => window.orbit.invoke('termActivate', id), a.id)
  await expect(second.getByRole('tab', { name: /Codex$/ })).toHaveAttribute('aria-selected', 'true')
  await (await accountSelect(second, 'Codex')).selectOption('default-codex')
  await expect(second.locator('.modal').filter({ has: second.getByRole('heading', { name: '계정 변경' }) })).toContainText('“Codex” 대화는 계정 A 계정으로 계속 실행됩니다')
  await second.locator('.modal').getByRole('button', { name: '취소' }).click()
  for (const id of [a.id, b.id]) await orbit.page.evaluate((tabId) => window.orbit.invoke('termKill', tabId), id)
  await second.close()
})
})

test('예약한 시각에 실제 그래프를 한 번 실행하고 실행 기록에서 예약 이름을 표시한다', async ({ orbit }) => {
  await graph(orbit); await openTab(orbit, '예약')
  const due = localDateTime(Date.now() + 120_000)
  await orbit.page.getByRole('button', { name: '새 예약', exact: true }).click()
  await orbit.page.getByLabel('예약 이름', { exact: true }).fill('한 번 실행 검증')
  await orbit.page.getByLabel('예약 방식', { exact: true }).selectOption('once')
  await orbit.page.getByLabel('실행 날짜와 시각').fill(due)
  await orbit.page.getByRole('button', { name: '예약 저장', exact: true }).click()
  await expect(orbit.page.getByRole('article', { name: '한 번 실행 검증', exact: true })).toBeVisible()
  // 생산 코드의 타이머를 그대로 두고 Electron 메인 프로세스의 시계만 이동한다.
  await orbit.app.evaluate((_electron, now) => { Date.now = () => now }, new Date(due).getTime() + 1)
  await expect(orbit.page.getByRole('article', { name: '한 번 실행 검증', exact: true })).toContainText('실행됨')
  await openTab(orbit, '실행')
  await expect(orbit.page.locator('.run-table tbody tr')).toHaveCount(1)
  await expect(orbit.page.locator('.run-table')).toContainText('예약: 한 번 실행 검증')
  await expect(orbit.page.locator('.run-table')).toContainText('완료')
  await orbit.page.reload(); await openTab(orbit, '실행')
  await expect(orbit.page.locator('.run-table tbody tr')).toHaveCount(1)
})

test('계정을 등록하고 쿼터 정책을 저장한 뒤 예약의 실행 계정으로 선택한다', async ({ orbit }) => {
  await graph(orbit); await openAccounts(orbit)
  await orbit.page.getByRole('button', { name: '계정 등록', exact: true }).click()
  await orbit.page.getByLabel('제공자', { exact: true }).selectOption('codex')
  await orbit.page.getByLabel('계정 이름', { exact: true }).fill('업무 Codex')
  await orbit.page.getByLabel('이 잔여량 이하이면 새 실행 보류 (%)').fill('20')
  await orbit.page.getByLabel('최신 사용량이 미확인이면 실행 보류').check()
  await orbit.page.getByRole('button', { name: '계정 저장', exact: true }).click()
  const card = orbit.page.getByRole('article', { name: '업무 Codex', exact: true })
  await expect(card).toContainText('사용량 미확인')
  expect(await card.evaluate((node) => [...node.childNodes].some((child) => child.nodeType === Node.TEXT_NODE && child.textContent?.trim() === '0'))).toBe(false)
  await card.getByRole('button', { name: '계정 설정', exact: true }).click()
  await expect(orbit.page.getByLabel('이 잔여량 이하이면 새 실행 보류 (%)')).toHaveValue('20')
  await expect(orbit.page.getByLabel('CLI 설정 폴더', { exact: true })).toBeDisabled()
  await orbit.page.getByRole('button', { name: '취소', exact: true }).click()
  await openTab(orbit, '예약'); await orbit.page.getByRole('button', { name: '새 예약', exact: true }).click()
  await orbit.page.getByLabel('예약 이름', { exact: true }).fill('업무 계정 예약')
  await orbit.page.getByLabel('Codex 실행 계정', { exact: true }).selectOption({ label: '업무 Codex' })
  await orbit.page.getByRole('button', { name: '예약 저장', exact: true }).click()
  const row = orbit.page.getByRole('article', { name: '업무 계정 예약', exact: true })
  await row.getByRole('button', { name: '편집', exact: true }).click()
  await expect(orbit.page.getByLabel('Codex 실행 계정', { exact: true }).locator('option:checked')).toHaveText('업무 Codex')
})

test.describe('저장된 사용량', () => {
test.use({ accountState: async ({}, use: (state: unknown) => Promise<void>) => { await use({ version: 1, accounts: [], observations: { 'default-codex': { checkedAt: new Date().toISOString(), quotaCheckedAt: new Date().toISOString(), loggedIn: true, email: 'qa@example.test', plan: 'pro', windows: [{ id: 'week', label: '7일', usedPercent: 95, resetsAt: new Date(Date.now() + 3600_000).toISOString() }] } } }) } })
test('사용률과 초기화까지 남은 시간을 표시하고 잔여량 정책을 즉시 반영한다', async ({ orbit }) => {
  await openAccounts(orbit)
  const card = orbit.page.getByRole('article', { name: 'Codex 기본 계정', exact: true })
  await expect(card.getByRole('meter', { name: 'Codex 기본 계정 7일 사용률' })).toHaveAttribute('aria-valuenow', '95')
  await expect(card).toContainText('초기화')
  await card.getByRole('button', { name: '계정 설정', exact: true }).click()
  await orbit.page.getByLabel('이 잔여량 이하이면 새 실행 보류 (%)').fill('10')
  await orbit.page.getByRole('button', { name: '계정 저장', exact: true }).click()
  await expect(card).toContainText('잔여 사용량이 설정한 10% 이하')
  await orbit.page.reload(); await openAccounts(orbit); await expect(card.getByRole('meter', { name: 'Codex 기본 계정 7일 사용률' })).toHaveAttribute('aria-valuenow', '95')
})
})
