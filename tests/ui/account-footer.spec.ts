import path from 'node:path'
import { test, expect } from './fixtures'

const after = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString()

test.use({ accountState: async ({}, use: (state: unknown | ((directory: string) => unknown)) => Promise<void>) => {
  await use((directory: string) => {
    const now = new Date().toISOString()
    const observation = (windows: { id: string; label: string; usedPercent: number; resetsAt: string }[], extra = {}) => ({ checkedAt: now, quotaCheckedAt: now, loggedIn: true, windows, ...extra })
    const account = (id: string) => ({ id, provider: 'codex', label: id, configDir: path.join(directory, id), enabled: true, minimumRemainingPercent: 0, blockWhenUnknown: false })
    return {
      version: 1,
      accounts: [account('codex-extreme'), account('codex-unknown')],
      selected: { codex: 'default-codex' },
      observations: {
        'default-claude': observation([{ id: 'five_hour', label: '5시간', usedPercent: 30, resetsAt: after(80) }, { id: 'seven_day', label: '7일', usedPercent: 85, resetsAt: after(7200) }]),
        'default-codex': observation([
          { id: 'model-x:primary', label: `모델 ${'가'.repeat(157)}`, usedPercent: 96, resetsAt: after(180) },
          { id: 'codex:secondary', label: 'Codex 7일', usedPercent: 74, resetsAt: after(7200) },
          { id: 'codex:primary', label: 'Codex 5시간', usedPercent: 19, resetsAt: after(80) }
        ], { plan: 'Pro' }),
        'codex-extreme': observation([{ id: 'codex:primary', label: 'Codex 5시간', usedPercent: 0, resetsAt: after(80) }, { id: 'codex:secondary', label: 'Codex 7일', usedPercent: 100, resetsAt: after(7200) }]),
        'codex-unknown': { checkedAt: now, loggedIn: false, windows: [], message: '로그인한 뒤 사용량을 확인하세요', retryAt: after(20) }
      }
    }
  })
} })

test('하단 상태줄에서 정규 사용률을 보고 hover와 키보드로 상세를 연다', async ({ orbit }) => {
  const page = orbit.page, trigger = page.getByRole('button', { name: '계정 사용량 상세' })
  await expect(page.locator('nav').getByRole('button', { name: '계정·사용량' })).toHaveCount(0)
  const status = page.locator('.app-status-bar')
  await expect(status).toBeVisible()
  await expect(trigger.getByRole('meter', { name: 'Codex Codex 7일 사용률' })).toHaveAttribute('aria-valuenow', '74')
  const geometry = await page.evaluate(() => {
    const bar = document.querySelector('.app-status-bar')!.getBoundingClientRect()
    const meter = document.querySelector('.usage-trigger .usage-bar')!.getBoundingClientRect()
    return { left: bar.left, bottom: bar.bottom, width: bar.width, viewWidth: innerWidth, viewHeight: innerHeight, meterWidth: meter.width, meterHeight: meter.height }
  })
  expect(Math.abs(geometry.left)).toBeLessThanOrEqual(1)
  expect(Math.abs(geometry.bottom - geometry.viewHeight)).toBeLessThanOrEqual(1)
  expect(Math.abs(geometry.width - geometry.viewWidth)).toBeLessThanOrEqual(1)
  expect(geometry.meterWidth).toBe(48)
  expect(geometry.meterHeight).toBe(6)
  await trigger.hover()
  const detail = page.getByRole('region', { name: '계정 사용량 상세' })
  await expect(detail).toBeVisible()
  const codex = detail.getByRole('button', { name: 'Codex 계정 상세' })
  await expect(codex.getByRole('meter', { name: 'Codex Codex 5시간 사용률' })).toHaveAttribute('aria-valuenow', '19')
  await expect(codex.getByRole('meter', { name: 'Codex Codex 7일 사용률' })).toHaveAttribute('aria-valuenow', '74')
  await expect(codex).not.toContainText('모델 가가가')
  await codex.hover()
  await expect(detail).toBeVisible()
  await detail.getByRole('button', { name: '간략' }).click()
  await expect(codex.getByRole('meter')).toHaveCount(1)
  await detail.getByRole('button', { name: '상세', exact: true }).click()
  await expect(codex.getByRole('meter')).toHaveCount(2)
  await detail.getByRole('button', { name: '사용량 새로고침' }).focus()
  await page.keyboard.press('Escape')
  await expect(detail).toHaveCount(0)
  await trigger.click()
  await detail.getByRole('button', { name: '계정 관리 및 사용량 세부 정보' }).click()
  await expect(page.getByRole('heading', { name: '계정·사용량' })).toBeVisible()
  await expect(detail).toHaveCount(0)
})

test('0과 100 사용률, 미확인 상태, 좁은 창의 긴 구간 이름을 구분한다', async ({ orbit }) => {
  const page = orbit.page
  await page.evaluate(() => window.orbit.invoke('selectAgentAccount', 'codex', 'codex-extreme'))
  const trigger = page.getByRole('button', { name: '계정 사용량 상세' })
  await expect(trigger.getByRole('meter', { name: 'Codex Codex 7일 사용률' })).toHaveAttribute('aria-valuenow', '100')
  await trigger.hover()
  let detail = page.getByRole('region', { name: '계정 사용량 상세' })
  let codex = detail.getByRole('button', { name: 'Codex 계정 상세' })
  await expect(codex.getByRole('meter', { name: 'Codex Codex 5시간 사용률' })).toHaveAttribute('aria-valuenow', '0')
  await expect(codex.getByRole('meter', { name: 'Codex Codex 7일 사용률' })).toHaveAttribute('aria-valuenow', '100')
  await page.evaluate(() => window.orbit.invoke('selectAgentAccount', 'codex', 'codex-unknown'))
  await expect(trigger).toContainText('로그인 필요')
  await expect(trigger.getByRole('meter', { name: /Codex/ })).toHaveCount(0)
  await codex.click()
  await expect(detail).toContainText('로그인한 뒤 사용량을 확인하세요')
  await expect(detail).toContainText('다시 확인')
  await page.evaluate(() => window.orbit.invoke('selectAgentAccount', 'codex', 'default-codex'))
  await expect(detail).toContainText('모델 가가가')
  await page.setViewportSize({ width: 960, height: 600 })
  const sizes = await detail.evaluate((element) => ({ client: element.clientWidth, scroll: element.scrollWidth }))
  expect(sizes.scroll).toBeLessThanOrEqual(sizes.client + 1)
  await expect(detail.getByRole('button', { name: '계정 관리 및 사용량 세부 정보' })).toBeInViewport()
  await page.emulateMedia({ colorScheme: null })
  await page.evaluate(() => window.orbit.invoke('setThemeMode', 'dark'))
  await expect.poll(() => page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches)).toBe(true)
  await expect(trigger).toBeVisible()
})
