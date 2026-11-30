import { test, expect, type Browser } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { backendBase, workspaceDir } from './helpers/env'
import { gotoApp } from './helpers/viewer'
import { ADA, seedUser } from './helpers/users'

const LIMIT = 100
const TOTAL = 120

test.describe('S1 기본 목록 지연 로딩', () => {
  test('사용자 메시지 페이지 → last → full 캐시 → 다음 페이지', async ({ browser }: { browser: Browser }) => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 820 } })
    await seedUser(ctx, ADA)
    const page = await ctx.newPage()
    try {
      const seg = `s1-${Date.now().toString(36)}`
      const mk = await page.request.post(`${backendBase()}/api/repos`, { data: { localPath: seg }, timeout: 60000 }).then((r) => r.json())
      const repoId = (mk as { id: number }).id
      expect(repoId).toBeTruthy()
      fs.mkdirSync(path.join(workspaceDir(), 'repos', seg), { recursive: true })

      await gotoApp(page)
      await page.goto(`/repos/${repoId}?collabDebug=1&e2e=1`, { waitUntil: 'domcontentloaded', timeout: 30000 })
      await page.getByRole('button', { name: 'Session', exact: true }).first().click({ timeout: 30000 })
      await page.waitForURL(/\/sessions\/[^/?]+/, { timeout: 30000 })

      const listCalls: string[] = []
      const turnCalls: string[] = []
      const byTurnsCalls: string[][] = []
      const now = Date.now()
      const userItem = (i: number) => ({ id: `u${i}`, role: 'user', created: now + i, preview: `user message ${i}` })

      await page.route('**/api/session-messages/*/list*', async (route) => {
        const url = new URL(route.request().url())
        listCalls.push(url.search)
        const offset = Number(url.searchParams.get('offset') ?? 0)
        const items = Array.from({ length: Math.min(LIMIT, TOTAL - offset) }, (_, i) => userItem(offset + i))
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ total: TOTAL, items }) })
      })
      await page.route('**/api/session-messages/*/turn*', async (route) => {
        const url = new URL(route.request().url())
        turnCalls.push(url.search)
        const mode = url.searchParams.get('mode')
        if (mode === 'last') {
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ found: true, mode, text: 'last answer' }) })
          return
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            found: true,
            mode,
            messages: [
              { info: { id: 'u0', role: 'user', time: { created: now } }, parts: [{ type: 'text', text: 'user message 0' }] },
              { info: { id: 'a0', role: 'assistant', time: { created: now + 1 } }, parts: [
                { type: 'tool', tool: 'bash', state: { output: 'tool output marker' } },
                { type: 'text', text: 'last answer' },
              ] },
            ],
          }),
        })
      })
      await page.route('**/api/session-messages/by-turns', async (route) => {
        const body = route.request().postDataJSON() as { userIds: string[] }
        byTurnsCalls.push(body.userIds)
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ messages: body.userIds.map((id) => ({ info: { id, role: 'user', time: { created: now } }, parts: [{ type: 'text', text: id }] })) }),
        })
      })

      await page.getByTitle('More actions (search / jump / download)').first().click({ timeout: 15000 })
      await page.getByRole('menuitem', { name: /Search \/ Go to message/ }).click({ timeout: 10000 })
      const dialog = page.getByRole('dialog')
      await expect(dialog).toBeVisible({ timeout: 15000 })

      await expect.poll(() => listCalls.length, { timeout: 15000 }).toBe(1)
      expect(listCalls[0]).toContain('role=user')
      expect(listCalls[0]).toContain('limit=100')
      await expect(dialog.getByTestId('jump-turn-row')).toHaveCount(LIMIT, { timeout: 15000 })
      await expect(dialog.getByText('last answer')).toHaveCount(0)

      const first = dialog.getByTestId('jump-turn-row').first()
      await first.click({ timeout: 10000 })
      await expect(dialog.getByTestId('jump-turn-last')).toContainText('last answer', { timeout: 10000 })
      expect(turnCalls.filter((s) => s.includes('mode=last')).length).toBe(1)

      await dialog.getByTestId('jump-turn-detail-btn').first().click({ timeout: 10000 })
      const detail = dialog.getByTestId('jump-turn-detail')
      await expect(detail).toContainText('tool output marker', { timeout: 10000 })
      expect(turnCalls.filter((s) => s.includes('mode=full')).length).toBe(1)
      await dialog.getByTestId('jump-turn-detail-btn').first().click({ timeout: 10000 })
      await dialog.getByTestId('jump-turn-detail-btn').first().click({ timeout: 10000 })
      expect(turnCalls.filter((s) => s.includes('mode=full')).length).toBe(1)

      await dialog.locator('.overflow-y-auto').first().evaluate((el) => { el.scrollTop = el.scrollHeight })
      await expect.poll(() => listCalls.length, { timeout: 15000 }).toBeGreaterThan(1)

      await dialog.getByTestId('jump-turn-row').first().locator('input[type=checkbox]').click({ timeout: 10000 })
      await dialog.getByTestId('jump-turn-row').nth(1).locator('input[type=checkbox]').click({ timeout: 10000 })
      expect(byTurnsCalls.length).toBe(0)
      const exportBtn = dialog.getByRole('button', { name: /선택 출력/ })
      await exportBtn.click({ timeout: 10000 })
      // 드롭다운을 열기만 해도 by-turns가 호출되지는 않는다 — 실제 출력에서 호출.
      await page.getByRole('menuitem', { name: /Markdown/ }).click({ timeout: 10000 })
      await expect.poll(() => byTurnsCalls.length, { timeout: 10000 }).toBe(1)
      expect(byTurnsCalls[0]).toHaveLength(2)
    } finally {
      await ctx.close().catch(() => {})
    }
  })
})
