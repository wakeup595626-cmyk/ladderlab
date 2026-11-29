import { readFile } from 'node:fs/promises'
import { expect, test } from '@playwright/test'
import { zipSync } from 'fflate'
import { openHome } from './support'

const fixture = (name: string) => readFile(new URL(`../fixtures/tia/${name}`, import.meta.url), 'utf8')

function zipText(files: Record<string, string>): Buffer {
  const encoded: Record<string, Uint8Array> = {}
  for (const [path, text] of Object.entries(files)) encoded[path] = new TextEncoder().encode(text)
  return Buffer.from(zipSync(encoded, { level: 6 }))
}

async function chooseFile(page: Parameters<typeof openHome>[0], name: string, buffer: Buffer) {
  await openHome(page)
  await page.getByRole('button', { name: '导入工程文件' }).click()
  const dialog = page.getByRole('dialog', { name: '导入工程' })
  await expect(dialog).toBeVisible()
  await dialog.locator('input[type="file"]').setInputFiles({
    name,
    mimeType: name.endsWith('.zip') ? 'application/zip' : 'application/octet-stream',
    buffer,
  })
  return dialog
}

test('直接选择 .ap21 工程包时同时给出打印 PDF 和 Openness 两条路线', async ({ page }) => {
  const dialog = await chooseFile(page, '演示工程.ap21', Buffer.from('not-a-tia-project'))

  const alert = dialog.getByRole('alert')
  await expect(alert).toContainText('LadderLab 不能直接读取整个 TIA 工程。')
  await expect(alert).toContainText('在博图里选中 LAD 块 → 打印 → 存成 PDF')
  await expect(alert).toContainText('用 Openness 导出块 XML 和 PLC 标签表 XML，打成 ZIP 后导入')
  await expect(dialog.getByText('准备导入', { exact: true })).toHaveCount(0)
})

test('单独选择块 XML 时要求连同标签表打包成 ZIP', async ({ page }) => {
  const dialog = await chooseFile(page, 'MotorCtrlB.xml', Buffer.from(await fixture('MotorCtrlB.xml')))

  await expect(dialog.getByRole('alert')).toContainText(
    '请把 Openness 导出的块 XML 和标签表 XML 一起打成 ZIP 再导入',
  )
})

test('缺少标签表的 ZIP 被拒绝，不产生可导入预览', async ({ page }) => {
  const dialog = await chooseFile(
    page,
    '只有块.zip',
    zipText({ 'MotorCtrlB.xml': await fixture('MotorCtrlB.xml') }),
  )

  await expect(dialog.getByRole('alert')).toContainText('ZIP 里没有找到 PLC 标签表 XML')
  await expect(dialog.getByText('准备导入', { exact: true })).toHaveCount(0)
})

test('损坏的 ZIP 被拒绝且不抛未处理异常', async ({ page }) => {
  const dialog = await chooseFile(page, '损坏.zip', Buffer.from('PK\u0003\u0004 broken archive'))

  await expect(dialog.getByRole('alert')).toContainText('有效的 ZIP')
  await expect(dialog.getByText('准备导入', { exact: true })).toHaveCount(0)
})
