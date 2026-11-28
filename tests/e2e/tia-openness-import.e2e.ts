import { readFile } from 'node:fs/promises'
import { expect, test } from '@playwright/test'
import { zipSync } from 'fflate'
import { openHome, trackPageErrors } from './support'

const fixture = (name: string) => readFile(new URL(`../fixtures/tia/${name}`, import.meta.url), 'utf8')

function zipText(files: Record<string, string>): Buffer {
  const encoded: Record<string, Uint8Array> = {}
  for (const [path, text] of Object.entries(files)) encoded[path] = new TextEncoder().encode(text)
  return Buffer.from(zipSync(encoded, { level: 6 }))
}

async function openImportDialog(page: Parameters<typeof openHome>[0]) {
  await page.getByRole('button', { name: '导入工程文件' }).click()
  const dialog = page.getByRole('dialog', { name: '导入工程' })
  await expect(dialog).toBeVisible()
  return dialog
}

test('真实 TIA V21 的块与标签表 ZIP 可预览、导入并还原两段梯形图', async ({ page }) => {
  const errors = trackPageErrors(page)
  const archive = zipText({
    'Openness/MotorCtrlB.xml': await fixture('MotorCtrlB.xml'),
    'Openness/Tags.xml': await fixture('Tags.xml'),
  })

  await openHome(page)
  const dialog = await openImportDialog(page)
  await dialog.locator('input[type="file"]').setInputFiles({
    name: 'TIA-Openness-MotorCtrlB.zip',
    mimeType: 'application/zip',
    buffer: archive,
  })

  await expect(dialog.getByText('准备导入', { exact: true })).toBeVisible()
  await expect(dialog.getByText('TIA Openness · 块 MotorCtrlB', { exact: false })).toBeVisible()
  await expect(dialog.getByText('TIA 原始程序段 2 段，已跳过 0 段。', { exact: true })).toBeVisible()
  const metrics = dialog.locator('.project-import-metrics')
  await expect(metrics).toContainText(/程序段\s*2/)
  await expect(metrics).toContainText(/变量\s*4/)
  await expect(metrics).toContainText(/标签表\s*1/)

  await dialog.getByRole('button', { name: '导入并打开' }).click()
  await expect(dialog).toBeHidden()
  await expect(page.locator('#project-name')).toHaveValue('MotorCtrlB')

  const rungs = page.locator('.ll-rung:not(.is-placeholder)')
  await expect(rungs).toHaveCount(2)

  const first = page.locator('.ll-rung[data-rung-index="0"]')
  await expect(first.locator('.ll-contact')).toHaveCount(3)
  expect(
    await first.locator('.ll-contact').evaluateAll((items) => items.map((item) => item.getAttribute('data-operand'))),
  ).toEqual(['%I0.1', '%I0.0', '%Q0.0'])
  await expect(first.locator('.ll-coil')).toHaveCount(1)
  await expect(first.locator('.ll-coil')).toHaveAttribute('data-operand', '%Q0.0')

  const second = page.locator('.ll-rung[data-rung-index="1"]')
  await expect(second.locator('.ll-contact')).toHaveCount(1)
  await expect(second.locator('.ll-contact')).toHaveAttribute('data-operand', '%Q0.0')
  await expect(second.locator('.ll-coil')).toHaveCount(1)
  await expect(second.locator('.ll-coil')).toHaveAttribute('data-operand', '%Q0.1')

  expect(errors, errors.join('\n')).toEqual([])
})

test('严格模式拒绝部分可转换块，用户确认后才导入剩余程序段', async ({ page }) => {
  const errors = trackPageErrors(page)
  const archive = zipText({
    'MotorCtrlMixed.xml': await fixture('MotorCtrlMixed.xml'),
    'Tags.xml': await fixture('Tags.xml'),
  })

  await openHome(page)
  const dialog = await openImportDialog(page)
  await dialog.locator('input[type="file"]').setInputFiles({
    name: 'TIA-partial.zip',
    mimeType: 'application/zip',
    buffer: archive,
  })

  const partial = dialog.getByRole('alert')
  await expect(partial).toContainText('有 1 个程序段无法还原，已停止导入（可转换 2 段）。')
  await expect(partial).toContainText('TIA 原始 3 段，可转换 2 段。')
  await partial.getByRole('button', { name: '仍然导入可转换的 2 段' }).click()

  await expect(dialog.getByText('TIA 原始程序段 3 段，已跳过 1 段。', { exact: true })).toBeVisible()
  await expect(dialog.getByRole('status')).toContainText('已跳过 1 段无法还原的程序段')
  await dialog.getByRole('button', { name: '导入并打开' }).click()

  await expect(dialog).toBeHidden()
  await expect(page.locator('#project-name')).toHaveValue('MotorCtrlMixed')
  await expect(page.locator('.ll-rung:not(.is-placeholder)')).toHaveCount(2)
  expect(errors, errors.join('\n')).toEqual([])
})
