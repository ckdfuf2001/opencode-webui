import { test, expect, type Browser } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { backendBase, workspaceDir } from './helpers/env'
import { gotoApp } from './helpers/viewer'
import { ADA, seedUser } from './helpers/users'

test.describe('B1 bash timeout UI', () => {
  test('running 카드 경과 표시 → 타임아웃 실패 배지 + 1회 토스트', async ({ browser }: { browser: Browser }) => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 820 } })
    await seedUser(ctx, ADA)
    const page = await ctx.newPage()
    try {
      const seg = `b1-${Date.now().toString(36)}`
      const mk = await page.request.post(`${backendBase()}/api/repos`, { data: { localPath: seg }, timeout: 60000 }).then((r) => r.json())
      const repoId = (mk as { id: number }).id
      expect(repoId, 'repo created').toBeTruthy()
      fs.mkdirSync(path.join(workspaceDir(), 'repos', seg), { recursive: true })

      await gotoApp(page)
      await page.goto(`/repos/${repoId}?collabDebug=1&e2e=1`, { waitUntil: 'domcontentloaded', timeout: 30000 })
      await page.getByRole('button', { name: 'Session', exact: true }).first().click({ timeout: 30000 })
      await page.waitForURL(/\/sessions\/[^/?]+/, { timeout: 30000 })
      const sessionId = page.url().split('/sessions/')[1]?.split(/[/?]/)[0] ?? ''
      expect(sessionId).toBeTruthy()

      const start = Date.now() - 37_000
      await page.route('**/api/opencode/session/*/message*', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([
            {
              info: { id: 'b1-assistant', role: 'assistant', modelID: 'stub', providerID: 'stub', time: { created: start, updated: Date.now() } },
              parts: [
                {
                  id: 'b1-part',
                  type: 'tool',
                  tool: 'bash',
                  state: {
                    status: 'running',
                    input: { command: 'sleep 300', timeout: 20_000 },
                    time: { start },
                  },
                },
              ],
            },
          ]),
        })
      })

      let statusCalls = 0
      await page.route('**/api/session-status', async (route) => {
        statusCalls += 1
        const timedOut = statusCalls > 2
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([
            {
              sessionId,
              directory: path.join(workspaceDir(), 'repos', seg),
              repoId,
              status: timedOut ? 'idle' : 'busy',
              pendingPermissions: 0,
              updatedAt: Date.now(),
              orphanParts: timedOut ? ['b1-part'] : [],
              orphanReasons: timedOut ? { 'b1-part': 'timeout' } : {},
            },
          ]),
        })
      })

      await page.reload({ waitUntil: 'domcontentloaded' })
      const elapsed = page.getByTestId('bash-elapsed')
      await expect(elapsed).toBeVisible({ timeout: 30000 })
      await expect(elapsed).toContainText(/3[5-9]s \/ 20s/)
      await expect(page.getByText('시간 초과 — 중단 중…')).toBeVisible({ timeout: 30000 })

      const failed = page.getByTestId('bash-timeout-failed')
      await expect(failed).toBeVisible({ timeout: 30000 })
      await expect(failed).toContainText('타임아웃 실패 (20s 초과로 중단됨)')
      await expect(page.getByText(/bash가 제한 시간\(20s\)을 넘겨 중단했습니다/)).toBeVisible({ timeout: 30000 })
    } finally {
      await ctx.close().catch(() => {})
    }
  })
})
