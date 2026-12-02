import { createServer } from 'node:http'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { probeAgentAccount } from '../src/main/agentAccountProbe'
import { AgentAccountStore } from '../src/main/agentAccountStore'
import { CLAUDE_USAGE_URL, UsageQueryError, queryClaudeUsage } from '../src/main/claudeUsage'
import type { AgentAccount } from '../src/core/agentAccounts'
import { tempDir } from './helpers'

const dirs: string[] = []
afterEach(async () => { for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }) })

async function account(provider: AgentAccount['provider']): Promise<AgentAccount> {
  const configDir = await tempDir(`orbit-${provider}-isolated-`)
  dirs.push(configDir)
  return { id: `isolated-${provider}`, provider, label: '격리된 테스트 계정', configDir, enabled: true, minimumRemainingPercent: 0, blockWhenUnknown: false }
}

it('Claude 사용량 요청을 실제 HTTP 소켓으로 보내고 429와 리다이렉트를 처리한다', async () => {
  const claude = await account('claude')
  await fs.writeFile(path.join(claude.configDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'synthetic-test-token' } }))
  let route = '/usage', seenPath = '', seenAuthorization = ''
  const server = createServer((request, response) => {
    seenPath = request.url ?? ''
    seenAuthorization = request.headers.authorization ?? ''
    if (route === '/rate-limit') { response.writeHead(429, { 'retry-after': '120' }); response.end(); return }
    if (route === '/redirect') { response.writeHead(302, { location: '/usage' }); response.end(); return }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ five_hour: { utilization: 40, resets_at: new Date(Date.now() + 3600_000).toISOString() }, seven_day: { utilization: 20, resets_at: new Date(Date.now() + 86400_000).toISOString() } }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('테스트 HTTP 주소를 가져올 수 없습니다')
    const transport = (url: string, init?: RequestInit) => {
      expect(url).toBe(CLAUDE_USAGE_URL)
      return fetch(`http://127.0.0.1:${address.port}${route}`, init)
    }
    const windows = await queryClaudeUsage(claude, transport)
    expect(windows.map(({ id, usedPercent }) => ({ id, usedPercent }))).toEqual([{ id: 'five_hour', usedPercent: 40 }, { id: 'seven_day', usedPercent: 20 }])
    expect(seenPath).toBe('/usage')
    expect(seenAuthorization).toBe('Bearer synthetic-test-token')
    route = '/rate-limit'
    await expect(queryClaudeUsage(claude, transport)).rejects.toMatchObject({ retryAt: expect.any(String) } satisfies Partial<UsageQueryError>)
    route = '/redirect'
    await expect(queryClaudeUsage(claude, transport)).rejects.toThrow('연결할 수 없습니다')
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())) }
})

it.skipIf(process.env.ORBIT_REAL_ACCOUNT_CLI !== '1')('설치된 CLI를 격리된 로그아웃 프로필에서 읽기 전용으로 조회한다', async () => {
  for (const provider of ['codex', 'claude'] as const) {
    const observation = await probeAgentAccount(await account(provider))
    expect(observation.loggedIn).not.toBe(true)
    expect(observation.windows).toEqual([])
  }
}, 45_000)

it.each(['headers', 'body'] as const)('Claude 실사용량 HTTP %s 대기를 종료하면 요청과 저장 작업이 함께 취소된다', async (phase) => {
  const claude = await account('claude'), root = await tempDir('orbit-usage-abort-')
  dirs.push(root)
  await fs.writeFile(path.join(claude.configDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'synthetic-abort-token' } }))
  const script = path.join(root, 'fake-auth.cjs')
  await fs.writeFile(script, "process.stdout.write(JSON.stringify({loggedIn:true,email:'fixture@example.test',authMethod:'oauth'}))")
  let requestSeen = false, responseClosed = false
  const server = createServer((_request, response) => {
    requestSeen = true
    response.on('close', () => { responseClosed = true })
    if (phase === 'body') { response.writeHead(200, { 'content-type': 'application/json' }); response.write('{"five_hour":') }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('테스트 HTTP 주소를 가져올 수 없습니다')
    const transport = (url: string, init?: RequestInit) => { expect(url).toBe(CLAUDE_USAGE_URL); return fetch(`http://127.0.0.1:${address.port}/usage`, init) }
    const store = new AgentAccountStore(root, () => {}, (row, signal) => probeAgentAccount(row, { file: process.execPath, args: [script] }, transport, signal))
    const saved = await store.save({ provider: 'claude', label: '격리된 계정', configDir: claude.configDir, enabled: true, minimumRemainingPercent: 0, blockWhenUnknown: false })
    const pending = store.refresh(saved.id)
    await vi.waitFor(() => expect(requestSeen).toBe(true), { timeout: 10_000 })
    const disposed = store.dispose()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    await disposed
    await vi.waitFor(() => expect(responseClosed).toBe(true), { timeout: 5_000 })
    expect((await store.list()).find((row) => row.id === saved.id)?.observation).toBeUndefined()
  } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) }
}, 20_000)
