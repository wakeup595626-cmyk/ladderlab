import { expect, test, type Page } from '@playwright/test'
import { loadCourseExperiment, openHome, trackPageErrors } from './support'

function slotMenu(page: Page) {
  return page.getByRole('menu')
}

/** 桌面端点 + ：悬停插入槽让加号显影，再点命中区中心。 */
async function openFirstSlotMenu(page: Page): Promise<void> {
  const slot = page.locator('article.ll-rung').first().locator('.ll-slot').first()
  await slot.hover()
  const hit = slot.locator('.ll-slot-plus-hit')
  const box = await hit.boundingBox()
  expect(box).not.toBeNull()
  await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2)
  await expect(slotMenu(page)).toBeVisible()
}

test('就地气泡里的删除按钮直接删掉元件并关闭气泡', async ({ page }) => {
  const errors = trackPageErrors(page)
  await openHome(page)
  await loadCourseExperiment(page, '02 定时器与计数器')

  const nodes = page.locator('.ll-node[data-node-id]')
  const before = await nodes.count()
  await nodes.first().click()

  const editor = page.locator('[data-inline-operand-editor]')
  await expect(editor).toBeVisible()
  const remove = editor.getByRole('button', { name: '删除元件' })
  await expect(remove).toBeVisible()
  await remove.click()

  await expect(nodes).toHaveCount(before - 1)
  await expect(editor).toBeHidden()
  expect(errors, errors.join('\n')).toEqual([])
})

test('选中元件后段头右上角出现高对比删除按钮，点击即可删除', async ({ page }) => {
  const errors = trackPageErrors(page)
  await openHome(page)
  await loadCourseExperiment(page, '02 定时器与计数器')

  const rung = page.locator('article.ll-rung').first()
  const nodes = rung.locator('.ll-node[data-node-id]')
  const before = await nodes.count()
  await nodes.first().click()
  await expect(page.locator('[data-inline-operand-editor]')).toBeVisible()

  // 气泡贴近元件，先 Esc 收起但保留选择，再验证段头按钮本身。
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-inline-operand-editor]')).toBeHidden()

  const remove = rung.locator('[data-selected-delete="true"]')
  await expect(remove).toBeVisible()
  await expect(remove).toBeEnabled()
  await expect(remove).toHaveAccessibleName(/^删除选中的/)
  const look = await remove.evaluate((element) => {
    const style = getComputedStyle(element)
    return {
      background: style.backgroundColor,
      color: style.color,
      weight: style.fontWeight,
    }
  })
  // 选中时出现的按钮不能是灰底灰字的禁用观感。
  expect(look.background).not.toBe('rgba(0, 0, 0, 0)')
  expect(look.background).not.toBe('transparent')
  expect(look.color).not.toBe(look.background)
  expect(Number(look.weight)).toBeGreaterThanOrEqual(600)

  const selectedName = await remove.getAttribute('aria-label')
  await remove.click()
  await expect(nodes).toHaveCount(before - 1)
  // 删除后焦点会落到右侧相邻元件；按钮应继续服务于这个新选择，
  // 但不能指向已经不存在的旧元件。
  const nextRemove = rung.locator('[data-selected-delete="true"]')
  await expect(nextRemove).toBeVisible()
  await expect(nextRemove).not.toHaveAccessibleName(selectedName ?? '')
  expect(errors, errors.join('\n')).toEqual([])
})

test('删掉唯一触点后空链不留空白，导线与插入槽首尾相接', async ({ page }) => {
  const errors = trackPageErrors(page)
  await openHome(page)
  await loadCourseExperiment(page, '02 定时器与计数器')

  const rung = page.locator('article.ll-rung').filter({ hasText: 'LED1 状态回读' })
  await expect(rung).toHaveCount(1)
  const nodes = rung.locator('.ll-node[data-node-id]')
  await expect(nodes).toHaveCount(1)
  await nodes.first().click()
  await page
    .locator('[data-inline-operand-editor]')
    .getByRole('button', { name: '删除元件' })
    .click()

  await expect(nodes).toHaveCount(0)
  // 整段已无元件可选，段头不能留下一个指向幽灵目标的删除按钮。
  await expect(rung.locator('[data-selected-delete="true"]')).toHaveCount(0)
  const empty = rung.locator('.ll-empty-chain')
  await expect(empty).toHaveCount(1)
  await expect(empty.locator('.ll-slot')).toHaveCount(1)
  await expect(empty.locator('.ll-slot-wire line.ll-wire')).toHaveClass(/is-on/)

  const gaps = await rung.evaluate((element) => {
    const slotLine = element.querySelector<SVGLineElement>(
      '.ll-empty-chain .ll-slot-wire line.ll-wire',
    )
    if (!slotLine) return null
    const slot = slotLine.getBoundingClientRect()
    const wireRects = Array.from(element.querySelectorAll<SVGLineElement>('.ll-power-wire'))
      .map((wire) => wire.getBoundingClientRect())
    const after = wireRects
      .filter((rect) => rect.left >= slot.right - 1)
      .sort((a, b) => a.left - b.left)[0] ?? null
    const before = wireRects
      .filter((rect) => rect.right <= slot.left + 1)
      .sort((a, b) => b.right - a.right)[0] ?? null
    const centerY = (rect: DOMRect) => rect.top + rect.height / 2
    return {
      afterGap: after ? after.left - slot.right : null,
      beforeGap: before ? slot.left - before.right : null,
      afterDy: after ? Math.abs(centerY(after) - centerY(slot)) : null,
      beforeDy: before ? Math.abs(centerY(before) - centerY(slot)) : null,
    }
  })

  expect(gaps).not.toBeNull()
  expect(gaps!.beforeGap).not.toBeNull()
  expect(gaps!.afterGap).not.toBeNull()
  expect(Math.abs(gaps!.beforeGap!)).toBeLessThanOrEqual(1.5)
  expect(Math.abs(gaps!.afterGap!)).toBeLessThanOrEqual(1.5)
  expect(gaps!.beforeDy!).toBeLessThanOrEqual(1.5)
  expect(gaps!.afterDy!).toBeLessThanOrEqual(1.5)

  // 空链里唯一的槽仍然可以继续插入，不能只剩一条不可点的线。
  const slot = empty.locator('.ll-slot')
  await slot.hover()
  const hitBox = await slot.locator('.ll-slot-plus-hit').boundingBox()
  expect(hitBox).not.toBeNull()
  await page.mouse.click(hitBox!.x + hitBox!.width / 2, hitBox!.y + hitBox!.height / 2)
  await expect(slotMenu(page)).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(slotMenu(page)).toBeHidden()

  expect(errors, errors.join('\n')).toEqual([])
})

test('+ 菜单可打开全部指令，星标收藏后出现在收藏区并切换本段输出', async ({ page }) => {
  const errors = trackPageErrors(page)
  await openHome(page)
  await loadCourseExperiment(page, '02 定时器与计数器')
  await openFirstSlotMenu(page)

  const menu = slotMenu(page)
  await expect(menu.getByText('收藏指令', { exact: true })).toBeVisible()
  const favorites = menu.locator('[data-view="favorites"]')
  const noContact = favorites.getByRole('menuitem', { name: '常开触点' })
  await expect(noContact).toBeVisible()
  await expect(noContact.getByText('常开', { exact: true })).toBeVisible()
  await expect(noContact).toHaveAttribute('title', /变量为 TRUE 时接通/)
  // 菜单只承担快速选择：解释留在 title 里，不把每一行堆成说明卡。
  await expect(menu.getByText('TRUE 时接通', { exact: true })).toHaveCount(0)
  await expect(menu.getByText('输出', { exact: true })).toHaveCount(0)
  const menuBox = await menu.boundingBox()
  expect(menuBox).not.toBeNull()
  expect(menuBox!.width).toBeLessThanOrEqual(321)
  expect(menuBox!.height).toBeLessThanOrEqual(320)

  const allEntry = menu.getByRole('menuitem', { name: '全部指令' })
  await expect(allEntry).toBeVisible()
  await allEntry.click()

  const all = menu.locator('[data-view="all"]')
  await expect(all).toBeVisible()
  await expect(all.getByRole('menuitem', { name: '接通延时' })).toBeVisible()
  await expect(all.getByRole('menuitem', { name: '断开延时' })).toBeVisible()
  await expect(all.getByRole('menuitem', { name: '加计数器' })).toBeVisible()
  // 课程实验默认 V14 档案，没有累计定时；全部指令必须按当前档案过滤。
  await expect(all.getByRole('menuitem', { name: '累计定时' })).toHaveCount(0)

  const starOn = all.getByRole('menuitemcheckbox', { name: '收藏：断开延时' })
  await expect(starOn).toHaveAttribute('aria-checked', 'false')
  await starOn.click()
  await expect(all.getByRole('menuitemcheckbox', { name: '取消收藏：断开延时' }))
    .toHaveAttribute('aria-checked', 'true')

  // 星标是开关：再点一次能取消，收藏区不应该只进不出。
  await all.getByRole('menuitemcheckbox', { name: '取消收藏：断开延时' }).click()
  await expect(all.getByRole('menuitemcheckbox', { name: '收藏：断开延时' }))
    .toHaveAttribute('aria-checked', 'false')
  await all.getByRole('menuitemcheckbox', { name: '收藏：断开延时' }).click()

  // 收藏由 React effect 落到 localStorage，和点击不在同一帧完成。
  await expect.poll(
    () => page.evaluate(
      () => window.localStorage.getItem('ladderlab.favoriteInstructions.v1'),
    ),
  ).toContain('output:TOF')

  // 返回按钮的可访问名称包含左侧箭头，按稳定的结构类名点击。
  await menu.locator('.ll-slot-menu-back').click()
  await expect(menu.getByText('收藏指令', { exact: true })).toBeVisible()
  const tof = menu.getByRole('menuitem', { name: '断开延时' })
  await expect(tof).toBeVisible()
  await tof.click()

  await expect(menu).toBeHidden()
  await expect(
    page.locator('article.ll-rung').first()
      .locator('.ll-instruction-graphic[data-instruction="TOF"]'),
  ).toBeVisible()
  expect(errors, errors.join('\n')).toEqual([])
})

test('插入菜单支持方向键 / Home / End，Esc 只关闭菜单', async ({ page }) => {
  const errors = trackPageErrors(page)
  await openHome(page)
  await loadCourseExperiment(page, '02 定时器与计数器')
  await openFirstSlotMenu(page)

  const menu = slotMenu(page)
  const firstContact = menu.getByRole('menuitem', { name: '常开触点' })
  await expect(firstContact).toBeFocused()

  await page.keyboard.press('End')
  await expect(menu.getByRole('menuitem', { name: '全部指令' })).toBeFocused()
  await page.keyboard.press('Home')
  await expect(firstContact).toBeFocused()
  // 每行指令后的星标也是 menuitemcheckbox，方向键按 DOM 顺序遍历它；
  // 这样键盘用户同样能选中并切换收藏。
  await page.keyboard.press('ArrowDown')
  await expect(menu.getByRole('menuitemcheckbox', { name: '取消收藏：常开触点' })).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(menu.getByRole('menuitem', { name: '常闭触点' })).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(menu.getByRole('menuitemcheckbox', { name: '取消收藏：常开触点' })).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(firstContact).toBeFocused()

  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  await expect(menu.locator('[data-view="all"]')).toBeVisible()
  await expect(
    menu.locator('[data-view="all"]').getByRole('menuitem', { name: '常开触点' }),
  ).toBeFocused()

  await page.keyboard.press('End')
  await expect.poll(
    () => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? ''),
  ).toMatch(/^(取消)?收藏：/)

  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()
  expect(errors, errors.join('\n')).toEqual([])
})

test.describe('390x844 插入菜单', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })

  test('全部指令留在视口内，收藏星标有 44px 触控区', async ({ page }) => {
    const errors = trackPageErrors(page)
    await openHome(page)
    await loadCourseExperiment(page, '02 定时器与计数器')

    // 触屏上先点导线选中，插入点的 + 才会显影。
    const slot = page.locator('article.ll-rung').first().locator('.ll-slot').first()
    await slot.scrollIntoViewIfNeeded()
    await slot.locator('.ll-slot-wire').tap()
    await expect(slot).toHaveClass(/is-wire-selected/)
    await slot.locator('.ll-slot-plus-hit').tap()

    const menu = slotMenu(page)
    await expect(menu).toBeVisible()
    const expectInsideViewport = async (label: string) => {
      const box = await menu.boundingBox()
      expect(box, label).not.toBeNull()
      expect(box!.x, label + ' 左边').toBeGreaterThanOrEqual(0)
      expect(box!.y, label + ' 上边').toBeGreaterThanOrEqual(0)
      expect(box!.x + box!.width, label + ' 右边').toBeLessThanOrEqual(390 + 1)
      expect(box!.y + box!.height, label + ' 下边').toBeLessThanOrEqual(844 + 1)
    }
    await expectInsideViewport('收藏视图')

    await menu.getByRole('menuitem', { name: '全部指令' }).tap()
    await expect(menu.locator('[data-view="all"]')).toBeVisible()
    await expectInsideViewport('全部指令视图')

    const star = menu.getByRole('menuitemcheckbox', { name: '收藏：断开延时' })
    await star.scrollIntoViewIfNeeded()
    const starBox = await star.boundingBox()
    expect(starBox).not.toBeNull()
    expect(starBox!.width).toBeGreaterThanOrEqual(43.5)
    expect(starBox!.height).toBeGreaterThanOrEqual(43.5)
    expect(errors, errors.join('\n')).toEqual([])
  })
})
