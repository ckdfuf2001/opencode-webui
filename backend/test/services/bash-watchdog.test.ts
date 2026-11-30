import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@opencode-webui/shared', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@opencode-webui/shared')>()
  return { ...mod, getWorkspacePath: () => '/ws' }
})

vi.mock('../../src/services/opencode-single-server', () => ({
  opencodeServerManager: { getUrl: () => 'http://opencode-test' },
}))

vi.mock('../../src/services/opencode-auth', () => ({
  ensureServerAuth: (h: unknown) => h,
}))

vi.mock('../../src/services/chat-queue', () => ({
  abortQueueInFlight: vi.fn(),
}))

vi.mock('../../src/services/command-runs', () => ({
  resolveLiveDirectory: (_db: unknown, dir: string) => dir,
  resolveRepoId: () => null,
}))

vi.mock('../../src/services/session-message-db', () => ({
  listRunningBashDetails: vi.fn(async () => []),
}))

vi.mock('../../src/services/proxy-turn-end', () => ({
  sweepAbortTracked: vi.fn(() => true),
}))

import {
  createBashWatchdog,
  isBashTimedOut,
  bashTimeoutMs,
  BASH_GRACE_MS,
  type BashWatchdogPart,
} from '../../src/services/bash-watchdog'

const LIMIT = 120_000
const GRACE = 5_000

function part(over: Partial<BashWatchdogPart> = {}): BashWatchdogPart {
  const now = Date.now()
  return {
    sessionId: 's1',
    messageId: 'm1',
    partId: 'p1',
    tool: 'bash',
    command: 'sleep 300',
    rawTimeout: LIMIT,
    rawStart: now - (LIMIT + GRACE + 1_000),
    timeUpdated: now - (LIMIT + GRACE + 1_000),
    messageCreated: now - (LIMIT + GRACE + 1_000),
    ...over,
  }
}

function makeDeps(over: Partial<Parameters<typeof createBashWatchdog>[0]> = {}) {
  const calls = {
    idle: [] as string[],
    orphan: [] as string[],
    inFlight: [] as string[],
    abortPart: [] as string[],
    infos: [] as string[],
    warns: [] as string[],
  }
  const deps: Parameters<typeof createBashWatchdog>[0] = {
    listBusySessions: () => [{ sessionId: 's1', directory: '/repo', pendingPermissions: 0 }],
    listBashParts: async () => [part()],
    markIdle: (sid: string) => calls.idle.push(sid),
    markOrphan: (p: BashWatchdogPart) => calls.orphan.push(p.partId),
    abortInFlight: (sid: string) => calls.inFlight.push(sid),
    abortPart: async (sid: string, partId: string) => {
      calls.abortPart.push(`${sid}/${partId}`)
      return true
    },
    logInfo: (m: string) => calls.infos.push(m),
    logWarn: (m: string) => calls.warns.push(m),
    now: () => Date.now(),
    ...over,
  }
  return { deps, calls }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
})
afterEach(() => {
  vi.useRealTimers()
})

describe('bash-watchdog timeout abort (B1 red)', () => {
  it('grace 는 5초이고 timeout 상한은 600초다', () => {
    expect(BASH_GRACE_MS).toBe(5_000)
    expect(bashTimeoutMs(999_999_999)).toBe(600_000)
    expect(bashTimeoutMs(null)).toBe(120_000)
  })

  it('경과 전이면 아무것도 하지 않는다', () => {
    const now = Date.now()
    const fresh = part({
      rawStart: now - 100_000,
      timeUpdated: now - 100_000,
      messageCreated: now - 100_000,
    })
    expect(isBashTimedOut(fresh, now)).toBe(false)
  })

  it('timeout+5초를 넘기면 isBashTimedOut 이다', () => {
    const now = Date.now()
    const at = now - (LIMIT + GRACE + 1_000)
    expect(isBashTimedOut(part({ rawStart: at, timeUpdated: at, messageCreated: at }), now)).toBe(true)
  })

  it('opencode busy 응답과 무관하게 abort 1회 + orphan + idle 정리', async () => {
    const { deps, calls } = makeDeps()
    const wd = createBashWatchdog(deps, { intervalMs: 5_000 })
    expect(await wd.runOnce()).toEqual(['s1'])
    expect(calls.abortPart).toEqual(['s1/p1'])
    expect(calls.orphan).toEqual(['p1'])
    expect(calls.idle).toEqual(['s1'])
    expect(calls.inFlight).toEqual(['s1'])
  })

  it('abort 가 실패해도 orphan + idle 정리는 반드시 일어난다', async () => {
    const { deps, calls } = makeDeps({
      abortPart: async (sid: string, partId: string) => {
        calls.abortPart.push(`${sid}/${partId}`)
        return false
      },
    })
    const wd = createBashWatchdog(deps)
    expect(await wd.runOnce()).toEqual(['s1'])
    expect(calls.abortPart).toEqual(['s1/p1'])
    expect(calls.orphan).toEqual(['p1'])
    expect(calls.idle).toEqual(['s1'])
    expect(calls.warns.some((m) => m.includes('abort=fail'))).toBe(true)
  })

  it('승인 대기 중이면 아무것도 하지 않는다', async () => {
    const { deps, calls } = makeDeps({
      listBusySessions: () => [{ sessionId: 's1', directory: '/repo', pendingPermissions: 1 }],
    })
    const wd = createBashWatchdog(deps)
    expect(await wd.runOnce()).toEqual([])
    expect(calls.abortPart).toEqual([])
    expect(calls.orphan).toEqual([])
    expect(calls.idle).toEqual([])
  })

  it('같은 part 를 두 번 보면 abort 는 첫 회만 보낸다', async () => {
    const { deps, calls } = makeDeps()
    const wd = createBashWatchdog(deps)
    expect(await wd.runOnce()).toEqual(['s1'])
    expect(await wd.runOnce()).toEqual([])
    expect(calls.abortPart).toEqual(['s1/p1'])
  })

  it('로그는 지정된 형식 한 줄이다', async () => {
    const { deps, calls } = makeDeps()
    const wd = createBashWatchdog(deps)
    await wd.runOnce()
    const line = calls.infos.find((m) => m.startsWith('[bash-watchdog] timeout abort '))
    expect(line).toMatch(
      /^\[bash-watchdog\] timeout abort sid=s1 part=p1 elapsed=\d+s limit=120s abort=ok$/,
    )
  })
})
