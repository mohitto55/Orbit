import { EventEmitter } from 'events'
import { PassThrough } from 'stream'
import path from 'path'
import os from 'os'
import { expect, it, vi } from 'vitest'
import { createAiCheckApi } from '../src/main/aiCheckApi'
import { OwnedChildStopError } from '../src/main/ownedChild'
import { newProject, tempDir } from './helpers'

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), stop: vi.fn() }))
vi.mock('child_process', async (importOriginal) => ({ ...await importOriginal<typeof import('child_process')>(), spawn: mocks.spawn }))
vi.mock('../src/main/ownedChild', async (importOriginal) => ({ ...await importOriginal<typeof import('../src/main/ownedChild')>(), stopOwnedChild: mocks.stop }))

it('AI disposal reports an owned process stop failure after awaiting the running job', async () => {
  mocks.spawn.mockImplementation(() => Object.assign(new EventEmitter(), {
    pid: 12345, exitCode: null, signalCode: null,
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough()
  }))
  mocks.stop.mockRejectedValue(new OwnedChildStopError(12345, 5))
  const home = await tempDir('orbit-ai-dispose-')
  vi.spyOn(os, 'homedir').mockReturnValue(home)
  vi.stubEnv('CODEX_HOME', path.join(home, 'codex'))
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(home, 'claude'))
  const ctx = await newProject()
  const api = createAiCheckApi({ send() {}, getCtx: async () => ctx })
  const run = api.aiCheckRun('codex')
  await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1), { timeout: 10000 })
  const disposal = api.dispose()
  expect(api.dispose()).toBe(disposal)
  await expect(disposal).rejects.toMatchObject({ errors: [expect.objectContaining({ name: 'OwnedChildStopError' })] })
  await run
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
}, 15000)
