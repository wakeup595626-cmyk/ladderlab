import { expect, test, type Locator, type Page } from '@playwright/test'
import { loadCourseExperiment, openHome, trackPageErrors } from './support'

async function openSlot(page: Page, slot: Locator) {
  await slot.hover()
  const box = await slot.locator('.ll-slot-plus-hit').boundingBox()
  expect(box).not.toBeNull()
  await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2)
}

test('主线末尾可以打开分支，主线补充元件后合并', async ({ page }) => {
  const errors = trackPageErrors(page)
  await openHome(page)
  await loadCourseExperiment(page, '02 定时器与计数器')
  const rung = page.locator('article.ll-rung').first()
  const rootSlots = rung.locator('.ll-slot[data-chain=""]')
  await openSlot(page, rootSlots.nth(await rootSlots.count() - 2))
  const branch = page.getByRole('menuitem', { name: '加入并联分支' })
  await expect(branch).toBeEnabled()
  await branch.click()
  const draft = rung.locator('.ll-parallel.is-branch-open')
  await expect(draft).toHaveCount(1)
  await openSlot(page, draft.locator('.ll-empty-chain .ll-slot'))
  await page.getByRole('menuitem', { name: '常开触点' }).click()
  await draft.locator('.ll-merge-chip').click()
  const mainSlots = draft.locator('.ll-slot[data-chain$=".0"]')
  await openSlot(page, mainSlots.last())
  await expect(rung.locator('.ll-parallel.is-branch-open')).toHaveCount(0)
  expect(errors, errors.join('\n')).toEqual([])
})

test('分支中可插入 MOVE 并在空主线上合并，不替换原输出', async ({ page }) => {
  const errors = trackPageErrors(page)
  await openHome(page)
  await loadCourseExperiment(page, '02 定时器与计数器')
  const rung = page.locator('article.ll-rung').first()
  const originalOutput = await rung.locator('[data-output-id]').last().getAttribute('data-output-id')
  const rootSlots = rung.locator('.ll-slot[data-chain=""]')
  await openSlot(page, rootSlots.nth(await rootSlots.count() - 2))
  await page.getByRole('menuitem', { name: '加入并联分支' }).click()
  const draft = rung.locator('.ll-parallel.is-branch-open')
  await expect(draft).toHaveCount(1)
  const slots = draft.locator('.ll-slot[data-chain$=".1"]')
  await openSlot(page, slots.last())
  await page.getByRole('menuitem', { name: '全部指令' }).click()
  await page.getByRole('menuitem', { name: '整数传送' }).click()
  await expect(draft.locator('[data-instruction="MOVE"]')).toHaveCount(1)
  await expect(rung.locator(`[data-output-id="${originalOutput}"]`)).toHaveCount(1)
  const editor = page.locator('[data-inline-operand-editor]')
  await expect(editor).toBeVisible()
  await editor.getByRole('textbox', { name: '操作数', exact: true }).fill('MoveTarget')
  await editor.getByRole('textbox', { name: '操作数', exact: true }).press('Enter')
  await expect(draft.locator('.ll-output[data-operand]')).toHaveCount(1)
  await page.keyboard.press('Escape')
  await draft.locator('.ll-merge-chip').click()
  await openSlot(page, draft.locator('.ll-empty-chain .ll-slot'))
  await expect(rung.locator('.ll-parallel.is-branch-open')).toHaveCount(0)
  await expect(rung.locator('[data-instruction="MOVE"]')).toHaveCount(1)
  expect(errors, errors.join('\n')).toEqual([])
})

test('固定输出之后也能打开分支并回接', async ({ page }) => {
  const errors = trackPageErrors(page)
  await openHome(page)
  await loadCourseExperiment(page, '02 定时器与计数器')
  const rung = page.locator('article.ll-rung').first()
  const outputId = await rung.locator('[data-output-id]').last().getAttribute('data-output-id')
  await openSlot(page, rung.locator('.ll-slot[data-chain=""]').last())
  await page.getByRole('menuitem', { name: '加入并联分支' }).click()
  const draft = rung.locator('.ll-parallel.is-branch-open')
  await expect(draft).toHaveCount(1)
  await expect(rung.locator(`[data-node-id="${outputId}"]`)).toHaveCount(1)
  const branchId = await draft.getAttribute('data-node-id')
  await draft.locator('.ll-merge-chip').click()
  await openSlot(page, draft.locator('.ll-empty-chain .ll-slot'))
  await expect(rung.locator('.ll-parallel.is-branch-open')).toHaveCount(0)
  await page.waitForTimeout(500)
  await page.reload()
  await expect(page.locator(`article.ll-rung [data-node-id="${outputId}"]`)).toHaveCount(1)
  await expect(page.locator(`article.ll-rung .ll-parallel[data-node-id="${branchId}"]`)).toHaveCount(1)
  expect(errors, errors.join('\n')).toEqual([])
})

test('旧的多输出网络可转换为可编辑分支', async ({ page }) => {
  const errors = trackPageErrors(page)
  await page.addInitScript(() => {
    const savedAt = Date.now()
    const program = {
      schema: 1, name: '旧多输出网络', profile: 'v21',
      tags: [
        { id: 'a', name: 'A', address: '%I0.0', kind: 'BOOL', initial: false, comment: '' },
        { id: 'q', name: 'Q', address: '%Q0.0', kind: 'BOOL', initial: false, comment: '' },
        { id: 'n', name: 'N', address: '%MW10', kind: 'INT', initial: 0, comment: '' },
      ],
      rungs: [{ id: 'old', label: 'old', nodes: [], output: { id: 'net', kind: 'NETWORK', tag: '' },
        network: [{ type: 'parallel', id: 'p', branches: [
          [{ type: 'contact', id: 'a1', kind: 'NO', tag: 'A' }, { type: 'output', id: 'm', kind: 'MOVE', tag: 'N', value: 3 }],
          [{ type: 'output', id: 'q1', kind: 'COIL', tag: 'Q' }],
        ] }],
      }],
    }
    localStorage.clear()
    localStorage.setItem('ladderlab.coach.v1', 'seen')
    localStorage.setItem('ladderlab.library.v2.ready', JSON.stringify({ schema: 2 }))
    localStorage.setItem('ladderlab.library.v2.project.old-network', JSON.stringify({
      schema: 2, id: 'old-network', createdAt: savedAt, savedAt, revision: String(savedAt), program,
    }))
    sessionStorage.setItem('ladderlab.library.v1.active', 'old-network')
  })
  await openHome(page)
  const rung = page.locator('article.ll-rung').first()
  await rung.getByRole('button', { name: '编辑多输出网络' }).click()
  await expect(rung.locator('.ll-parallel [data-node-id="m"]')).toHaveCount(1)
  const branchSlots = rung.locator('.ll-parallel .ll-slot[data-chain="0.0"]')
  await openSlot(page, branchSlots.last())
  await expect(page.getByRole('menuitem', { name: '加入并联分支' })).toBeEnabled()
  expect(errors, errors.join('\n')).toEqual([])
})

test('输出指令可从收藏栏拖入分支插入位', async ({ page }) => {
  const errors = trackPageErrors(page)
  await openHome(page)
  await loadCourseExperiment(page, '02 定时器与计数器')
  const rung = page.locator('article.ll-rung').first()
  const rootSlots = rung.locator('.ll-slot[data-chain=""]')
  await openSlot(page, rootSlots.nth(await rootSlots.count() - 2))
  await page.getByRole('menuitem', { name: '加入并联分支' }).click()
  const draft = rung.locator('.ll-parallel.is-branch-open')
  const slot = draft.locator('.ll-slot[data-chain$=".1"]').last()
  const card = page.getByRole('button', { name: /^线圈，/ }).first()
  await expect(slot).toBeVisible()
  await page.waitForTimeout(300)
  const from = await card.boundingBox()
  expect(from).not.toBeNull()
  await page.mouse.move(from!.x + from!.width / 2, from!.y + from!.height / 2)
  await page.mouse.down()
  await page.mouse.move(from!.x + from!.width / 2, from!.y + from!.height / 2 + 12)
  await expect(page.locator('body')).toHaveAttribute('data-drag-kind', 'output')
  const to = await slot.locator('.ll-slot-plus-hit').boundingBox()
  expect(to).not.toBeNull()
  await page.mouse.move(to!.x + to!.width / 2, to!.y + to!.height / 2, { steps: 12 })
  await expect(page.locator('body')).toHaveAttribute('data-drag-kind', 'output')
  const drop = await page.evaluate(({ x, y }) => document.elementsFromPoint(x, y)
    .map((element) => element.closest('[data-drop]'))
    .find((element) => element !== null)?.getAttribute('data-drop'),
  { x: to!.x + to!.width / 2, y: to!.y + to!.height / 2 })
  expect(drop).toContain('"type":"slot"')
  await page.mouse.up()
  await expect(draft.locator('.ll-output.ll-coil')).toHaveCount(1)
  expect(errors, errors.join('\n')).toEqual([])
})
