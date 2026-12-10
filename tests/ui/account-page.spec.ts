import path from 'node:path'
import { test, expect } from './fixtures'

const after = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString()

test.use({ accountState: async ({}, use: (state: unknown | ((directory: string) => unknown)) => Promise<void>) => {
  const now = new Date().toISOString()
  const observation = (windows: { id: string; label: string; usedPercent: number; resetsAt: string }[], extra = {}) => ({ checkedAt: now, quotaCheckedAt: now, loggedIn: true, windows, ...extra })
  await use((directory: string) => ({ version: 1, accounts: [
    { id: 'work-codex', provider: 'codex', label: '업무 Codex 계정', configDir: path.join(directory, 'synthetic-codex'), enabled: true, minimumRemainingPercent: 10, blockWhenUnknown: false },
    { id: 'sleep-claude', provider: 'claude', label: '로그인이 필요한 개인 Claude 계정', configDir: path.join(directory, 'synthetic-claude'), enabled: false, minimumRemainingPercent: 0, blockWhenUnknown: true }
  ], selected: { codex: 'work-codex' }, observations: {
    'default-claude': observation([{ id: 'five_hour', label: '5시간', usedPercent: 30, resetsAt: after(2) }, { id: 'seven_day', label: '7일', usedPercent: 85, resetsAt: after(24 * 5) }]),
    'default-codex': observation([{ id: 'codex:primary', label: 'Codex 5시간', usedPercent: 0, resetsAt: after(2) }, { id: 'codex:secondary', label: 'Codex 7일', usedPercent: 74, resetsAt: after(24 * 5) }], { email: 'default@example.test', plan: 'Pro' }),
    'work-codex': observation([{ id: 'codex:primary', label: 'Codex 5시간', usedPercent: 19, resetsAt: after(2) }, { id: 'codex:secondary', label: 'Codex 7일', usedPercent: 100, resetsAt: after(24 * 5) }], { email: 'long-account-identity@example.test', plan: 'Pro' }),
    'sleep-claude': { checkedAt: now, loggedIn: false, windows: [], message: 'Claude CLI를 실행할 수 없습니다', retryAt: after(1) }
  } }))
} })

async function openAccounts(page: import('@playwright/test').Page) {
  await page.getByRole('button', { name: '계정 사용량 상세' }).click()
  await page.getByRole('button', { name: '계정 관리 및 사용량 세부 정보' }).click()
  await expect(page.getByRole('heading', { name: '계정·사용량' })).toBeVisible()
}

test('계정 페이지가 하단 사용량 표시와 같은 막대를 쓰고 주요 작업을 노출한다', async ({ orbit }, testInfo) => {
  const page = orbit.page
  await openAccounts(page)
  const work = page.getByRole('article', { name: '업무 Codex 계정' })
  await expect(work.getByRole('meter', { name: '업무 Codex 계정 Codex 5시간 사용률' })).toHaveAttribute('aria-valuenow', '19')
  await expect(work.getByRole('meter', { name: '업무 Codex 계정 Codex 7일 사용률' })).toHaveAttribute('aria-valuenow', '100')
  await expect(page.getByRole('article', { name: 'Codex 기본 계정' }).getByRole('meter', { name: 'Codex 기본 계정 Codex 5시간 사용률' })).toHaveAttribute('aria-valuenow', '0')
  await expect(work.getByRole('button', { name: '계정 설정' })).toBeVisible()
  await expect(work.getByRole('button', { name: '로그인 / 터미널 열기' })).toBeVisible()
  await expect(page.getByRole('button', { name: '계정 등록' })).toBeVisible()
  const disabled = page.getByRole('article', { name: '로그인이 필요한 개인 Claude 계정' })
  await expect(disabled).toContainText('로그인 필요')
  await expect(disabled).toContainText('사용 중지한 계정입니다')
  await expect(disabled.getByText('Claude CLI를 실행할 수 없습니다')).toBeHidden()
  await disabled.getByText('추가 정보').click()
  await expect(disabled.getByText('Claude CLI를 실행할 수 없습니다')).toBeVisible()
  await disabled.getByText('추가 정보').click()
  await expect(work.locator('progress')).toHaveCount(0)
  await expect(work.getByText('CLI 설정 폴더')).toBeHidden()
  await work.getByText('추가 정보').click()
  await expect(work.getByText('CLI 설정 폴더')).toBeVisible()
  await expect(work.getByRole('button', { name: '등록 해제' })).toBeDisabled()
  await work.getByText('추가 정보').click()
  await page.emulateMedia({ colorScheme: null })
  for (const theme of ['dark', 'light'] as const) {
    await page.evaluate((mode) => window.orbit.invoke('setThemeMode', mode), theme)
    await expect.poll(() => page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches)).toBe(theme === 'dark')
    await page.screenshot({ path: testInfo.outputPath(`account-page-after-${theme}.png`) })
  }
  await page.setViewportSize({ width: 960, height: 600 })
  const geometry = await page.evaluate(() => { const list = document.querySelector('.account-list')!, page = list.closest('.page')!; return { pageWidth: list.getBoundingClientRect().width, scrollWidth: page.scrollWidth, clientWidth: page.clientWidth } })
  expect(geometry.pageWidth).toBeGreaterThan(0)
  expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth + 1)
  await page.screenshot({ path: testInfo.outputPath('account-page-after-960-light.png') })
})

test('지난 사용량은 현재 수치처럼 표시하지 않는다', async ({ orbit }) => {
  const page = orbit.page
  await page.addInitScript(() => { const current = Date.now(); Date.now = () => current + 16 * 60_000 })
  await page.reload()
  await openAccounts(page)
  const codex = page.getByRole('article', { name: 'Codex 기본 계정' })
  await expect(codex.getByText('현재 사용량 미확인')).toBeVisible()
  await expect(codex.getByRole('meter')).toHaveCount(0)
  await expect(codex).not.toContainText('0%')
})
