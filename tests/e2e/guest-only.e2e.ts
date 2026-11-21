import { expect, test } from '@playwright/test'
import { openHome } from './support'

const GUEST_PROJECT_PREFIX = 'ladderlab.library.v2.project.'
const MIGRATION_MARKER = 'ladderlab.legacy-account-migration.v1'
const LEGACY_AUTH_KEY = 'ladderlab.auth.v1'

test('界面不再提供登录、注册或账号入口，并明确工程只存在当前浏览器', async ({ page }) => {
  await openHome(page)

  // 顶栏、菜单和抽屉里都不能再出现账号相关入口；无障碍树会忽略隐藏元素。
  await expect(page.getByRole('button', { name: /登录|注册|账号/ })).toHaveCount(0)

  await page.getByRole('button', { name: '打开项目' }).click()
  const drawer = page.getByRole('dialog', { name: '项目' })
  await expect(drawer).toBeVisible()
  await expect(drawer.getByText('本机项目库与实验资源', { exact: true })).toBeVisible()
  await expect(
    drawer.getByText('「保存」写入当前浏览器；换设备请从右上角「导出」下载工程 JSON。', { exact: true }),
  ).toBeVisible()
})

test('升级前保存的旧账号工程会合并进本机项目库', async ({ page }) => {
  const projectName = 'E2E 旧账号工程'
  await openHome(page)

  // 先在游客模式里创建一个具名工程，再把它改写成旧版账号分区的存储键，
  // 模拟账号功能下线前浏览器里已经存在的账号数据。
  await page.getByRole('button', { name: '新建空白工程' }).click()
  const newProjectDialog = page.getByRole('dialog', { name: '新建工程' })
  await expect(newProjectDialog).toBeVisible()
  await newProjectDialog.locator('#new-project-name').fill('未命名工程')
  await newProjectDialog.getByRole('button', { name: '新建', exact: true }).click()

  await page.getByRole('button', { name: '保存到本机项目库' }).click()
  const saveDialog = page.getByRole('dialog', { name: '保存工程' })
  await expect(saveDialog).toBeVisible()
  await saveDialog.getByLabel('工程名称').fill(projectName)
  await saveDialog.getByRole('button', { name: '保存到项目库' }).click()
  await expect(saveDialog).toBeHidden()
  await expect(page.locator('#project-name')).toHaveValue(projectName)

  const moved = await page.evaluate(({ prefix, marker, authKey }) => {
    const guestKeys: string[] = []
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index)
      if (key && key.startsWith(prefix) && !key.slice(prefix.length).startsWith('@')) {
        guestKeys.push(key)
      }
    }
    if (guestKeys.length !== 1) throw new Error(`expected one guest project, got ${guestKeys.length}`)
    const guestKey = guestKeys[0]
    const raw = localStorage.getItem(guestKey)
    if (!raw) throw new Error('guest project record is missing')
    const id = guestKey.slice(prefix.length)
    const legacyKey = `${prefix}@u-e2e.${id}`
    localStorage.setItem(legacyKey, raw)
    localStorage.removeItem(guestKey)
    localStorage.removeItem(marker)
    localStorage.setItem(authKey, JSON.stringify({ access_token: 'legacy-token' }))
    return { id, legacyKey }
  }, { prefix: GUEST_PROJECT_PREFIX, marker: MIGRATION_MARKER, authKey: LEGACY_AUTH_KEY })

  await page.reload()
  await expect(page.getByRole('heading', { name: '梯形实验室' })).toBeVisible()
  // 合并结果会以一次性提示告知，刷新页面不会反复弹出。
  await expect(page.getByText(/旧账号里的 1 个工程已合并到本机项目库/)).toBeVisible()

  const storage = await page.evaluate(({ prefix, id, legacyKey, marker, authKey }) => ({
    guestRecord: localStorage.getItem(`${prefix}${id}`) !== null,
    legacyRecord: localStorage.getItem(legacyKey) !== null,
    migrationMarker: localStorage.getItem(marker),
    authResidue: localStorage.getItem(authKey),
  }), {
    prefix: GUEST_PROJECT_PREFIX,
    id: moved.id,
    legacyKey: moved.legacyKey,
    marker: MIGRATION_MARKER,
    authKey: LEGACY_AUTH_KEY,
  })
  // 游客副本已写入，旧账号原键保留作回滚源，登录残留凭据被清掉。
  expect(storage.guestRecord).toBe(true)
  expect(storage.legacyRecord).toBe(true)
  expect(storage.migrationMarker).toBeTruthy()
  expect(storage.authResidue).toBeNull()

  await page.getByRole('button', { name: '打开项目' }).click()
  const drawer = page.getByRole('dialog', { name: '项目' })
  await expect(drawer).toBeVisible()
  await expect(drawer.getByRole('button', { name: new RegExp(`^${projectName}`) })).toBeVisible()
})
